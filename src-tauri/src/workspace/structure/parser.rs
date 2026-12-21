//! 只把已读取的源码通过 stdin 交给工作区外的 ast-grep，不加载项目配置、不允许直接写盘。
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::Deserialize;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use super::{Declaration, Source};
use crate::error::{AppError, AppResult};

const MAX_OUTPUT: u64 = 8 * 1024 * 1024;
const RUST: &[&str] = &[
    "function_item",
    "function_signature_item",
    "struct_item",
    "enum_item",
    "union_item",
    "trait_item",
    "type_item",
    "mod_item",
    "const_item",
    "static_item",
    "macro_definition",
];
const TS: &[&str] = &[
    "function_declaration",
    "function_signature",
    "generator_function_declaration",
    "class_declaration",
    "abstract_class_declaration",
    "interface_declaration",
    "type_alias_declaration",
    "enum_declaration",
    "method_definition",
    "method_signature",
    "abstract_method_signature",
    "variable_declarator",
    "internal_module",
];

pub(super) fn language(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()? {
        "rs" => Some("Rust"),
        "ts" | "mts" | "cts" => Some("TypeScript"),
        "tsx" => Some("Tsx"),
        _ => None,
    }
}

fn kinds(lang: &str) -> &'static [&'static str] {
    if lang == "Rust" {
        RUST
    } else {
        TS
    }
}

fn rules(lang: &str) -> String {
    kinds(lang)
        .iter()
        .map(|kind| {
            let mut rule = json!({"kind":kind,"has":{"field":"name","pattern":"$NAME"}});
            if *kind == "variable_declarator" {
                rule["not"] = json!({"inside":{"kind":"statement_block","stopBy":"end"}});
            }
            json!({"id":kind,"language":lang,"rule":rule}).to_string()
        })
        .collect::<Vec<_>>()
        .join("\n---\n")
}

pub(super) fn program(root: &Path) -> AppResult<PathBuf> {
    let entry = match std::env::var_os("PRAGENT_AST_GREP") {
        Some(path) => Some(PathBuf::from(path)),
        None => super::super::path_program("ast-grep", root),
    };
    entry.filter(|p| p.is_absolute() && !p.starts_with(root))
        .and_then(|p| p.canonicalize().ok())
        .filter(|p| p.is_file() && !p.starts_with(root))
        .filter(|p| !cfg!(windows) || p.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")))
        .ok_or_else(|| AppError::Tool("未找到工作区外的 ast-grep。请检查 PATH 或将 PRAGENT_AST_GREP 设为已安装程序的绝对路径。".into()))
}

#[derive(Deserialize)]
struct Offsets {
    start: usize,
    end: usize,
}
#[derive(Deserialize)]
struct Range {
    #[serde(rename = "byteOffset")]
    bytes: Offsets,
}
#[derive(Deserialize)]
struct Capture {
    range: Range,
    text: String,
}
#[derive(Deserialize)]
struct Names {
    #[serde(rename = "NAME")]
    name: Capture,
}
#[derive(Deserialize)]
struct Variables {
    single: Names,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Match {
    range: Range,
    text: String,
    rule_id: Option<String>,
    meta_variables: Option<serde_json::Value>,
    replacement: Option<String>,
    replacement_offsets: Option<Offsets>,
}

fn invalid() -> AppError {
    AppError::Tool("ast-grep 返回的节点范围与当前源码不符或协议不兼容。".into())
}

impl Offsets {
    fn check(&self, source: &str, text: &str) -> AppResult<()> {
        if self.start >= self.end || source.get(self.start..self.end) != Some(text) {
            return Err(invalid());
        }
        Ok(())
    }
}

async fn run(
    program: &Path,
    source: &Source,
    pattern: Option<&str>,
    replacement: Option<&str>,
) -> AppResult<Vec<Match>> {
    let mut cmd = Command::new(program);
    if let Some(pattern) = pattern {
        cmd.args(["run", "--lang", source.lang])
            .arg(format!("--pattern={pattern}"));
        if let Some(replacement) = replacement {
            cmd.arg(format!("--rewrite={replacement}"));
        }
    } else {
        cmd.args(["scan", "--inline-rules"]).arg(rules(source.lang));
    }
    let null = if cfg!(windows) { "NUL" } else { "/dev/null" };
    cmd.args(["--config", null, "--stdin", "--json=stream"])
        .current_dir(program.parent().unwrap())
        .env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000);
        if let Some(root) = std::env::var_os("SystemRoot") {
            cmd.env("SystemRoot", root);
        }
    }
    let output = tokio::time::timeout(Duration::from_secs(4), async {
        let mut child = cmd
            .spawn()
            .map_err(|_| AppError::Tool("无法启动本机 ast-grep。".into()))?;
        let mut stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let send = async move {
            stdin.write_all(source.text.as_bytes()).await?;
            drop(stdin);
            Ok::<_, AppError>(())
        };
        let receive = async move {
            let mut bytes = Vec::new();
            stdout.take(MAX_OUTPUT + 1).read_to_end(&mut bytes).await?;
            if bytes.len() > MAX_OUTPUT as usize {
                return Err(AppError::Tool(
                    "ast-grep 输出超出上限，请缩小查询范围。".into(),
                ));
            }
            Ok(bytes)
        };
        let ((), bytes, status) =
            tokio::try_join!(send, receive, async { Ok(child.wait().await?) })?;
        if status.success() || (pattern.is_some() && status.code() == Some(1) && bytes.is_empty()) {
            Ok(bytes)
        } else {
            Err(AppError::Tool(
                if pattern.is_some() {
                    "ast-grep 无法解析 pattern，请使用单个有效的结构模式。"
                } else {
                    "ast-grep 无法解析声明规则，请检查本机版本。"
                }
                .into(),
            ))
        }
    })
    .await
    .map_err(|_| AppError::Tool("ast-grep 解析超时。".into()))??;
    let mut matches = Vec::new();
    for row in output.split(|b| *b == b'\n').filter(|row| !row.is_empty()) {
        let hit: Match = serde_json::from_slice(row).map_err(|_| invalid())?;
        hit.range.bytes.check(&source.text, &hit.text)?;
        matches.push(hit);
    }
    // scan 按规则而非源码顺序输出。先排序再限量，保证大纲和重名选择稳定。
    matches.sort_unstable_by_key(|m| (m.range.bytes.start, m.range.bytes.end));
    Ok(matches)
}

