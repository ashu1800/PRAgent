//! 重构仅修改既有源码。预览时固定文件身份；提交时持有与整轮回退相同的全局写锁。
use super::*;
use crate::tools::ToolContext;
use tokio_util::sync::CancellationToken;

pub(crate) const MAX_FILES: usize = 12;

pub(crate) struct Change {
    pub path: String,
    pub after: String,
    pub replacements: usize,
    before: Snapshot,
}

fn stale(path: &str) -> AppError {
    AppError::Tool(format!("文件已变化或预览已过期：{path}，请重新预览。"))
}

fn current(root: &Path, relative: &str) -> AppResult<Snapshot> {
    let target = checked_path(root, Path::new(relative))?;
    if target
        .ancestors()
        .skip(1)
        .take_while(|dir| *dir != root)
        .any(|dir| dir.join(".git").exists())
    {
        return Err(AppError::Tool("重构不能跨入嵌套 Git 仓库。".into()));
    }
    let file = open_regular_candidate(&target)?;
    if opened_path(&file)? != target || file.metadata()?.permissions().readonly() {
        return Err(stale(relative));
    }
    snapshot_open(file)
}

pub(crate) fn read(root: &Path, path: &str) -> AppResult<String> {
    current(root, path)
        .map(|file| file.text)
        .map_err(|error| AppError::Tool(format!("无法读取可重构的源文件 {path}：{error}")))
}

impl Change {
    pub(crate) fn new(
        root: &Path,
        path: String,
        original: &str,
        after: String,
        replacements: usize,
    ) -> AppResult<Self> {
        if original == after || after.contains('\0') || after.len() as u64 > MAX_FILE_BYTES {
            return Err(AppError::Tool(format!(
                "{path} 没有有效变更或超过 256 KiB。"
            )));
        }
        let before = current(root, &path)?;
        if before.text != original {
            return Err(stale(&path));
        }
        Ok(Self {
            path,
            after,
            replacements,
            before,
        })
    }

    pub(crate) fn original(&self) -> &str {
        &self.before.text
    }

    fn verify(&self, root: &Path, stamp: &FileStamp) -> AppResult<()> {
        if current(root, &self.path)
            .map_err(|_| stale(&self.path))?
            .stamp
            != *stamp
        {
            return Err(stale(&self.path));
        }
        Ok(())
    }
}

pub(crate) type Checkpoint = Option<(String, String)>;

// 调用方在阻塞线程持有 lock_global_rewind。先检查全批，再对每个目标确认后原子替换。
pub(crate) fn commit(
    ctx: &ToolContext,
    root: &Path,
    changes: &[Change],
    cancel: &CancellationToken,
) -> AppResult<Vec<Checkpoint>> {
    let mut identities = std::collections::HashSet::new();
    for change in changes {
        if !identities.insert(change.before.stamp.identity) {
            return Err(AppError::Tool("重构中存在重复文件。".into()));
        }
        change.verify(root, &change.before.stamp)?;
    }
    if let Some(recorder) = &ctx.file_rewind {
        if recorder.directory.exists()
            && fs::read_dir(&recorder.directory)?
                .take(MAX_SESSION_RECORDS)
                .count()
                + changes.len()
                > MAX_SESSION_RECORDS
        {
            return Err(AppError::Tool(format!(
                "会话回退记录不足（每会话最多 {MAX_SESSION_RECORDS} 次），未写入文件。"
            )));
        }
    }
    let mut written = Vec::new();
    let mut records = Vec::new();
    let result = (|| -> AppResult<()> {
        for change in changes {
            change.verify(root, &change.before.stamp)?;
            if cancel.is_cancelled() {
                return Err(AppError::Aborted);
            }
            let path = root.join(&change.path);
            write_file_atomic(&path, change.after.as_bytes())?;
            if let Some(store) = &ctx.edit_snapshots {
                store.invalidate(&path);
            }
            // 写后若无法确认文件仍归本批所有，不能用旧内容覆盖外部保存。
            written.push(None);
            let actual = current(root, &change.path)?;
            if actual.text != change.after {
                return Err(stale(&change.path));
            }
            *written.last_mut().unwrap() = Some(actual.stamp);
            let checkpoint = if let Some(recorder) = &ctx.file_rewind {
                let pending = PendingFileChange {
                    relative: change.path.clone(),
                    before: Some(change.before.clone()),
                };
                Some(
                    recorder
                        .finish(root, pending, &change.after)
                        .ok_or_else(|| {
                            AppError::Tool(format!("无法保存 {} 的回退记录。", change.path))
                        })?,
                )
            } else {
                None
            };
            records.push(checkpoint);
        }
        Ok(())
    })();
    if let Err(error) = result {
        let mut failed = Vec::new();
        for (change, stamp) in changes.iter().zip(written).rev() {
            let restored = stamp.as_ref().is_some_and(|stamp| {
                change.verify(root, stamp).is_ok()
                    && write_file_atomic(&root.join(&change.path), change.original().as_bytes())
                        .is_ok()
            });
            if !restored {
                failed.push(change.path.as_str());
            }
        }
        if failed.is_empty() {
            if let Some(recorder) = &ctx.file_rewind {
                for (key, _) in records.into_iter().flatten() {
                    let _ = fs::remove_file(recorder.directory.join(key));
                }
            }
            return Err(error);
        }
        return Err(AppError::Tool(format!(
            "{error}；以下文件未能自动恢复，请检查磁盘：{}",
            failed.join(", ")
        )));
    }
    Ok(records)
}
