//! 重构只保存本次 Agent 运行的最近一份预览；应用时不再接收路径、范围或源码。
use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::{file_diff, AgentTool, ToolContext, ToolExecutionOutput};
use crate::config::{paths::PiPaths, project_trust::ProjectTrust};
use crate::error::{AppError, AppResult};
use crate::llm::ToolDefinition;
use crate::session::file_rewind::{
    batch::{self, Change},
    lock_global_rewind,
};
use crate::workspace::{
    ensure_within_workspace,
    navigation::{self, Mode, NavigationResult},
    structure,
};

pub(crate) const NAME: &str = "code_refactor";
const MAX_PREVIEW_BYTES: usize = 16 * 1024;

#[derive(Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Impact {
        path: String,
        line: u32,
        column: u32,
    },
    Rename {
        path: String,
        line: u32,
        column: u32,
        new_name: String,
    },
    Rewrite {
        paths: Vec<String>,
        pattern: String,
        replacement: String,
    },
    Apply {
        preview_id: String,
    },
}

struct Preview {
    id: String,
    root: PathBuf,
    changes: Vec<Change>,
    files: Vec<Value>,
}

#[derive(Clone)]
pub(crate) struct CodeRefactorTool {
    paths: PiPaths,
    trust: ProjectTrust,
    preview: Arc<Mutex<Option<Preview>>>,
}

fn relative(path: &str) -> AppResult<String> {
    let file = Path::new(path);
    if path.trim().is_empty()
        || file
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err(AppError::InvalidArg(
            "请提供工作区内的相对路径，不允许越界或 ..。".into(),
        ));
    }
    if !matches!(
        file.extension().and_then(|s| s.to_str()),
        Some("rs" | "ts" | "tsx" | "mts" | "cts")
    ) {
        return Err(AppError::InvalidArg(
            "重构仅支持 Rust、TypeScript 和 TSX 源文件。".into(),
        ));
    }
    Ok(path.replace(std::path::MAIN_SEPARATOR, "/"))
}

fn summary(change: &Change) -> AppResult<Value> {
    let (diff, hunks, added, removed, first) = file_diff(change.original(), &change.after)
        .filter(|(_, hunks, ..)| !hunks.is_empty())
        .ok_or_else(|| AppError::Tool(format!("无法完整预览 {} 的差异。", change.path)))?;
    Ok(
        json!({"path":change.path,"diff":diff,"hunks":hunks,"addedLines":added,
        "removedLines":removed,"firstChangedLine":first,"replacements":change.replacements}),
    )
}

impl Preview {
    fn output(&self, applied: bool) -> ToolExecutionOutput {
        let mut body = json!({"status":if applied {"applied"} else {"preview"}, "files":[]});
        if !applied {
            body["previewId"] = json!(self.id);
        }
        for file in &self.files {
            let mut brief = json!({"path":file["path"],"addedLines":file["addedLines"],
                "removedLines":file["removedLines"],"replacements":file["replacements"]});
            if !applied {
                brief["diff"] = file["diff"].clone();
            }
            body["files"].as_array_mut().unwrap().push(brief);
        }
        ToolExecutionOutput::json(
            &body,
            Some(json!({"fileUnchanged":!applied, "files":self.files})),
        )
    }
}

impl CodeRefactorTool {
    pub(crate) fn new(paths: PiPaths, trust: ProjectTrust) -> Self {
        Self {
            paths,
            trust,
            preview: Arc::default(),
        }
    }

    pub(crate) fn stage(
        &self,
        root: PathBuf,
        mut changes: Vec<Change>,
    ) -> AppResult<ToolExecutionOutput> {
        if !(1..=batch::MAX_FILES).contains(&changes.len())
            || changes.iter().map(|c| c.replacements).sum::<usize>() > 256
        {
            return Err(AppError::Tool(
                "重构必须涉及 1～12 个文件，合计不超过 256 处替换。".into(),
            ));
        }
        changes.sort_unstable_by(|a, b| a.path.cmp(&b.path));
        let files = changes.iter().map(summary).collect::<AppResult<_>>()?;
        let preview = Preview {
            id: uuid::Uuid::new_v4().to_string(),
            root,
            changes,
            files,
        };
        let output = preview.output(false);
        if matches!(&output.content[0], crate::llm::ToolResultContentPart::Text{text} if text.len() > MAX_PREVIEW_BYTES)
        {
            return Err(AppError::Tool(
                "完整预览超过 16 KiB，请缩小重构范围。".into(),
            ));
        }
        *self.preview.lock().unwrap() = Some(preview);
        Ok(output)
    }