pub(super) async fn declarations(program: &Path, source: &Source) -> AppResult<Vec<Declaration>> {
    let mut result = Vec::new();
    for hit in run(program, source, None, None).await? {
        let kind = hit
            .rule_id
            .filter(|id| kinds(source.lang).contains(&id.as_str()))
            .ok_or_else(invalid)?;
        let vars: Variables = serde_json::from_value(hit.meta_variables.ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
        let name = vars.single.name;
        let id = name.range.bytes;
        let node = hit.range.bytes;
        id.check(&source.text, &name.text)?;
        if id.start < node.start || id.end > node.end {
            return Err(invalid());
        }
        // 排除解构、计算属性等表达式，不能将源码片段当成名称持久化。
        if !Declaration::valid_name(&name.text) {
            continue;
        }
        let (line, column) = source.position(id.start);
        result.push(Declaration {
            kind,
            name: name.text,
            line,
            column,
            start_line: source.line(node.start),
            end_line: source.line(node.end - 1),
            start_byte: node.start,
            end_byte: node.end,
        });
    }
    Ok(result)
}

pub(super) async fn search(
    program: &Path,
    source: &Source,
    pattern: &str,
) -> AppResult<Vec<std::ops::Range<usize>>> {
    Ok(run(program, source, Some(pattern), None)
        .await?
        .into_iter()
        .map(|m| m.range.bytes.start..m.range.bytes.end)
        .collect())
}

// ast-grep 对未绑定的变量会静默生成空字符串。空的 $$$ARGS 仍是有效绑定。
fn check_captures(template: &str, variables: Option<&serde_json::Value>) -> AppResult<()> {
    static VAR: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(\${1,3})([A-Z_][A-Z0-9_]*)").unwrap());
    for capture in VAR.captures_iter(template) {
        let multi = capture[1].len() == 3;
        let value = variables
            .and_then(|vars| vars[if multi { "multi" } else { "single" }].get(&capture[2]));
        if !value.is_some_and(|v| if multi { v.is_array() } else { v.is_object() }) {
            return Err(AppError::InvalidArg(format!(
                "替换变量 {} 没有对应的 AST 捕获。",
                &capture[0]
            )));
        }
    }
    Ok(())
}

pub(super) async fn rewrite(
    program: &Path,
    source: &Source,
    pattern: &str,
    replacement: &str,
) -> AppResult<(String, usize)> {
    let hits = run(program, source, Some(pattern), Some(replacement)).await?;
    if hits.is_empty() {
        return Err(AppError::Tool(
            "没有匹配 pattern 的 AST 节点，不能跳过指定文件。".into(),
        ));
    }
    if hits.len() > 256 {
        return Err(AppError::Tool("AST 匹配超过 256 处，请缩小范围。".into()));
    }
    let mut after = String::with_capacity(source.text.len());
    let mut cursor = 0;
    let mut replacements = 0;
    let crlf = source
        .text
        .split_once('\n')
        .is_some_and(|(line, _)| line.ends_with('\r'));
    for hit in hits {
        let node = hit.range.bytes;
        let span = hit.replacement_offsets.ok_or_else(invalid)?;
        if node.start != span.start || node.end != span.end {
            return Err(invalid());
        }
        if node.start < cursor {
            return Err(AppError::Tool("AST 匹配范围重叠，请缩小 pattern。".into()));
        }
        check_captures(replacement, hit.meta_variables.as_ref())?;
        let mut text = hit.replacement.ok_or_else(invalid)?;
        if crlf && text.contains('\n') {
            text = text.replace("\r\n", "\n").replace('\n', "\r\n");
        }
        after.push_str(&source.text[cursor..node.start]);
        after.push_str(&text);
        replacements += usize::from(text != hit.text);
        cursor = node.end;
    }
    after.push_str(&source.text[cursor..]);
    Ok((after, replacements))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn captures_distinguish_arity_and_empty_lists() {
        let vars = json!({"single":{"X":{}},"multi":{"ARGS":[]}});
        assert!(check_captures("newCall($X, $$$ARGS)", Some(&vars)).is_ok());
        for template in ["$MISSING", "$$$X", "$ARGS", "$X + $Y"] {
            assert!(check_captures(template, Some(&vars)).is_err());
        }
    }

    #[test]
    fn byte_ranges_must_agree_with_original_source() {
        let text = "图标😀\r\n";
        assert!(Offsets { start: 6, end: 10 }.check(text, "😀").is_ok());
        assert!(Offsets { start: 7, end: 10 }.check(text, "😀").is_err());
        assert!(Offsets { start: 6, end: 10 }.check(text, "内容").is_err());
    }
}
