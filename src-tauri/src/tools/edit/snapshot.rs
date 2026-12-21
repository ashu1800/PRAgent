//! 快照只存在于一次运行中。短标签用于模型引用，文件身份和内容始终用规范路径与完整摘要校验。
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::llm::{AgentMessage, ToolDefinition, ToolResultContentPart};

use super::MAX_EDIT_FILE_BYTES;

// 每页至多一个工具输出（50 KiB、2000 行），不缓存整份文件。
const MAX_PAGES: usize = 64;

struct Page {
    path: PathBuf,
    digest: [u8; 32],
    revision: String,
    call: String,
    tool: &'static str,
    rows: Vec<(usize, String)>,
    visible: Vec<usize>,
}

#[derive(Clone, Default)]
pub struct Store {
    pages: Arc<Mutex<VecDeque<Page>>>,
    call: String,
}

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EditSnapshots")
            .field("call", &self.call)
            .finish_non_exhaustive()
    }
}

impl Store {
    pub(crate) fn for_call(&self, call: &str) -> Self {
        Self {
            pages: self.pages.clone(),
            call: call.to_owned(),
        }
    }

    pub(crate) fn register(
        &self,
        tool: &'static str,
        path: &Path,
        bytes: &[u8],
        rows: Vec<(usize, String)>,
    ) -> Option<String> {
        if bytes.len() > MAX_EDIT_FILE_BYTES as usize
            || bytes.contains(&0)
            || std::str::from_utf8(bytes).is_err()
        {
            return None;
        }
        let path = std::fs::canonicalize(path).ok()?;
        let digest: [u8; 32] = Sha256::digest(bytes).into();
        let mut pages = self.pages.lock().unwrap();
        pages.retain(|p| p.path != path || p.digest == digest);
        let revision = pages
            .iter()
            .find(|p| p.path == path)
            .map(|p| p.revision.clone())
            .unwrap_or_else(|| format!("r{}", &uuid::Uuid::new_v4().simple().to_string()[..12]));
        if pages.len() == MAX_PAGES {
            pages.pop_front();
        }
        pages.push_back(Page {
            path,
            digest,
            revision: revision.clone(),
            call: self.call.clone(),
            tool,
            rows,
            visible: Vec::new(),
        });
        Some(revision)
    }

    // 只认本次请求中相同调用的原始展示行。Smart Context 预览额外带一层输出行号，
    // 截断、折叠或被压缩移除的行均不能由旧消息或同批刚执行的 read 授权。
    pub(crate) fn observe(&self, messages: &[AgentMessage]) {
        let mut pages = self.pages.lock().unwrap();
        for page in pages.iter_mut() {
            page.visible.clear();
        }
        for message in messages {
            let AgentMessage::ToolResult {
                tool_call_id,
                tool_name,
                content,
                is_error: false,
                details,
                ..
            } = message
            else {
                continue;
            };
            let mut current = pages
                .iter_mut()
                .filter(|p| p.call == *tool_call_id && p.tool == tool_name)
                .peekable();
            if current.peek().is_none() {
                continue;
            }
            let [ToolResultContentPart::Text { text }] = content.as_slice() else {
                continue;
            };
            let preview = details
                .as_ref()
                .and_then(|d| d["smartContext"]["preview"].as_str())
                == Some(text);
            let rows: HashSet<_> = text
                .lines()
                .filter_map(|s| {
                    if !preview {
                        return Some(s);
                    }
                    let (number, row) = s.split_once("| ")?;
                    number.parse::<usize>().ok().map(|_| row)
                })
                .collect();
            for page in current {
                if rows.contains(format!("[revision={}]", page.revision).as_str()) {
                    page.visible.extend(
                        page.rows
                            .iter()
                            .filter(|(_, row)| rows.contains(row.as_str()))
                            .map(|(n, _)| *n),
                    );
                }
            }
        }
    }

    pub(crate) fn invalidate(&self, path: &Path) {
        if let Ok(path) = std::fs::canonicalize(path) {
            self.pages.lock().unwrap().retain(|p| p.path != path);
        }
    }

    fn visible_lines(
        &self,
        path: &Path,
        revision: &str,
        bytes: &[u8],
    ) -> Result<HashSet<usize>, String> {
        let stale = "Stale or unknown revision. Read this file again and use its new revision.";
        let path = std::fs::canonicalize(path).map_err(|_| stale)?;
        let digest: [u8; 32] = Sha256::digest(bytes).into();
        let pages = self.pages.lock().unwrap();
        let mut matching = pages
            .iter()
            .filter(|p| p.path == path && p.revision == revision && p.digest == digest)
            .peekable();
        matching.peek().ok_or(stale)?;
        Ok(matching.flat_map(|p| p.visible.iter().copied()).collect())
    }
}

