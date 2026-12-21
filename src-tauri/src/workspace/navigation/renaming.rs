//! 只读生成 Rust/TypeScript 语义重命名预览，校验目标文件、范围与限额后返回每文件新旧文本。
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;
use url::Url;

use super::{
    lsp, read_source, source_at, Language, Mode, NavigationRequest, NavigationResult, SEMANTIC_SLOT,
};
use crate::config::{paths::PiPaths, project_trust::ProjectTrust};
use crate::error::{AppError, AppResult};

const MAX_RENAME_FILES: usize = 12;
const MAX_RENAME_REPLACEMENTS: usize = 256;

const RUST_KEYWORDS: &[&str] = &[
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern",
    "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub",
    "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type",
    "unsafe", "use", "where", "while", "abstract", "become", "box", "do", "final", "macro",
    "override", "priv", "typeof", "unsized", "virtual", "yield", "try", "gen", "_",
];

const TYPESCRIPT_KEYWORDS: &[&str] = &[
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "else",
    "enum",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "function",
    "if",
    "import",
    "in",
    "instanceof",
    "new",
    "null",
    "return",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "typeof",
    "var",
    "void",
    "while",
    "with",
    "implements",
    "interface",
    "let",
    "package",
    "private",
    "protected",
    "public",
    "static",
    "yield",
    "await",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct RenameFile {
    pub path: String,
    pub before: String,
    pub after: String,
    pub replacements: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RangePosition {
    line: u32,
    character: u32,
}

#[derive(Debug, Clone)]
struct RawEdit {
    start: RangePosition,
    end: RangePosition,
    new_text: String,
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::InvalidArg(message.into())
}

fn navigation_error(result: NavigationResult) -> AppError {
    invalid(match result {
        NavigationResult::Unsupported => {
            "不支持重命名：仅支持 Rust 与 TypeScript/TSX 源文件。"
        }
        NavigationResult::InvalidPosition => {
            "重命名位置无效：需要 1 起的行号与 UTF-16 列号，且位于标识符内。"
        }
        NavigationResult::Untrusted => "工作区未受信任，无法执行语言服务器重命名。",
        NavigationResult::MissingServer => {
            "未找到所需语言服务器：请检查 PATH 中的 rust-analyzer，或提供带全局 TypeScript 的 Node（PRAGENT_TSSERVER 可指向 tsserver.js）。"
        }
        NavigationResult::Stale => "源文件已变化或无法读取，请重试重命名预览。",
        NavigationResult::Busy => "另一个语义查询正在运行，请稍后重试重命名预览。",
        NavigationResult::TimedOut => "语言服务器重命名预览超时。",
        NavigationResult::Unavailable => "重命名预览不可用：此位置无法重命名，或语言服务器返回错误。",
        _ => "重命名预览不可用。",
    })
}

fn plain_identifier(name: &str, allow_dollar: bool) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    let first_ok =
        first == '_' || (allow_dollar && first == '$') || unicode_ident::is_xid_start(first);
    first_ok
        && chars.all(|character| {
            character == '_'
                || (allow_dollar && character == '$')
                || unicode_ident::is_xid_continue(character)
        })
}

fn valid_new_name(language: Language, new_name: &str, old_name: &str) -> AppResult<()> {
    let valid = match language {
        Language::Rust => match new_name.strip_prefix("r#") {
            Some(raw) => {
                plain_identifier(raw, false)
                    && !matches!(raw, "_" | "self" | "Self" | "super" | "crate")
            }
            None => plain_identifier(new_name, false) && !RUST_KEYWORDS.contains(&new_name),
        },
        Language::TypeScript => {
            plain_identifier(new_name, true) && !TYPESCRIPT_KEYWORDS.contains(&new_name)
        }
        _ => false,
    };
    if !valid {
        return Err(invalid("非法新标识符：新名称不是源语言的有效标识符。"));
    }
    let same = if language == Language::Rust {
        new_name.strip_prefix("r#").unwrap_or(new_name)
            == old_name.strip_prefix("r#").unwrap_or(old_name)
    } else {
        new_name == old_name
    };
    if same {
        return Err(invalid("新名称不能与现有符号同名。"));
    }
    Ok(())
}

/// 将 LSP 的 0 起 line/UTF-16 character 映射到原文中的字节边界。
fn offset_at(text: &str, position: RangePosition) -> Option<usize> {
    let line_start = if position.line == 0 {
        0
    } else {
        text.match_indices('\n').nth(position.line as usize - 1)?.0 + 1
    };
    let rest = &text[line_start..];
    let line_end = rest.find('\n').unwrap_or(rest.len());
    let mut line = &rest[..line_end];
    if let Some(without_cr) = line.strip_suffix('\r') {
        line = without_cr;
    }
    let mut units = 0u32;
    for (index, character) in line.char_indices() {
        if position.character == units {
            return Some(line_start + index);
        }
        let next = units.checked_add(character.len_utf16() as u32)?;
        if position.character < next {
            return None;
        }
        units = next;
    }
    (position.character == units).then_some(line_start + line.len())
}

fn relative_path(root: &Path, file: &Path) -> Option<String> {
    let relative = file.strip_prefix(root).ok()?;
    if relative.as_os_str().is_empty() {
        return None;
    }
    Some(
        relative
            .iter()
            .map(|part| part.to_str())
            .collect::<Option<Vec<_>>>()?
            .join("/"),
    )
}

fn nested_git(file: &Path, project: &Path) -> bool {
    file.ancestors()
        .skip(1)
        .take_while(|dir| *dir != project)
        .any(|dir| dir.join(".git").exists())
}

fn lsp_position(value: &Value) -> Option<RangePosition> {
    Some(RangePosition {
        line: u32::try_from(value.get("line")?.as_u64()?).ok()?,
        character: u32::try_from(value.get("character")?.as_u64()?).ok()?,
    })
}

fn typescript_position(value: &Value) -> Option<RangePosition> {
    Some(RangePosition {
        line: u32::try_from(value.get("line")?.as_u64()?)
            .ok()?
            .checked_sub(1)?,
        character: u32::try_from(value.get("offset")?.as_u64()?)
            .ok()?
            .checked_sub(1)?,
    })
}

fn optional_typescript_text(value: Option<&Value>) -> AppResult<String> {
    match value {
        None | Some(Value::Null) => Ok(String::new()),
        Some(Value::String(text)) => Ok(text.clone()),
        _ => Err(invalid(
            "TypeScript 重命名返回了无效的 prefixText/suffixText。",
        )),
    }
}

fn path_from_uri(uri: &str) -> AppResult<PathBuf> {
    let url = Url::parse(uri).map_err(|_| invalid("重命名编辑包含无效的文件 URI。"))?;
    if url.scheme() != "file"
        || url.host_str().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(invalid("重命名编辑必须指向本地文件 URI。"));
    }
    url.to_file_path()
        .map_err(|_| invalid("重命名编辑 URI 不是有效的本地路径。"))
}

