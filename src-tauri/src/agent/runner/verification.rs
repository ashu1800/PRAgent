//! 只消费 Runner 已执行的工具结果。不开新进程，不增加模型请求，不信任模型填写的退出码。
use std::collections::HashMap;

use serde_json::{json, Value};

use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::session::task_evidence::{
    is_direct_test, shell_result, CommandOutcome, VerificationAction, VerificationRun,
    VerificationStatus,
};
use crate::tools::bash::{parse_request, BashRequest};
use crate::tools::ToolExecutionOutput;

const MAX_REPAIRS: u8 = 2;
const MAX_COMMANDS: usize = 16;

#[derive(Default)]
pub(super) struct Checks {
    turn: String,
    attempts: HashMap<String, u32>,
    repairs: u8,
    latest: Option<Test>,
}

struct Test {
    command: String,
    attempt: u32,
    job_id: Option<String>,
    // 只在终态保存实测结果。调用 ID 指向本轮实际返回退出码的那条记录。
    result: Option<(String, i32)>,
}

pub(super) fn configure(
    state: &mut Option<Checks>,
    turn: Option<&str>,
    tools: &mut [ToolDefinition],
) {
    let Some(turn) = turn.filter(|_| tools.iter().any(|tool| tool.name == "bash")) else {
        *state = None;
        return;
    };
    let Some(record) = tools
        .iter_mut()
        .find(|tool| tool.name == "record_verification")
    else {
        *state = None;
        return;
    };
    if state.as_ref().is_none_or(|checks| checks.turn != turn) {
        *state = Some(Checks {
            turn: turn.to_owned(),
            ..Default::default()
        });
    }
    record.description.push_str(" 本轮开启验证与纠错：在工作区根目录用 bash 单独运行测试，失败时定位原因、最小修复并用原命令复测，不改正确预期。passed 必须有最近一次直接测试的成功退出码，reproduce 填相同命令。修改后重新验证；无法实测用 unverified。后台任务须先查到终态。");
}

impl Checks {
    pub(super) fn observe(
        &mut self,
        id: &str,
        name: &str,
        args: &Value,
        out: &mut ToolExecutionOutput,
    ) {
        match name {
            "bash" => self.shell(id, args, out),
            "record_verification" if !out.is_error => self.bind(out),
            "write" | "edit" | "code_refactor" => {
                if !out.is_error
                    && !out
                        .details
                        .as_ref()
                        .is_some_and(|d| d["fileUnchanged"] == true)
                {
                    self.latest = None;
                }
            }
            // 委派和外部工具可能修改工作区，不能再沿用之前的测试凭据。
            "subagent" | "subagent_fork" | "send_message" | "code_debug" => self.latest = None,
            _ if name.starts_with("mcp__") => self.latest = None,
            _ => {}
        }
    }

    fn shell(&mut self, id: &str, args: &Value, out: &mut ToolExecutionOutput) {
        match parse_request(args) {
            Ok(BashRequest::Command(command)) => {
                self.latest = None;
                let command = command.trim();
                if command.len() > 1024
                    || !is_direct_test(command)
                    || args["cwd"]
                        .as_str()
                        .is_some_and(|p| !matches!(p.trim(), "" | "."))
                    || out.details.is_none()
                {
                    return;
                }
                if self.attempts.len() == MAX_COMMANDS && !self.attempts.contains_key(command) {
                    return;
                }
                let attempt = self.attempts.entry(command.to_owned()).or_default();
                *attempt += 1;
                self.latest = Some(Test {
                    command: command.to_owned(),
                    attempt: *attempt,
                    job_id: out
                        .details
                        .as_ref()
                        .and_then(|d| d["jobId"].as_str())
                        .map(str::to_owned),
                    result: None,
                });
            }
            Ok(BashRequest::Job(job)) => {
                let Some(test) = &self.latest else { return };
                if test.job_id.as_deref() != Some(job)
                    || test.result.is_some()
                    || !out.details.as_ref().is_some_and(|d| d["jobId"] == job)
                {
                    return;
                }
            }
            Err(_) => return,
        }
        let test = self.latest.as_mut().unwrap();
        let data = out.details.as_mut().unwrap();
        let (code, incomplete) = shell_result(data);
        let (status, action) = match CommandOutcome::from_exit(code, incomplete, out.is_error) {
            CommandOutcome::Succeeded => (VerificationStatus::Passed, VerificationAction::Verified),
            CommandOutcome::Failed if self.repairs < MAX_REPAIRS => {
                self.repairs += 1;
                out.content.push(ToolResultContentPart::Text { text: format!(
                    "\n[验证与纠错 {}/{MAX_REPAIRS}] 测试失败。请定位第一处相关错误，只修复原因，不放宽正确预期；修改后用原命令复测。无法修复则报告阻塞。", self.repairs
                ) });
                (VerificationStatus::Failed, VerificationAction::Repair)
            }
            CommandOutcome::Failed => {
                out.content.push(ToolResultContentPart::Text {
                    text: "\n[验证与纠错] 已用完修复提示次数，停止自动重试，说明残留失败和下一步。"
                        .into(),
                });
                (VerificationStatus::Failed, VerificationAction::Stop)
            }
            CommandOutcome::NotRecorded => (
                VerificationStatus::Unverified,
                VerificationAction::Unverified,
            ),
        };
        if status != VerificationStatus::Unverified {
            test.result = code.map(|code| (id.to_owned(), code));
        }
        data["verificationRun"] = json!(VerificationRun {
            status,
            action,
            attempt: test.attempt
        });
    }