    async fn prepare(
        &self,
        request: Request,
        project: &Path,
        root: PathBuf,
    ) -> AppResult<ToolExecutionOutput> {
        let changes = match request {
            Request::Impact { path, line, column } => {
                let result = navigation::navigate_agent(
                    root,
                    relative(&path)?,
                    line,
                    column,
                    Mode::References,
                    self.paths.clone(),
                )
                .await;
                let NavigationResult::Found {
                    locations,
                    limited,
                    omitted,
                    ..
                } = result
                else {
                    return Err(AppError::Tool(format!(
                        "无法查询语义引用影响，请检查标识符位置和语言服务：{result:?}。"
                    )));
                };
                return Ok(ToolExecutionOutput::json(
                    &json!({"status":"impact","locations":locations,"limited":limited,"omitted":omitted}),
                    Some(json!({"fileUnchanged":true})),
                ));
            }
            Request::Rename {
                path,
                line,
                column,
                new_name,
            } => {
                let path = relative(&path)?;
                // 先核对用户给出的路径；语言服务返回规范路径后无法再辨别原始链接。
                batch::read(&root, &path)?;
                let files: Vec<navigation::RenameFile> =
                    navigation::rename(&root, &self.paths, &path, line, column, &new_name).await?;
                files
                    .into_iter()
                    .map(|file| {
                        Change::new(
                            &root,
                            file.path,
                            &file.before,
                            file.after,
                            file.replacements,
                        )
                    })
                    .collect::<AppResult<_>>()?
            }
            Request::Rewrite {
                paths,
                pattern,
                replacement,
            } => {
                if !(1..=batch::MAX_FILES).contains(&paths.len())
                    || pattern.trim().is_empty()
                    || pattern.len() > 2048
                    || replacement.len() > 2048
                    || pattern.contains('\0')
                    || replacement.contains('\0')
                {
                    return Err(AppError::InvalidArg("rewrite 要求 1～12 个路径、非空 pattern 和 replacement 字符串，模式和替换各限 2048 字节。".into()));
                }
                let count = paths.len();
                let paths = paths
                    .iter()
                    .map(|p| relative(p))
                    .collect::<AppResult<BTreeSet<_>>>()?;
                if paths.len() != count {
                    return Err(AppError::InvalidArg("paths 存在重复文件。".into()));
                }
                let mut changes = Vec::with_capacity(count);
                for path in paths {
                    let before = batch::read(&root, &path)?;
                    let (after, n) = structure::rewrite(
                        project,
                        Path::new(&path),
                        &before,
                        &pattern,
                        &replacement,
                    )
                    .await?;
                    changes.push(Change::new(&root, path, &before, after, n)?);
                }
                changes
            }
            Request::Apply { .. } => unreachable!(),
        };
        self.stage(root, changes)
    }

    async fn apply(
        &self,
        id: &str,
        root: PathBuf,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        let mut preview = self
            .preview
            .lock()
            .unwrap()
            .take_if(|p| p.id == id && p.root == root)
            .ok_or_else(|| {
                AppError::InvalidArg(
                    "previewId 无效、已使用或已过期，请在当前运行重新预览。".into(),
                )
            })?;
        let guard = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(AppError::Aborted),
            guard = lock_global_rewind() => guard,
        };
        if !self.trust.still_trusted(&self.paths, &ctx.cwd) {
            return Err(AppError::Tool("项目信任已变化，请重新预览。".into()));
        }
        let ctx = ctx.clone();
        let cancel = cancel.child_token();
        let _stop_on_drop = cancel.clone().drop_guard();
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            let records = batch::commit(&ctx, &root, &preview.changes, &cancel)?;
            for (file, record) in preview.files.iter_mut().zip(records) {
                if let Some((key, path)) = record {
                    file["fileRewindId"] = json!(key);
                    file["recordedPath"] = json!(path);
                }
            }
            Ok(preview.output(true))
        })
        .await
        .map_err(|e| AppError::Tool(format!("批量写入任务异常：{e}")))?
    }

    async fn run(
        &self,
        args: Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        if ctx.strict_workspace_reads || !ctx.allow_outside_workspace {
            return Err(AppError::Tool("仅限本地完全权限主会话。".into()));
        }
        let project = self
            .trust
            .trusted_root()
            .ok_or_else(|| AppError::Tool("项目未获信任。".into()))?;
        let root = ensure_within_workspace(project, &ctx.cwd)?;
        let request = serde_json::from_value(args)
            .map_err(|e| AppError::InvalidArg(format!("重构参数无效：{e}")))?;
        if let Request::Apply { preview_id } = request {
            return self.apply(&preview_id, root, ctx, cancel).await;
        }
        tokio::select! {
            biased;
            _ = cancel.cancelled()=>Err(AppError::Aborted),
            result = tokio::time::timeout(Duration::from_secs(20),self.prepare(request, project, root)) => result.map_err(|_|AppError::Tool("重构预览或影响查询超时。".into()))?,
        }
    }
}

#[async_trait]
impl AgentTool for CodeRefactorTool {
    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: NAME.into(),
            description:"Rust、TypeScript 和 TSX 重构。impact 只查语义引用；rename 预览语义重命名；rewrite 按显式文件预览 AST 替换。工作区相对路径，行与 UTF-16 列从 1 开始。检查所有差异后，apply 只传最近一次预览的 previewId，限本次运行且只能使用一次。".into(),
            parameters:json!({"type":"object","additionalProperties":false,"required":["mode"],"properties":{
                "mode":{"type":"string","enum":["impact","rename","rewrite","apply"]},
                "path":{"type":"string","description":"impact、rename 的源文件"},
                "line":{"type":"integer","minimum":1,"description":"impact、rename 的行"},
                "column":{"type":"integer","minimum":1,"description":"impact、rename 的标识符内部 UTF-16 列"},
                "newName":{"type":"string","description":"rename 的新标识符"},
                "paths":{"type":"array","items":{"type":"string"},"minItems":1,"maxItems":12,"description":"rewrite 的文件列表，每个文件都必须匹配并改变"},
                "pattern":{"type":"string","description":"rewrite 的 ast-grep 模式，例如 add($X)"},
                "replacement":{"type":"string","description":"rewrite 的替换模板，例如 sum($X)"},
                "previewId":{"type":"string","description":"仅 apply，来自预览"}
            }}),
        }
    }

    async fn execute(
        &self,
        args: Value,
        ctx: &ToolContext,
        cancel: CancellationToken,
    ) -> AppResult<ToolExecutionOutput> {
        match self.run(args, ctx, cancel).await {
            Err(AppError::Aborted) => Err(AppError::Aborted),
            Err(error) => Ok(ToolExecutionOutput::error(format!("重构失败：{error}"))),
            result => result,
        }
    }
}