fn lsp_edits(edit: &Value) -> AppResult<Vec<(PathBuf, Vec<RawEdit>)>> {
    let Some(object) = edit.as_object() else {
        return Err(invalid("重命名预览返回了不支持的工作区编辑。"));
    };
    match object.get("resourceOperations") {
        None | Some(Value::Null) => {}
        Some(Value::Array(items)) if items.is_empty() => {}
        _ => {
            return Err(invalid(
                "重命名预览不支持资源操作（resourceOperations/documentChanges kind）。",
            ))
        }
    }
    let mut result = Vec::new();
    if let Some(changes) = object.get("documentChanges") {
        let changes = changes
            .as_array()
            .ok_or_else(|| invalid("重命名预览返回了无效的 documentChanges。"))?;
        for change in changes {
            if change.get("kind").is_some() {
                return Err(invalid(
                    "重命名预览不支持资源操作（resourceOperations/documentChanges kind）。",
                ));
            }
            let uri = change
                .pointer("/textDocument/uri")
                .and_then(Value::as_str)
                .ok_or_else(|| invalid("重命名文档变更缺少文件 URI。"))?;
            let edits = change
                .get("edits")
                .and_then(Value::as_array)
                .ok_or_else(|| invalid("重命名文档变更缺少文本编辑。"))?;
            result.push((path_from_uri(uri)?, lsp_text_edits(edits)?));
        }
    } else if let Some(changes) = object.get("changes") {
        let changes = changes
            .as_object()
            .ok_or_else(|| invalid("重命名预览返回了无效的 changes。"))?;
        for (uri, edits) in changes {
            let edits = edits
                .as_array()
                .ok_or_else(|| invalid("重命名文件变更缺少文本编辑。"))?;
            result.push((path_from_uri(uri)?, lsp_text_edits(edits)?));
        }
    }
    Ok(result)
}

