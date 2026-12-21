//! 目录范围、忽略规则和内容均以本次遍历为准，索引只省去重复的解析。
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use ignore::WalkBuilder;
use serde_json::{json, Value};

use super::{bounded, index::Index, parser, Source};
use crate::error::{AppError, AppResult};

const MAX_ENTRIES: usize = 4_000;
const MAX_BYTES: usize = 8 * 1024 * 1024;
pub(super) const ITEMS_PER_FILE: usize = 8;

fn collect(root: &Path, target: PathBuf, limit: usize) -> (Vec<PathBuf>, bool) {
    let start = Instant::now();
    let walker = WalkBuilder::new(root)
        .parents(false)
        .git_global(false)
        .require_git(false)
        .follow_links(false)
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(move |entry| {
            let path = entry.path();
            entry.depth() == 0
                || ((path.starts_with(&target) || target.starts_with(path))
                    && !entry.file_name().to_string_lossy().starts_with('.')
                    && !matches!(
                        entry.file_name().to_str(),
                        Some("target" | "node_modules" | "dist" | "build")
                    )
                    && !entry.path_is_symlink()
                    && (!entry.file_type().is_some_and(|t| t.is_dir())
                        || !path.join(".git").exists()))
        })
        .build();
    let mut paths = Vec::new();
    let mut limited = false;
    for (i, entry) in walker.enumerate() {
        if i >= MAX_ENTRIES || start.elapsed() > Duration::from_secs(2) {
            limited = true;
            break;
        }
        let Ok(entry) = entry else {
            limited = true;
            continue;
        };
        if entry.file_type().is_some_and(|t| t.is_file())
            && parser::language(entry.path()).is_some()
        {
            if paths.len() == limit {
                limited = true;
                break;
            }
            paths.push(entry.into_path());
        }
    }
    (paths, limited)
}

pub(super) async fn query(
    root: PathBuf,
    target: PathBuf,
    program: PathBuf,
    mut index: Option<Index>,
    limit: usize,
) -> AppResult<Value> {
    let (root, paths, mut limited) = tokio::task::spawn_blocking(move || {
        let (paths, limited) = collect(&root, target, limit);
        (root, paths, limited)
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?;
    let mut files = Vec::new();
    let mut bytes = 0;
    let mut hits = 0;
    let start = Instant::now();
    for file in paths {
        if start.elapsed() >= Duration::from_secs(6) {
            limited = true;
            break;
        }
        let Some(path) = file.strip_prefix(&root).ok().and_then(Path::to_str) else {
            limited = true;
            continue;
        };
        let path = path.replace(std::path::MAIN_SEPARATOR, "/");
        let Ok(source) = Source::read(&root, &file) else {
            limited = true;
            continue;
        };
        bytes += source.text.len();
        if bytes > MAX_BYTES {
            limited = true;
            break;
        }
        let digest = index.as_ref().map(|_| Index::digest(&source.text));
        let cached = index
            .as_ref()
            .zip(digest.as_deref())
            .and_then(|(db, hash)| db.lookup(&path, hash));
        let mut items = if let Some(items) = cached {
            hits += 1;
            items
        } else {
            let mut items = parser::declarations(&program, &source).await?;
            // 多保留一条用于命中缓存时判断是否有省略，不把源码正文写入数据库。
            items.truncate(ITEMS_PER_FILE + 1);
            if let Some((db, hash)) = index.as_mut().zip(digest.as_deref()) {
                db.store(&path, hash, &items);
            }
            items
        };
        limited |= items.len() > ITEMS_PER_FILE;
        items.truncate(ITEMS_PER_FILE);
        files.push(json!({"path":path, "items":items}));
    }
    Ok(bounded(
        json!({"mode":"repoMap", "files":files, "limited":limited, "cacheHits":hits}),
        "files",
    ))
}
