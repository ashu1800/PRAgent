//! 结构查询只描述当前文件，不生成可用于编辑的快照。
pub(crate) mod graph;
mod index;
mod parser;
mod repo_map;

use std::io::Read;
use std::path::{Component, Path};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Semaphore;

use super::{ensure_within_workspace, MAX_TEXT_PREVIEW_BYTES};
use crate::error::{AppError, AppResult};
use crate::tools::truncate_utf8_prefix;

pub(crate) fn ast_grep_available(project: &Path) -> bool {
    parser::program(project).is_ok()
}

static SLOTS: Semaphore = Semaphore::const_new(2);
const RESULT_BYTES: usize = 16 * 1024;

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Mode {
    Outline,
    Symbol,
    Search,
    RepoMap,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    mode: Mode,
    path: String,
    symbol: Option<String>,
    line: Option<usize>,
    pattern: Option<String>,
    limit: Option<usize>,
}

impl Request {
    fn parse(args: Value) -> AppResult<Self> {
        let req: Self = serde_json::from_value(args).map_err(|e| {
            AppError::InvalidArg(format!(
                "请核对 mode、path、symbol、line、pattern 和整数 limit：{e}"
            ))
        })?;
        if req.path.trim().is_empty()
            || Path::new(&req.path)
                .components()
                .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
        {
            return Err(AppError::InvalidArg(
                "path 必须是工作区相对路径（workspace-relative），不允许 ..。".into(),
            ));
        }
        if req.limit.is_some_and(|n| !(1..=60).contains(&n)) {
            return Err(AppError::InvalidArg("limit 必须为 1..60 的整数。".into()));
        }
        if (req.mode == Mode::Symbol) != req.symbol.is_some()
            || req
                .symbol
                .as_deref()
                .is_some_and(|s| !Declaration::valid_name(s))
            || req.line.is_some_and(|n| n == 0 || req.mode != Mode::Symbol)
        {
            return Err(AppError::InvalidArg(
                "仅 symbol 模式需要精确名称 symbol，可指定从 1 开始的声明行 line。".into(),
            ));
        }
        if (req.mode == Mode::Search) != req.pattern.is_some()
            || req
                .pattern
                .as_deref()
                .is_some_and(|p| p.trim().is_empty() || p.contains('\0') || p.len() > 2048)
        {
            return Err(AppError::InvalidArg(
                "仅 search 模式需要非空 pattern，最长 2048 字节。".into(),
            ));
        }
        Ok(req)
    }
}

#[derive(Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Declaration {
    kind: String,
    name: String,
    line: usize,
    column: usize,
    start_line: usize,
    end_line: usize,
    #[serde(skip)]
    start_byte: usize,
    #[serde(skip)]
    end_byte: usize,
}

impl Declaration {
    fn valid_name(s: &str) -> bool {
        !s.is_empty()
            && s.len() <= 256
            && s.chars()
                .all(|c| matches!(c, '_' | '$' | '#') || unicode_ident::is_xid_continue(c))
    }
}

struct Source {
    text: String,
    lang: &'static str,
    starts: Vec<usize>,
}

impl Source {
    fn new(text: String, lang: &'static str) -> Self {
        let starts = std::iter::once(0)
            .chain(text.match_indices('\n').map(|(i, _)| i + 1))
            .collect();
        Self { text, lang, starts }
    }

    fn read(root: &Path, file: &Path) -> AppResult<Self> {
        let file = ensure_within_workspace(root, file)?;
        if !file.is_file() {
            return Err(AppError::InvalidArg(
                "请指定普通源文件（regular file），不能传目录。".into(),
            ));
        }
        let lang = parser::language(&file)
            .ok_or_else(|| AppError::InvalidArg("仅支持 Rust、TypeScript 和 TSX 文件。".into()))?;
        let mut options = std::fs::File::options();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let mut text = String::new();
        options
            .open(file)?
            .take(MAX_TEXT_PREVIEW_BYTES as u64 + 1)
            .read_to_string(&mut text)?;
        if text.len() > MAX_TEXT_PREVIEW_BYTES || text.contains('\0') {
            return Err(AppError::InvalidArg(
                "只解析不超过 512 KiB 的 UTF-8 源文件。".into(),
            ));
        }
        Ok(Self::new(text, lang))
    }

    fn line(&self, byte: usize) -> usize {
        self.starts.partition_point(|&start| start <= byte)
    }

    fn position(&self, byte: usize) -> (usize, usize) {
        let line = self.line(byte);
        let column = self.text[self.starts[line - 1]..byte]
            .encode_utf16()
            .count()
            + 1;
        (line, column)
    }

