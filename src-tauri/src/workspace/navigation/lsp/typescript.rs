//! tsserver 使用逐行 JSON 请求和 Content-Length 响应，不是 JSON-RPC。
use super::{
    file_uri, read_frame, Command, Connection, Mode, NavigationResult, Operation, Source,
    MAX_MESSAGES,
};
use crate::workspace::{format_display_path, path_program};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

fn external_entry(path: &Path, project: &Path) -> Option<PathBuf> {
    if !path.is_absolute() || path.starts_with(project) {
        return None;
    }
    let target = path.canonicalize().ok()?;
    (target.is_file() && !target.starts_with(project) && target.file_name()? == "tsserver.js")
        .then_some(target)
}

pub(in crate::workspace::navigation) fn server_path(project: &Path) -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("PRAGENT_TSSERVER") {
        return external_entry(Path::new(&path), project);
    }
    // 只从全局安装解析真正的 JS 入口，不启动 .cmd、包管理器或项目内的服务。
    let paths = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&paths).filter(|p| p.is_absolute()) {
        let Ok(dir) = dir.canonicalize() else {
            continue;
        };
        if dir.starts_with(project) {
            continue;
        }
        for entry in [
            dir.join("tsserver"),
            dir.join("node_modules/typescript/lib/tsserver.js"),
            dir.join("../lib/node_modules/typescript/lib/tsserver.js"),
        ] {
            if let Some(path) = external_entry(&entry, project) {
                return Some(path);
            }
        }
    }
    None
}

pub(super) fn command(project: &Path, entry: &Path) -> Result<Command, NavigationResult> {
    let node = path_program("node", project).ok_or(NavigationResult::MissingServer)?;
    let mut command = Command::new(node);
    command
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("TSS_LOG")
        // Node 24 在 Windows 上无法加载带 verbatim 前缀的 JS 主入口。
        .arg(format_display_path(entry))
        .args([
            "--disableAutomaticTypingAcquisition",
            "--useInferredProjectPerProjectRoot",
        ]);
    Ok(command)
}

fn location_key(item: &Value) -> Option<(&str, u32, u32)> {
    let start = &item["start"];
    let index = |key: &str| u32::try_from(start[key].as_u64()?).ok()?.checked_sub(1);
    Some((item["file"].as_str()?, index("line")?, index("offset")?))
}

fn locations(values: &[Value], definitions: &[Value], references: bool) -> Value {
    let declarations: HashSet<_> = definitions.iter().filter_map(location_key).collect();
    let items = values.iter().filter_map(|item| {
        if references && item["isDefinition"] == true {
            return None;
        }
        let Some(key @ (path, line, character)) = location_key(item) else {
            return Some(Value::Null);
        };
        if declarations.contains(&key) {
            return None;
        }
        let Ok(uri) = file_uri(Path::new(path)) else {
            return Some(Value::Null);
        };
        Some(json!({"uri":uri.as_str(),"range":{"start":{"line":line,"character":character}}}))
    });
    // 多带一个位置给统一的结果转换器，保留截断提示。
    Value::Array(items.take(301).collect())
}

impl Connection {
    async fn ts_call(
        &mut self,
        command: &str,
        arguments: Value,
    ) -> Result<Value, NavigationResult> {
        let seq = self.next_id;
        self.next_id += 1;
        let request = json!({"seq":seq,"type":"request","command":command,"arguments":arguments});
        self.input
            .write_all(format!("{request}\n").as_bytes())
            .await
            .map_err(|_| NavigationResult::Unavailable)?;
        loop {
            self.messages += 1;
            if self.messages > MAX_MESSAGES {
                return Err(NavigationResult::Unavailable);
            }
            // Windows 的 tsserver 把 CRLF 计作一个尾字节，消费上一帧遗留的 LF。
            if self
                .output
                .fill_buf()
                .await
                .map_err(|_| NavigationResult::Unavailable)?
                .first()
                == Some(&b'\n')
            {
                self.output.consume(1);
            }
            let mut frame = read_frame(&mut self.output)
                .await
                .map_err(|_| NavigationResult::Unavailable)?;
            if frame["type"] != "response" || frame["request_seq"] != seq {
                continue;
            }
            if frame["success"] != true {
                return Err(NavigationResult::Unavailable);
            }
            return Ok(frame["body"].take());
        }
    }