fn lsp_text_edits(edits: &[Value]) -> AppResult<Vec<RawEdit>> {
    edits
        .iter()
        .map(|edit| {
            let range = edit
                .get("range")
                .ok_or_else(|| invalid("重命名文本编辑缺少 range。"))?;
            let start = lsp_position(
                range
                    .get("start")
                    .ok_or_else(|| invalid("重命名文本编辑 range 缺少 start。"))?,
            )
            .ok_or_else(|| invalid("重命名文本编辑的起始位置无效。"))?;
            let end = lsp_position(
                range
                    .get("end")
                    .ok_or_else(|| invalid("重命名文本编辑 range 缺少 end。"))?,
            )
            .ok_or_else(|| invalid("重命名文本编辑的结束位置无效。"))?;
            let new_text = edit
                .get("newText")
                .and_then(Value::as_str)
                .ok_or_else(|| invalid("重命名文本编辑缺少 newText。"))?
                .to_owned();
            Ok(RawEdit {
                start,
                end,
                new_text,
            })
        })
        .collect()
}

fn typescript_edits(result: &Value, new_name: &str) -> AppResult<Vec<(PathBuf, Vec<RawEdit>)>> {
    if result.pointer("/info/canRename").and_then(Value::as_bool) != Some(true) {
        let detail = result
            .pointer("/info/localizedErrorMessage")
            .and_then(Value::as_str)
            .unwrap_or("Cannot rename the symbol at this position.");
        return Err(invalid(format!("TypeScript 重命名被拒绝：{detail}")));
    }
    let groups = result
        .get("locs")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("TypeScript 重命名未返回任何位置。"))?;
    let mut files = Vec::new();
    for group in groups {
        let file = group
            .get("file")
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("TypeScript 重命名位置缺少文件路径。"))?;
        let locs = group
            .get("locs")
            .and_then(Value::as_array)
            .ok_or_else(|| invalid("TypeScript 重命名文件组缺少 locations。"))?;
        let mut edits = Vec::with_capacity(locs.len());
        for loc in locs {
            let start = typescript_position(
                loc.get("start")
                    .ok_or_else(|| invalid("TypeScript 重命名位置缺少 start。"))?,
            )
            .ok_or_else(|| invalid("TypeScript 重命名位置起点无效。"))?;
            let end = typescript_position(
                loc.get("end")
                    .ok_or_else(|| invalid("TypeScript 重命名位置缺少 end。"))?,
            )
            .ok_or_else(|| invalid("TypeScript 重命名位置终点无效。"))?;
            let prefix = optional_typescript_text(loc.get("prefixText"))?;
            let suffix = optional_typescript_text(loc.get("suffixText"))?;
            edits.push(RawEdit {
                start,
                end,
                new_text: format!("{prefix}{new_name}{suffix}"),
            });
        }
        if !edits.is_empty() {
            files.push((PathBuf::from(file), edits));
        }
    }
    Ok(files)
}

fn rename_target(
    path: &Path,
    root: &Path,
    project: &Path,
    language: Language,
) -> AppResult<PathBuf> {
    if !path.is_absolute() {
        return Err(invalid("重命名编辑必须指向绝对文件路径。"));
    }
    let target = path
        .canonicalize()
        .map_err(|_| invalid("重命名编辑指向不存在的文件。"))?;
    if !target.starts_with(root) || !target.starts_with(project) {
        return Err(invalid("重命名编辑越界：目标文件位于工作区之外。"));
    }
    if nested_git(&target, project) {
        return Err(invalid("重命名编辑目标位于嵌套 Git 仓库中，已拒绝。"));
    }
    if Language::of(&target) != Some(language) {
        return Err(invalid("重命名编辑目标文件的语言不受支持。"));
    }
    Ok(target)
}