    // 将 1 起的行和 UTF-16 列换算为原始源码字节偏移，供声明范围归属使用。
    fn offset(&self, line: usize, column: usize) -> Option<usize> {
        let start = *self.starts.get(line.checked_sub(1)?)?;
        let end = self.text[start..]
            .find('\n')
            .map_or(self.text.len(), |newline| start + newline);
        let text = self.text[start..end].trim_end_matches('\r');
        let target = column.checked_sub(1)?;
        let mut units = 0usize;
        for (index, character) in text.char_indices() {
            if units == target {
                return Some(start + index);
            }
            units += character.len_utf16();
        }
        (units == target).then_some(start + text.len())
    }

    fn symbol(
        &self,
        items: &[Declaration],
        name: &str,
        line: Option<usize>,
        limit: usize,
    ) -> AppResult<Value> {
        let mut hits = items
            .iter()
            .filter(|d| d.name == name && line.is_none_or(|n| n == d.line));
        let hit = hits.next().ok_or_else(|| {
            AppError::Tool("没有符合 symbol 与 line 的声明，请先查询 outline。".into())
        })?;
        if hits.next().is_some() {
            return Err(AppError::Tool(
                "存在同名声明，请根据 outline 指定唯一的 line；同一行重名时请直接 read。".into(),
            ));
        }
        let mut text = String::new();
        let count = hit.end_line - hit.start_line + 1;
        for (i, row) in self.text[self.starts[hit.start_line - 1]..]
            .lines()
            .take(count.min(limit))
            .enumerate()
        {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&format!("{}| {row}", hit.start_line + i));
            if text.len() > RESULT_BYTES {
                break;
            }
        }
        let prefix = truncate_utf8_prefix(&text, RESULT_BYTES - 512);
        let mut result = json!({"mode":"symbol","name":hit.name,"line":hit.line,"column":hit.column,
            "startLine":hit.start_line,"endLine":hit.end_line,"text":prefix,"limited":count > limit || text.len() > prefix.len()});
        // JSON 转义也计入结果预算，不能把半截 JSON 交给下游。
        while result.to_string().len() > RESULT_BYTES {
            let text = result["text"].as_str().unwrap();
            result["text"] = json!(truncate_utf8_prefix(text, text.len() / 2));
            result["limited"] = json!(true);
        }
        Ok(result)
    }
}

fn bounded(mut value: Value, field: &str) -> Value {
    // 只验算各项一次，按完整 JSON 条目裁剪，保留顺序。
    let mut remaining = RESULT_BYTES - 128;
    let items = value[field].as_array_mut().unwrap();
    for (i, item) in items.iter().enumerate() {
        let size = item.to_string().len() + 1;
        if size > remaining {
            items.truncate(i);
            value["limited"] = json!(true);
            break;
        }
        remaining -= size;
    }
    value
}

/// 只在内存中生成替换结果；文件读取和版本核对由重构调用方负责。
pub(crate) async fn rewrite(
    project: &Path,
    path: &Path,
    original: &str,
    pattern: &str,
    replacement: &str,
) -> AppResult<(String, usize)> {
    let _slot = SLOTS
        .try_acquire()
        .map_err(|_| AppError::Tool("结构查询忙，请稍后重试。".into()))?;
    let lang = parser::language(path)
        .ok_or_else(|| AppError::InvalidArg("仅支持 Rust、TypeScript 和 TSX 文件。".into()))?;
    let source = Source::new(original.to_owned(), lang);
    parser::rewrite(&parser::program(project)?, &source, pattern, replacement).await
}