    pub(super) async fn typescript_request(
        &mut self,
        source: &Source,
        operation: Operation<'_>,
    ) -> Result<Value, NavigationResult> {
        let file = format_display_path(&source.file);
        self.ts_call(
            "open",
            json!({"file":file,"fileContent":source.text,"projectRootPath":format_display_path(&source.root)}),
        ).await?;
        let args =
            json!({"file":file,"line":source.position.line+1,"offset":source.position.character+1});
        let result = match operation {
            Operation::Query(mode) => match mode {
                Mode::Definition | Mode::References | Mode::TypeDefinition => {
                    let method = match mode {
                        Mode::Definition => "definition",
                        Mode::References => "references",
                        _ => "typeDefinition",
                    };
                    let data = self.ts_call(method, args.clone()).await?;
                    let references = mode == Mode::References;
                    let values = if references { &data["refs"] } else { &data };
                    let values = values.as_array().ok_or(NavigationResult::Unavailable)?;
                    // 从调用处发起查询时 tsserver 可能不返回 isDefinition。按定义坐标去重，不能误删赋值引用。
                    if references && values.iter().any(|item| !item["isDefinition"].is_boolean()) {
                        let defs = self.ts_call("definition", args).await?;
                        locations(
                            values,
                            defs.as_array().ok_or(NavigationResult::Unavailable)?,
                            true,
                        )
                    } else {
                        locations(values, &[], references)
                    }
                }
                Mode::Hover => self.ts_call("quickinfo", args).await?,
                Mode::Symbols => self.ts_call("navtree", json!({"file":file})).await?,
                Mode::Diagnostics => {
                    let mut diagnostics = Vec::new();
                    for name in ["syntacticDiagnosticsSync", "semanticDiagnosticsSync"] {
                        let mut result = self
                            .ts_call(name, json!({"file":file,"includeLinePosition":true}))
                            .await?;
                        diagnostics
                            .append(result.as_array_mut().ok_or(NavigationResult::Unavailable)?);
                    }
                    Value::Array(diagnostics)
                }
                Mode::Text => unreachable!(),
            },
            Operation::Rename(_) => {
                self.ts_call(
                    "configure",
                    json!({"preferences":{"providePrefixAndSuffixTextForRename":true}}),
                )
                .await?;
                self.ts_call(
                    "rename",
                    json!({
                        "file":file,
                        "line":source.position.line+1,
                        "offset":source.position.character+1,
                        "findInStrings":false,
                        "findInComments":false
                    }),
                )
                .await?
            }
        };
        self.ts_call("close", json!({"file":file})).await?;
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_must_be_an_absolute_entry_outside_the_project() {
        let dir = crate::workspace::git::TempDir::new().unwrap();
        let project = dir.0.join("project");
        std::fs::create_dir(&project).unwrap();
        let project = project.canonicalize().unwrap();
        let local = project.join("tsserver.js");
        let external = dir.0.join("tsserver.js");
        std::fs::write(&local, "").unwrap();
        std::fs::write(&external, "").unwrap();
        assert_eq!(external_entry(&local, &project), None);
        assert_eq!(external_entry(Path::new("tsserver.js"), &project), None);
        assert_eq!(
            external_entry(&external, &project),
            Some(external.canonicalize().unwrap())
        );
    }

    #[test]
    fn excludes_declarations_but_preserves_writes_at_other_positions() {
        let file = std::env::temp_dir().join("source.ts");
        let declaration = json!({"file":file,"start":{"line":1,"offset":5}});
        let assignment = json!({"file":file,"start":{"line":2,"offset":3},"isWriteAccess":true});
        let unmarked = locations(
            &[declaration.clone(), assignment.clone()],
            &[declaration],
            true,
        );
        let marked = locations(&[json!({"isDefinition":true}), assignment], &[], true);
        assert_eq!(unmarked, marked);
        assert_eq!(marked.as_array().unwrap().len(), 1);
        assert_eq!(marked[0]["range"]["start"], json!({"line":1,"character":2}));
    }
}