    fn bind(&self, out: &mut ToolExecutionOutput) {
        let Some(record) = out.details.as_mut().and_then(|d| d.get_mut("verification")) else {
            return;
        };
        if record["status"] == "unverified" {
            return;
        }
        let passed = record["status"] == "passed";
        let result = self
            .latest
            .as_ref()
            .filter(|test| record["reproduce"] == test.command)
            .and_then(|test| test.result.as_ref());
        match result {
            Some((call, code)) if passed == (*code == 0) => {
                record["source"] = json!("command");
                record["exitCode"] = json!(code);
                record["commandCallId"] = json!(call);
            }
            _ if passed => {
                *out = ToolExecutionOutput::error("不能记录通过：本轮最近的直接测试未成功、命令不匹配或结果已过期。修改后请在工作区根目录用原命令复测，无法验证则记录 unverified。");
            }
            Some(_) => {
                *out =
                    ToolExecutionOutput::error("记录的失败与实测退出码不符，请核对最近的测试结果。")
            }
            None => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shell(checks: &mut Checks, args: Value, details: Value) -> ToolExecutionOutput {
        let mut out = ToolExecutionOutput::text_with_details("测试输出", details);
        checks.observe("call", "bash", &args, &mut out);
        out
    }

    fn passed(checks: &mut Checks) -> ToolExecutionOutput {
        let mut out = ToolExecutionOutput::text_with_details(
            "记录",
            json!({
                "verification": {"reproduce":"node --test app.mjs", "status":"passed"}
            }),
        );
        checks.observe("record", "record_verification", &Value::Null, &mut out);
        out
    }

    #[test]
    fn latest_real_exit_required_after_writes_and_new_input() {
        let mut checks = None;
        let tools = || crate::tools::tool_definitions_for_selection(None, false);
        configure(&mut checks, Some("u1"), &mut tools());
        let state = checks.as_mut().unwrap();
        let args = json!({"command":"node --test app.mjs"});
        assert!(passed(state).is_error);
        shell(state, args.clone(), json!({"exitCode":0}));
        state.observe(
            "p",
            "code_refactor",
            &Value::Null,
            &mut ToolExecutionOutput::text_with_details("预览", json!({"fileUnchanged":true})),
        );
        let record = passed(state).details.unwrap();
        assert_eq!(record["verification"]["commandCallId"], "call");
        state.observe(
            "e",
            "edit",
            &Value::Null,
            &mut ToolExecutionOutput::text("修改"),
        );
        assert!(passed(state).is_error);
        shell(state, args, json!({"exitCode":0}));
        configure(&mut checks, Some("u2"), &mut tools());
        assert!(passed(checks.as_mut().unwrap()).is_error);
        configure(&mut checks, Some("u2"), &mut []);
        assert!(checks.is_none());
    }

    #[test]
    fn background_poll_cannot_replace_the_original_command_or_repeat_a_retry() {
        let mut checks = Checks::default();
        let job = "bash-17";
        shell(
            &mut checks,
            json!({"command":"node --test app.mjs","run_in_background":true}),
            json!({"jobId":job,"status":"started"}),
        );
        assert!(passed(&mut checks).is_error);
        let poll = json!({"job_id":job,"command":"ignored"});
        let end = json!({"jobId":job,"status":"finished","exitCode":0});
        shell(&mut checks, poll.clone(), end.clone());
        assert!(!passed(&mut checks).is_error);
        assert!(shell(&mut checks, poll, end)
            .details
            .unwrap()
            .get("verificationRun")
            .is_none());
    }

    #[test]
    fn only_two_repairs_per_turn_and_no_success_on_timeout() {
        let mut checks = Checks::default();
        let args = json!({"command":"node --test app.mjs"});
        for (i, action) in ["repair", "repair", "stop"].into_iter().enumerate() {
            let result = shell(&mut checks, args.clone(), json!({"exitCode":1}));
            assert_eq!(
                result.details.unwrap()["verificationRun"],
                json!({"status":"failed","attempt":i+1,"action":action})
            );
            assert!(passed(&mut checks).is_error);
        }
        shell(&mut checks, args, json!({"exitCode":0,"timedOut":true}));
        assert!(passed(&mut checks).is_error);
    }
}