pub(crate) async fn query(
    args: Value,
    cwd: &Path,
    project: &Path,
    index_dir: Option<&Path>,
) -> AppResult<Value> {
    let req = Request::parse(args)?;
    let _slot = SLOTS
        .try_acquire()
        .map_err(|_| AppError::Tool("结构查询忙，请稍后重试。".into()))?;
    let root = ensure_within_workspace(project, cwd)?;
    let target = ensure_within_workspace(&root, &root.join(&req.path))?;
    let program = parser::program(project)?;
    if req.mode == Mode::RepoMap {
        if !target.is_dir() {
            return Err(AppError::InvalidArg("repoMap 的 path 必须是目录。".into()));
        }
        let index = index_dir.and_then(|dir| index::Index::open(dir, &root, project, &program));
        return repo_map::query(root, target, program, index, req.limit.unwrap_or(24)).await;
    }
    let source = Source::read(&root, &target)?;
    let limit = req.limit.unwrap_or(60);
    let result = if let Some(pattern) = req.pattern {
        let matches = parser::search(&program, &source, &pattern).await?;
        let mut limited = matches.len() > limit;
        let mut items = Vec::new();
        for range in matches.into_iter().take(limit) {
            let (line, column) = source.position(range.start);
            let end_line = source.line(range.end - 1);
            let text = truncate_utf8_prefix(&source.text[range.clone()], 512);
            limited |= text.len() < range.len();
            items.push(json!({"line":line,"column":column,"endLine":end_line,"text":text}));
        }
        bounded(
            json!({"mode":"search","items":items,"limited":limited}),
            "items",
        )
    } else {
        let mut items = parser::declarations(&program, &source).await?;
        if let Some(name) = req.symbol {
            source.symbol(&items, &name, req.line, limit)?
        } else {
            let limited = items.len() > limit;
            items.truncate(limit);
            bounded(
                json!({"mode":"outline","items":items,"limited":limited}),
                "items",
            )
        }
    };
    if Source::read(&root, &root.join(req.path))?.text != source.text {
        return Err(AppError::Tool("解析期间文件发生变化，请重新查询。".into()));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unrelated_parameters_and_keeps_complete_json_entries() {
        for input in [
            json!({"mode":"outline","path":"a.ts","pattern":"foo()"}),
            json!({"mode":"search","path":"a.ts","pattern":"foo()","rewrite":"bar()"}),
            json!({"mode":"repoMap","path":".","line":1}),
        ] {
            assert!(Request::parse(input).is_err());
        }
        let item = json!({"text": "\"中".repeat(125)});
        let result = bounded(
            json!({"mode":"search", "items":vec![&item;60], "limited":false}),
            "items",
        );
        assert!(result.to_string().len() <= RESULT_BYTES);
        assert_eq!(result["limited"], true);
        assert_eq!(result["items"][0], item);
    }

    #[tokio::test]
    #[ignore = "需要工作区外的 ast-grep，设置 PRAGENT_AST_GREP 后离线执行"]
    async fn real_structure_index_tracks_contents_scope_and_ignores() {
        let dir = std::env::temp_dir().join(format!("pce-index-{}", uuid::Uuid::new_v4()));
        let repo = dir.join("repo");
        let cache = dir.join("code-structure");
        std::fs::create_dir_all(&repo).unwrap();
        let root = repo.canonicalize().unwrap();
        let file = root.join("view.tsx");
        std::fs::write(root.join("sgconfig.yml"), "[invalid").unwrap();
        std::fs::write(
            &file,
            "export const View = () => <div>not-in-index</div>;\r\n",
        )
        .unwrap();
        std::fs::write(root.join("main.rs"), "fn main() {}\n").unwrap();
        let map = || {
            query(
                json!({"mode":"repoMap","path":"."}),
                &root,
                &root,
                Some(&cache),
            )
        };
        let first = query(json!({"mode":"repoMap","path":"."}), &root, &root, None)
            .await
            .unwrap();
        assert_eq!(first["files"].as_array().unwrap().len(), 2);
        assert!(!cache.exists());
        assert_eq!(map().await.unwrap()["cacheHits"], 0);
        let warm = map().await.unwrap();
        assert_eq!(warm["cacheHits"], 2);
        assert_eq!(warm["files"], first["files"]);
        std::fs::write(
            &file,
            "export const Next = () => <div>not-in-index</div>;\r\n",
        )
        .unwrap();
        let changed = map().await.unwrap();
        assert_eq!(changed["cacheHits"], 1);
        assert_eq!(changed["files"][1]["items"][0]["name"], "Next");
        std::fs::write(root.join(".gitignore"), "view.tsx\n").unwrap();
        let filtered = map().await.unwrap();
        assert_eq!(filtered["files"].as_array().unwrap().len(), 1);
        assert_eq!(filtered["files"][0]["path"], "main.rs");
        std::fs::remove_file(root.join("main.rs")).unwrap();
        assert_eq!(map().await.unwrap()["files"], json!([]));
        let db = std::fs::read(cache.join("declarations.sqlite3")).unwrap();
        assert!(!String::from_utf8_lossy(&db).contains("not-in-index"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn coordinates_and_symbol_use_original_crlf_bytes_and_utf16_columns() {
        let source = Source::new(
            "// 说明\r\n/*😀*/function\r\n名字() {\r\n  return 42;\r\n}\r\n".into(),
            "TypeScript",
        );
        assert_eq!(
            source.position(source.text.find("function").unwrap()),
            (2, 7)
        );
        assert_eq!(source.offset(2, 7), source.text.find("function"));
        assert_eq!(source.offset(2, 4), None);
        assert_eq!(source.offset(3, 1), source.text.find("名字"));
        let decl = Declaration {
            kind: "function_declaration".into(),
            name: "名字".into(),
            line: 3,
            column: 1,
            start_line: 2,
            end_line: 5,
            start_byte: 0,
            end_byte: 0,
        };
        let result = source.symbol(&[decl], "名字", Some(3), 2).unwrap();
        assert_eq!(result["text"], "2| /*😀*/function\n3| 名字() {");
        assert_eq!(result["limited"], true);
    }
}
