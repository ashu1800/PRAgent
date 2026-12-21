//! code_graph 只按需读取本机语义服务与声明范围，不写盘也不持久化项目关系。
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::{AgentTool, ToolContext, ToolExecutionOutput};
use crate::config::paths::PiPaths;
use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::workspace::structure;

pub(crate) const NAME: &str = "code_graph";

pub(crate) struct CodeGraphTool(pub PiPaths);

#[async_trait]
impl AgentTool for CodeGraphTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: NAME.into(),
            description: "按需只读查询 Rust、TypeScript 和 TSX 的本机代码关系图。path、line、column 指向标识符（行列从 1 开始，column 为 UTF-16 列），可选 limit（1..60，默认 24）。复用本机语义服务 definition/references，并用本机 ast-grep 声明范围推断归属；边标注 basis=semantic 或 basis=range，不是精确调用图。不持久化，仅本地受信完全权限主 Agent 可用。".into(),
            parameters: json!({"type":"object","additionalProperties":false,"properties":{
                "path":{"type":"string","description":"工作区相对源文件路径"},
                "line":{"type":"integer","minimum":1,"description":"从 1 开始的符号所在行"},
                "column":{"type":"integer","minimum":1,"description":"从 1 开始的 UTF-16 列，落在标识符内部"},
                "limit":{"type":"integer","minimum":1,"maximum":60,"description":"最多纳入的定义与引用位置数，默认 24"}
            },"required":["path","line","column"]}),
        }
    }

    async fn execute(
        &self,
        args: Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        if ctx.strict_workspace_reads || !ctx.allow_outside_workspace {
            return Ok(ToolExecutionOutput::error(
                "code_graph 仅在本地完全权限模式下可用。",
            ));
        }
        let query = structure::graph::query(args, &ctx.cwd, self.0.clone());
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(AppError::Aborted),
            result = tokio::time::timeout(Duration::from_secs(20), query) => Ok(match result {
                Ok(Ok(value)) => ToolExecutionOutput::json(&value, None),
                Ok(Err(error)) => ToolExecutionOutput::error(format!("代码关系图查询失败：{error}")),
                Err(_) => ToolExecutionOutput::error("代码关系图查询超时，请缩小范围或稍后重试。"),
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_non_full_permission_and_invalid_arguments() {
        let tool = CodeGraphTool(PiPaths::resolve());
        let ctx = ToolContext::default();
        let denied = tool
            .execute(
                json!({"path":"a.ts","line":1,"column":1}),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(denied.is_error);
        let ctx = ToolContext {
            allow_outside_workspace: true,
            ..Default::default()
        };
        for args in [
            json!({"path":"../a.ts","line":1,"column":1}),
            json!({"path":"a.ts","line":0,"column":1}),
            json!({"path":"a.ts","line":1,"column":1,"limit":61}),
            json!({"path":"a.ts","line":1,"column":1,"mode":"references"}),
        ] {
            let output = tool
                .execute(args, &ctx, CancellationToken::new())
                .await
                .unwrap();
            assert!(output.is_error);
        }
    }
}
