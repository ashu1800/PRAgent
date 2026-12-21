use std::path::PathBuf;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::{AgentTool, ToolContext, ToolExecutionOutput};
use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::workspace::structure;

pub(crate) const NAME: &str = "code_structure";

pub(crate) struct CodeStructureTool {
    pub project: PathBuf,
    pub index_dir: Option<PathBuf>,
}

#[async_trait]
impl AgentTool for CodeStructureTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: NAME.into(),
            description: "使用本地 ast-grep 只读查询 Rust、TypeScript 和 TSX。outline 列出声明；symbol 按精确名称读取带行号的源码；search 匹配 AST；repoMap 列出目录内的声明。行号和 UTF-16 列号从 1 开始。不是语义引用或编辑凭据，快照编辑前请 read。".into(),
            parameters: json!({"type":"object", "additionalProperties":false, "properties":{
                "mode":{"type":"string","enum":["outline","symbol","search","repoMap"]},
                "path":{"type":"string","description":"工作区相对源文件路径；repoMap 传目录或 ."},
                "symbol":{"type":"string","description":"symbol 模式必填，声明的精确名称"},
                "line":{"type":"integer","minimum":1,"description":"仅 symbol 可用，同名时指定名称所在行"},
                "pattern":{"type":"string","description":"search 模式必填，单个 ast-grep 模式，例如 add($$$)"},
                "limit":{"type":"integer","minimum":1,"maximum":60,"description":"最多返回的声明、符号源码行、匹配或地图文件数"}
            },"required":["mode","path"]}),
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
                "code_structure 仅在本地完全权限模式下可用。",
            ));
        }
        let query = structure::query(args, &ctx.cwd, &self.project, self.index_dir.as_deref());
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(AppError::Aborted),
            result = tokio::time::timeout(Duration::from_secs(12), query) => Ok(match result {
                Ok(Ok(value)) => ToolExecutionOutput::json(&value, None),
                Ok(Err(error)) => ToolExecutionOutput::error(error.to_string()),
                Err(_) => ToolExecutionOutput::error("结构查询超时，请缩小范围。"),
            }),
        }
    }
}