fn apply_edits(
    relative: &str,
    before: &str,
    edits: &mut [RawEdit],
    symbol: &str,
    language: Language,
) -> AppResult<(String, usize)> {
    let mut resolved = Vec::with_capacity(edits.len());
    for edit in edits.iter() {
        let start = offset_at(before, edit.start)
            .ok_or_else(|| invalid(format!("重命名编辑范围超出 {relative} 的文本范围。")))?;
        let end = offset_at(before, edit.end)
            .ok_or_else(|| invalid(format!("重命名编辑范围超出 {relative} 的文本范围。")))?;
        if start >= end {
            return Err(invalid(format!(
                "重命名编辑范围为空或起止颠倒：{relative}。"
            )));
        }
        let old = &before[start..end];
        let expected = old == symbol
            || (language == Language::Rust
                && (old.strip_prefix("r#") == Some(symbol)
                    || old.strip_prefix('\'') == Some(symbol)));
        if !expected {
            return Err(invalid(format!(
                "旧文本不一致：{relative} 中的重命名范围与当前符号不匹配。"
            )));
        }
        resolved.push((start, end, edit.new_text.as_str()));
    }
    resolved.sort_by_key(|(start, end, _)| (*start, *end));
    for pair in resolved.windows(2) {
        if pair[1].0 < pair[0].1 {
            return Err(invalid(format!("重命名编辑范围重叠：{relative}。")));
        }
    }
    let mut after = String::with_capacity(before.len());
    let mut last = 0;
    for (start, end, new_text) in &resolved {
        after.push_str(&before[last..*start]);
        after.push_str(new_text);
        last = *end;
    }
    after.push_str(&before[last..]);
    Ok((after, resolved.len()))
}

fn build_files(
    root: &Path,
    project: &Path,
    language: Language,
    symbol: &str,
    raw: Vec<(PathBuf, Vec<RawEdit>)>,
) -> AppResult<Vec<RenameFile>> {
    let mut groups: BTreeMap<PathBuf, Vec<RawEdit>> = BTreeMap::new();
    for (path, edits) in raw {
        if edits.is_empty() {
            continue;
        }
        let target = rename_target(&path, root, project, language)?;
        groups.entry(target).or_default().extend(edits);
    }
    let total: usize = groups.values().map(Vec::len).sum();
    if groups.is_empty() {
        return Err(invalid(
            "重命名在此位置没有产生任何编辑（缺失位置或没有可重命名的符号）。",
        ));
    }
    if groups.len() > MAX_RENAME_FILES {
        let count = groups.len();
        return Err(invalid(format!(
            "重命名影响 {count} 个文件，超过预览上限 {MAX_RENAME_FILES} 个文件，已拒绝整批。"
        )));
    }
    if total > MAX_RENAME_REPLACEMENTS {
        return Err(invalid(format!(
            "重命名共 {total} 处替换，超过预览上限 {MAX_RENAME_REPLACEMENTS} 处，已拒绝整批。"
        )));
    }
    let mut files = Vec::with_capacity(groups.len());
    for (target, mut edits) in groups {
        let relative = relative_path(root, &target)
            .ok_or_else(|| invalid("重命名编辑越界：目标文件位于工作区之外。"))?;
        let before = read_source(&target)
            .ok_or_else(|| invalid(format!("无法读取 {relative} 以生成重命名预览。")))?;
        let (after, replacements) = apply_edits(&relative, &before, &mut edits, symbol, language)?;
        files.push(RenameFile {
            path: relative,
            before,
            after,
            replacements,
        });
    }
    // 生成期间任何目标文件被改动都拒绝整批，避免返回与磁盘不一致的旧文本。
    for file in &files {
        let current = read_source(&root.join(&file.path));
        if current.as_deref() != Some(file.before.as_str()) {
            let path = &file.path;
            return Err(invalid(format!(
                "{path} 在生成重命名预览期间发生变化，已拒绝整批。"
            )));
        }
    }
    files.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(files)
}