pub(crate) fn configure(tools: &mut [ToolDefinition]) {
    for t in tools {
        match t.name.as_str() {
            "read" => t.description = "Read numbered file lines (1-based, up to 2000 lines or 50 KiB; paginate with offset and limit) or images. For edit use the [revision=...] value and only fully shown lines, not folded lines or excerpt numbers.".into(),
            "grep" => t.description.push_str(" In content mode a [revision=...] header applies to the following file. Read the file if its revision or full lines are missing."),
            "edit" => {
                t.description = "Atomically edit UTF-8 text up to 10 MiB using a revision from read or grep. Use original 1-based inclusive file lines, all fully visible. No overlapping anchors. For before/after set start=end. For delete pass empty content. Otherwise pass whole lines without prefixes or final newline. Read again after changes or stale errors.".into();
                t.parameters = json!({
                    "type":"object", "additionalProperties":false,
                    "properties": {
                        "path":{"type":"string"}, "revision":{"type":"string"},
                        "edits":{"type":"array", "minItems":1, "items":{
                            "type":"object", "additionalProperties":false,
                            "properties":{
                                "op":{"type":"string","enum":["replace","before","after","delete"]},
                                "start":{"type":"integer","minimum":1},"end":{"type":"integer","minimum":1},
                                "content":{"type":"string"}
                            }, "required":["op","start","end","content"]
                        }}
                    }, "required":["path","revision","edits"]
                });
            }
            _ => {}
        }
    }
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Op {
    Replace,
    Before,
    After,
    Delete,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LineEdit<'a> {
    op: Op,
    start: usize,
    end: usize,
    content: &'a str,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Batch<'a> {
    path: &'a str,
    revision: &'a str,
    #[serde(borrow)]
    edits: Vec<LineEdit<'a>>,
}

pub(super) fn parse(args: &Value) -> Result<Batch<'_>, String> {
    let mut batch = Batch::deserialize(args).map_err(|e| format!("Invalid snapshot edit: {e}. Use path, revision and edits with op, start, end, content."))?;
    if batch.path.trim().is_empty() || batch.revision.is_empty() || batch.edits.is_empty() {
        return Err("Invalid snapshot edit: path, revision and edits must be nonempty.".into());
    }
    for (i, edit) in batch.edits.iter().enumerate() {
        if edit.start == 0
            || edit.start > edit.end
            || (matches!(edit.op, Op::Before | Op::After) && edit.start != edit.end)
        {
            return Err(format!("Invalid range for edit #{}. Use 1-based inclusive lines; before/after require start=end.", i+1));
        }
        if edit.content.contains('\0') || (edit.op == Op::Delete && !edit.content.is_empty()) {
            return Err(format!(
                "Invalid content for edit #{}. No NUL bytes; delete requires empty content.",
                i + 1
            ));
        }
    }
    batch.edits.sort_by_key(|e| e.start);
    for pair in batch.edits.windows(2) {
        let (a, b) = (&pair[0], &pair[1]);
        if a.end >= b.start || (a.op == Op::After && b.op == Op::Before && a.end == b.start - 1) {
            return Err(format!(
                "Overlapping edits at lines {}-{} and {}-{}. Combine them into one edit.",
                a.start, a.end, b.start, b.end
            ));
        }
    }
    Ok(batch)
}

impl Batch<'_> {
    pub(super) fn apply(
        &self,
        store: &Store,
        path: &Path,
        raw: &str,
    ) -> Result<(String, usize), String> {
        let visible = store.visible_lines(path, self.revision, raw.as_bytes())?;
        let text = raw.strip_prefix('\u{feff}').unwrap_or(raw);
        let max_bytes = MAX_EDIT_FILE_BYTES as usize - (raw.len() - text.len());
        let total = text.lines().count();
        let mut output = String::with_capacity(text.len());
        let mut lines = text.split_inclusive('\n');
        let (mut row, mut cursor) = (1, 0);
        for edit in &self.edits {
            if edit.end > total {
                return Err(format!(
                    "Range {}-{} exceeds {total} lines. Read the current file.",
                    edit.start, edit.end
                ));
            }
            if let Some(n) = (edit.start..=edit.end).find(|n| !visible.contains(n)) {
                return Err(format!("Line {n} is not visible in full. Read this range with offset={n} and a small limit before retrying."));
            }
            let start = cursor
                + lines
                    .by_ref()
                    .take(edit.start - row)
                    .map(str::len)
                    .sum::<usize>();
            let end = start
                + lines
                    .by_ref()
                    .take(edit.end - edit.start + 1)
                    .map(str::len)
                    .sum::<usize>();
            output.push_str(&text[cursor..start]);
            if edit.op != Op::Delete {
                let old = &text[start..end];
                let terminated = old.ends_with('\n');
                let crlf = if terminated {
                    old.ends_with("\r\n")
                } else {
                    text[..start].ends_with("\r\n") || old.contains("\r\n")
                };
                let eol = if crlf { "\r\n" } else { "\n" };
                if edit.op == Op::After {
                    output.push_str(old);
                    if !terminated {
                        output.push_str(eol);
                    }
                }
                let content = super::normalize_lf(edit.content);
                let content = content.strip_suffix('\n').unwrap_or(&content);
                if crlf {
                    output.push_str(&content.replace('\n', eol));
                } else {
                    output.push_str(content);
                }
                if terminated || edit.op == Op::Before {
                    output.push_str(eol);
                }
                if edit.op == Op::Before {
                    output.push_str(old);
                }
            }
            if output.len() > max_bytes {
                return Err("Edit result exceeds the 10 MiB file size limit.".into());
            }
            row = edit.end + 1;
            cursor = end;
        }
        if output.len() + text.len() - cursor > max_bytes {
            return Err("Edit result exceeds the 10 MiB file size limit.".into());
        }
        output.push_str(&text[cursor..]);
        Ok((output, self.edits.len()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshots_are_scoped_to_a_file_and_run_and_evict_old_pages() {
        let dir = std::env::temp_dir().join(format!("pragent-pages-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let (a, b) = (dir.join("a"), dir.join("b"));
        std::fs::write(&a, "same").unwrap();
        std::fs::write(&b, "same").unwrap();
        let store = Store::default().for_call("a");
        let register = |path: &Path| {
            store
                .register("read", path, b"same", vec![(1, "1| same".into())])
                .unwrap()
        };
        let rev = register(&a);
        assert!(store.visible_lines(&b, &rev, b"same").is_err());
        assert!(Store::default().visible_lines(&a, &rev, b"same").is_err());
        for _ in 0..MAX_PAGES {
            register(&b);
        }
        assert!(store.visible_lines(&a, &rev, b"same").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
