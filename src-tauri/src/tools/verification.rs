use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::error::AppResult;
use crate::llm::{ToolDefinition, ToolResultContentPart};
use crate::tools::{AgentTool, ToolContext, ToolExecutionOutput};

const MAX_SUMMARY_BYTES: usize = 500;
const MAX_REPRODUCE_BYTES: usize = 4_000;
const MAX_RESULT_BYTES: usize = 8_000;

/// Records structured verification evidence for the current task receipt.
///
/// The tool itself has no side effects: the record lives in its tool result and is
/// picked up by task receipts. It cannot prove a fix, but it keeps the exact
/// reproduction input, the before result, and the after result next to the diff.
pub struct RecordVerificationTool;

fn bounded(text: &str, max: usize) -> (String, bool) {
    if text.len() > max {
        (
            crate::tools::truncate_utf8_prefix(text, max).to_string(),
            true,
        )
    } else {
        (text.to_string(), false)
    }
}

#[async_trait]
impl AgentTool for RecordVerificationTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: "record_verification".to_string(),
            description: "Record what was verified for this task: the exact reproduction input, the result before the change, and the result after. Use status `unverified` when you could not run it. Do not include credentials, tokens, or secrets. The record is attached to the task receipt; it does not run anything itself.".to_string(),
            parameters: json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "summary": { "type": "string", "description": "What this verification proves, in one sentence" },
                    "reproduce": { "type": "string", "description": "Exact command or steps used to reproduce/observe the behavior" },
                    "before": { "type": "string", "description": "Observed result before the fix (optional)" },
                    "after": { "type": "string", "description": "Observed result after the fix (optional)" },
                    "status": { "type": "string", "enum": ["passed", "failed", "unverified"], "description": "passed = the reproduction now succeeds; failed = it still fails; unverified = not run or inconclusive" }
                },
                "required": ["summary", "reproduce", "status"]
            }),
        }
    }

    async fn execute(
        &self,
        args: Value,
        _ctx: &ToolContext,
        _cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        let summary = args.get("summary").and_then(Value::as_str).map(str::trim);
        let reproduce = args.get("reproduce").and_then(Value::as_str).map(str::trim);
        let status = match args.get("status").and_then(Value::as_str) {
            Some(value @ ("passed" | "failed" | "unverified")) => value,
            _ => {
                return Ok(ToolExecutionOutput::error(
                    "Expected `status` to be `passed`, `failed`, or `unverified`.",
                ))
            }
        };
        let (Some(summary), Some(reproduce)) = (
            summary.filter(|s| !s.is_empty()),
            reproduce.filter(|s| !s.is_empty()),
        ) else {
            return Ok(ToolExecutionOutput::error(
                "Expected non-empty `summary` and `reproduce` (the exact input or steps you ran).",
            ));
        };
        let mut truncated = false;
        let (summary, cut) = bounded(summary, MAX_SUMMARY_BYTES);
        truncated |= cut;
        let (reproduce, cut) = bounded(reproduce, MAX_REPRODUCE_BYTES);
        truncated |= cut;
        let mut result = |key: &str| {
            args.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|text| {
                    let (text, cut) = bounded(text, MAX_RESULT_BYTES);
                    truncated |= cut;
                    text
                })
        };
        let before = result("before");
        let after = result("after");
        if status == "passed" && after.is_none() {
            return Ok(ToolExecutionOutput::error(
                "A `passed` verification needs a non-empty `after` result as evidence.",
            ));
        }
        if status == "failed" && before.is_none() && after.is_none() {
            return Ok(ToolExecutionOutput::error(
                "A `failed` verification needs a `before` or `after` result as evidence.",
            ));
        }
        let details = json!({
            "verification": {
                "summary": summary,
                "reproduce": reproduce,
                "before": before,
                "after": after,
                "status": status,
                "truncated": truncated
            }
        });
        let mut text = format!("Verification recorded ({status}): {summary}");
        if truncated {
            text.push_str("\n[Record truncated at the tool's size limits.]");
        }
        Ok(ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text { text }],
            is_error: false,
            details: Some(details),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn records_structured_evidence_and_rejects_invalid_status() {
        let tool = RecordVerificationTool;
        let out = tool
            .execute(
                json!({
                    "summary": "UTF-16 中文可被 grep 搜到",
                    "reproduce": "grep --pattern 中文 utf16.txt",
                    "before": "No matches found.",
                    "after": "utf16.txt:2: needle 中文",
                    "status": "passed"
                }),
                &ToolContext::default(),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        let record = &out.details.as_ref().unwrap()["verification"];
        assert_eq!(record["status"], "passed");
        assert_eq!(record["before"], "No matches found.");
        assert_eq!(record["truncated"], false);

        let invalid = tool
            .execute(
                json!({ "summary": "x", "reproduce": "x", "status": "maybe" }),
                &ToolContext::default(),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(invalid.is_error);
    }

    #[tokio::test]
    async fn passed_and_failed_require_result_evidence() {
        let tool = RecordVerificationTool;
        for args in [
            json!({ "summary": "x", "reproduce": "x", "status": "passed" }),
            json!({ "summary": "x", "reproduce": "x", "status": "failed" }),
        ] {
            let out = tool
                .execute(args, &ToolContext::default(), CancellationToken::new())
                .await
                .unwrap();
            assert!(out.is_error);
        }

        let failed = tool
            .execute(
                json!({
                    "summary": "still fails",
                    "reproduce": "cargo test",
                    "before": "assertion failed",
                    "status": "failed"
                }),
                &ToolContext::default(),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!failed.is_error);
    }
}