pub(crate) async fn rename(
    cwd: &Path,
    paths: &PiPaths,
    path: &str,
    line: u32,
    column: u32,
    new_name: &str,
) -> AppResult<Vec<RenameFile>> {
    rename_with(
        cwd,
        paths,
        path,
        line,
        column,
        new_name,
        |project, language| language.resolve(project),
    )
    .await
}

async fn rename_with(
    cwd: &Path,
    paths: &PiPaths,
    path: &str,
    line: u32,
    column: u32,
    new_name: &str,
    find_server: impl FnOnce(&Path, Language) -> Option<PathBuf>,
) -> AppResult<Vec<RenameFile>> {
    let request = NavigationRequest {
        path: path.to_owned(),
        revision: String::new(),
        line,
        column,
        mode: Mode::References,
    };
    let cwd_to_read = cwd.to_path_buf();
    let source =
        match tokio::task::spawn_blocking(move || source_at(&cwd_to_read, &request, true)).await {
            Ok(Ok(source)) => source,
            Ok(Err(result)) => return Err(navigation_error(result)),
            Err(_) => return Err(navigation_error(NavigationResult::Unavailable)),
        };
    if !matches!(source.language, Language::Rust | Language::TypeScript) {
        return Err(navigation_error(NavigationResult::Unsupported));
    }
    valid_new_name(source.language, new_name, &source.symbol)?;

    let Ok(trust) = ProjectTrust::inspect(paths, &source.root) else {
        return Err(navigation_error(NavigationResult::Untrusted));
    };
    let Some(project) = trust.trusted_root() else {
        return Err(navigation_error(NavigationResult::Untrusted));
    };
    if !source.root.starts_with(project) || nested_git(&source.file, project) {
        return Err(invalid("工作区未受信任或位于嵌套 Git 仓库中，禁止重命名。"));
    }
    let Some(server) = find_server(project, source.language) else {
        return Err(navigation_error(NavigationResult::MissingServer));
    };
    if !trust.still_trusted(paths, cwd) {
        return Err(navigation_error(NavigationResult::Untrusted));
    }
    let Ok(_permit) = SEMANTIC_SLOT.try_acquire() else {
        return Err(navigation_error(NavigationResult::Busy));
    };
    let result = match lsp::rename(&server, paths, cwd, &trust, &source, new_name).await {
        Ok(result) => result,
        Err(result) => return Err(navigation_error(result)),
    };
    if !trust.still_trusted(paths, cwd) {
        return Err(navigation_error(NavigationResult::Untrusted));
    }
    if read_source(&source.file).as_ref() != Some(&source.text) {
        return Err(navigation_error(NavigationResult::Stale));
    }
    let edits = match source.language {
        Language::Rust => lsp_edits(&result)?,
        Language::TypeScript => typescript_edits(&result, new_name)?,
        _ => return Err(navigation_error(NavigationResult::Unsupported)),
    };
    build_files(
        &source.root,
        project,
        source.language,
        &source.symbol,
        edits,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::project_trust::set_project_trust;
    use serde_json::json;

    #[test]
    fn validates_new_names_per_language_and_rejects_same_name() {
        assert!(valid_new_name(Language::Rust, "kind", "type").is_ok());
        assert!(valid_new_name(Language::Rust, "r#type", "kind").is_ok());
        for bad in [
            "", "1bad", "bad-name", "bad name", "fn", "type", "_", "r#_", "a$b",
        ] {
            assert!(valid_new_name(Language::Rust, bad, "old").is_err(), "{bad}");
        }
        assert!(valid_new_name(Language::TypeScript, "$value_2", "old").is_ok());
        for bad in ["", "1bad", "bad-name", "class", "let", "await", "a#b"] {
            assert!(
                valid_new_name(Language::TypeScript, bad, "old").is_err(),
                "{bad}"
            );
        }
        assert!(valid_new_name(Language::Rust, "old", "old").is_err());
        assert!(valid_new_name(Language::Rust, "r#old", "old").is_err());
        assert!(valid_new_name(Language::TypeScript, "old", "old").is_err());
    }

    #[test]
    fn applies_utf16_ranges_with_crlf_and_rejects_overlap_or_mismatch() {
        let before = "const 名字 = 1;\r\nconst x = {foo};\r\n";
        let first = before.find("名字").unwrap();
        let second = before.find("foo").unwrap();
        let pos = |offset: usize| {
            let prefix = &before[..offset];
            let line = prefix.matches('\n').count() as u32;
            let line_start = prefix.rfind('\n').map_or(0, |index| index + 1);
            RangePosition {
                line,
                character: before[line_start..offset].encode_utf16().count() as u32,
            }
        };
        let mut chinese = vec![RawEdit {
            start: pos(first),
            end: pos(first + "名字".len()),
            new_text: "值".into(),
        }];
        let (after, count) =
            apply_edits("a.ts", before, &mut chinese, "名字", Language::TypeScript).unwrap();
        assert_eq!(count, 1);
        assert_eq!(after, "const 值 = 1;\r\nconst x = {foo};\r\n");

        let mut shorthand = vec![RawEdit {
            start: pos(second),
            end: pos(second + 3),
            new_text: "foo: bar".into(),
        }];
        let (after, count) =
            apply_edits("a.ts", before, &mut shorthand, "foo", Language::TypeScript).unwrap();
        assert_eq!(count, 1);
        assert_eq!(after, "const 名字 = 1;\r\nconst x = {foo: bar};\r\n");

        let mut overlapping = vec![
            RawEdit {
                start: pos(second),
                end: pos(second + 3),
                new_text: "a".into(),
            },
            RawEdit {
                start: pos(second),
                end: pos(second + 3),
                new_text: "b".into(),
            },
        ];
        assert!(apply_edits(
            "a.ts",
            before,
            &mut overlapping,
            "foo",
            Language::TypeScript
        )
        .is_err());

        let mut mismatched = vec![RawEdit {
            start: pos(second),
            end: pos(second + 3),
            new_text: "bar".into(),
        }];
        assert!(apply_edits("a.ts", before, &mut mismatched, "baz", Language::TypeScript).is_err());

        let raw = "fn r#type() {}\n";
        let start = raw.find("r#type").unwrap();
        let end = start + "r#type".len();
        let position = |offset: usize| RangePosition {
            line: 0,
            character: raw[..offset].encode_utf16().count() as u32,
        };
        let mut raw_edit = vec![RawEdit {
            start: position(start),
            end: position(end),
            new_text: "kind".into(),
        }];
        let (after, count) =
            apply_edits("a.rs", raw, &mut raw_edit, "type", Language::Rust).unwrap();
        assert_eq!(count, 1);
        assert_eq!(after, "fn kind() {}\n");

        let lifetime = "pub fn f<'a>(x: &'a i32) {}\n";
        let lifetime_pos = |offset: usize| RangePosition {
            line: 0,
            character: lifetime[..offset].encode_utf16().count() as u32,
        };
        let mut lifetime_edits = vec![
            RawEdit {
                start: lifetime_pos(9),
                end: lifetime_pos(11),
                new_text: "'b".into(),
            },
            RawEdit {
                start: lifetime_pos(17),
                end: lifetime_pos(19),
                new_text: "'b".into(),
            },
        ];
        let (after, count) =
            apply_edits("a.rs", lifetime, &mut lifetime_edits, "a", Language::Rust).unwrap();
        assert_eq!(count, 2);
        assert_eq!(after, "pub fn f<'b>(x: &'b i32) {}\n");
    }

    #[test]
    fn parses_typescript_prefix_suffix_and_lsp_resource_operations() {
        let ts = json!({
            "info": {"canRename": true},
            "locs": [{"file": "C:/proj/a.ts", "locs": [
                {"start": {"line": 1, "offset": 14}, "end": {"line": 1, "offset": 17}, "prefixText": "foo: "},
                {"start": {"line": 2, "offset": 5}, "end": {"line": 2, "offset": 8}, "suffixText": " as next"}
            ]}]
        });
        let files = typescript_edits(&ts, "bar").unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].0, PathBuf::from("C:/proj/a.ts"));
        assert_eq!(files[0].1[0].new_text, "foo: bar");
        assert_eq!(files[0].1[1].new_text, "bar as next");
        assert_eq!(
            (files[0].1[0].start.line, files[0].1[0].start.character),
            (0, 13)
        );
        assert!(typescript_edits(&json!({"info": {"canRename": false}}), "bar").is_err());

        let uri = "file:///C:/proj/a.ts";
        let lsp = json!({"documentChanges": [{"textDocument": {"uri": uri}, "edits": [{
            "range": {"start": {"line": 0, "character": 6}, "end": {"line": 0, "character": 9}},
            "newText": "next"
        }]}]});
        let parsed = lsp_edits(&lsp).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].0, path_from_uri(uri).unwrap());
        assert!(lsp_edits(
            &json!({"documentChanges": [{"kind": "rename", "oldUri": uri, "newUri": uri}]})
        )
        .is_err());
        assert!(lsp_edits(&json!({"resourceOperations": [{"kind": "delete"}]})).is_err());
    }

    #[test]
    fn rejects_batches_over_file_or_replacement_limits() {
        let temp = crate::workspace::git::TempDir::new().unwrap();
        let root = temp.0.canonicalize().unwrap();
        let edit = |path: &str| {
            (
                root.join(path),
                vec![RawEdit {
                    start: RangePosition {
                        line: 0,
                        character: 0,
                    },
                    end: RangePosition {
                        line: 0,
                        character: 1,
                    },
                    new_text: "b".into(),
                }],
            )
        };
        let mut files = Vec::new();
        for index in 0..=MAX_RENAME_FILES {
            let name = format!("f{index}.rs");
            std::fs::write(root.join(&name), "a\n").unwrap();
            files.push(edit(&name));
        }
        assert!(build_files(&root, &root, Language::Rust, "a", files).is_err());

        std::fs::write(root.join("many.rs"), "a\n".repeat(300)).unwrap();
        let many: Vec<RawEdit> = (0..=MAX_RENAME_REPLACEMENTS)
            .map(|index| RawEdit {
                start: RangePosition {
                    line: index as u32,
                    character: 0,
                },
                end: RangePosition {
                    line: index as u32,
                    character: 1,
                },
                new_text: "b".into(),
            })
            .collect();
        let error = build_files(
            &root,
            &root,
            Language::Rust,
            "a",
            vec![(root.join("many.rs"), many)],
        )
        .unwrap_err();
        assert!(error.to_string().contains("处替换"));
    }

    #[tokio::test]
    async fn rejects_untrusted_workspace_and_invalid_position_before_server_lookup() {
        let temp = crate::workspace::git::TempDir::new().unwrap();
        let workspace = temp.0.join("project");
        std::fs::create_dir_all(workspace.join("src")).unwrap();
        let paths = PiPaths::resolve_with_dir(Some(&temp.0.join("agent")));
        std::fs::write(workspace.join("src/lib.rs"), "fn foo() {}\n").unwrap();
        let deny = ProjectTrust::inspect(&paths, &workspace).unwrap().status();
        set_project_trust(&paths, &workspace, &deny.revision, false).unwrap();
        let denied = rename_with(&workspace, &paths, "src/lib.rs", 1, 4, "bar", |_, _| {
            panic!("untrusted workspace must not resolve a server")
        })
        .await;
        assert!(denied.unwrap_err().to_string().contains("未受信任"));
        let grant = ProjectTrust::inspect(&paths, &workspace).unwrap().status();
        set_project_trust(&paths, &workspace, &grant.revision, true).unwrap();
        let missing = rename_with(&workspace, &paths, "src/lib.rs", 1, 4, "bar", |_, _| None).await;
        assert!(missing.unwrap_err().to_string().contains("语言服务器"));
        for (line, column, name) in [(1, 3, "bar"), (0, 1, "bar"), (1, 4, "foo"), (1, 4, "fn")] {
            let invalid = rename_with(
                &workspace,
                &paths,
                "src/lib.rs",
                line,
                column,
                name,
                |_, _| None,
            )
            .await;
            assert!(invalid.is_err(), "{line},{column},{name}");
        }
    }
}
