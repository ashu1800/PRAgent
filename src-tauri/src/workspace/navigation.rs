mod lsp;
mod renaming;
mod semantic;
use lsp::typescript;
pub(crate) use renaming::{rename, RenameFile};

use std::collections::HashSet;
use std::io::{BufRead, BufReader, Read};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;
use url::Url;

use crate::config::{paths::PiPaths, project_trust::ProjectTrust};

const MAX_SOURCE_BYTES: usize = super::MAX_TEXT_PREVIEW_BYTES;
const MAX_RESULTS: usize = 60;
const SEARCH_MAX_FILES: usize = 4_000;
const SEARCH_MAX_BYTES: u64 = 32 * 1024 * 1024;
const SEARCH_TIMEOUT: Duration = Duration::from_secs(2);
static SEMANTIC_SLOT: Semaphore = Semaphore::const_new(1);
static SEARCH_SLOT: Semaphore = Semaphore::const_new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Language {
    Rust,
    TypeScript,
    Go,
    Python,
}

impl Language {
    fn of(path: &Path) -> Option<Self> {
        let extension = path.extension()?.to_str()?;
        if extension.eq_ignore_ascii_case("rs") {
            Some(Self::Rust)
        } else if ["ts", "tsx", "mts", "cts"]
            .iter()
            .any(|ext| extension.eq_ignore_ascii_case(ext))
        {
            Some(Self::TypeScript)
        } else if extension.eq_ignore_ascii_case("go") {
            Some(Self::Go)
        } else if extension.eq_ignore_ascii_case("py") || extension.eq_ignore_ascii_case("pyi") {
            Some(Self::Python)
        } else {
            None
        }
    }

    fn resolve(self, project: &Path) -> Option<PathBuf> {
        if self == Self::TypeScript {
            typescript::server_path(project)
        } else {
            super::path_program(self.program(), project)
        }
    }

    fn program(self) -> &'static str {
        match self {
            Self::Rust => "rust-analyzer",
            Self::TypeScript => "tsserver.js",
            Self::Go => "gopls",
            Self::Python => "pyright-langserver",
        }
    }

    fn id(self) -> &'static str {
        match self {
            Self::Rust => "rust",
            Self::TypeScript => "typescript",
            Self::Go => "go",
            Self::Python => "python",
        }
    }
}

pub(crate) fn language_server_available(project: &Path, language: &str) -> bool {
    let language = match language {
        "rust" => Language::Rust,
        "typescript" => Language::TypeScript,
        "go" => Language::Go,
        "python" => Language::Python,
        _ => return false,
    };
    language.resolve(project).is_some()
}

pub(super) fn supports_source(path: &Path) -> bool {
    Language::of(path).is_some()
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Mode {
    Definition,
    References,
    TypeDefinition,
    Hover,
    Symbols,
    Diagnostics,
    Text,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavigationRequest {
    path: String,
    revision: String,
    line: u32,
    column: u32,
    mode: Mode,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum NavigationResult {
    Found {
        mode: &'static str,
        locations: Vec<NavigationLocation>,
        omitted: bool,
        limited: bool,
    },
    Hover {
        text: String,
        limited: bool,
    },
    Symbols {
        items: Vec<DocumentSymbol>,
        limited: bool,
    },
    Diagnostics {
        items: Vec<Diagnostic>,
        limited: bool,
    },
    Untrusted,
    Unsupported,
    MissingServer,
    Stale,
    InvalidPosition,
    Busy,
    TimedOut,
    Unavailable,
}

#[derive(Debug, Serialize)]
pub struct DocumentSymbol {
    name: String,
    line: u32,
    column: u32,
}

#[derive(Debug, Serialize)]
pub struct Diagnostic {
    pub(crate) line: u32,
    pub(crate) column: u32,
    pub(crate) severity: &'static str,
    pub(crate) message: String,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq, Serialize)]
pub struct NavigationLocation {
    pub(super) path: String,
    pub(super) line: u32,
    pub(super) column: u32,
}

#[derive(Debug, Clone, Copy, Deserialize)]
struct Position {
    line: u32,
    character: u32,
}

#[derive(Debug, Deserialize)]
struct Range {
    start: Position,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum Location {
    Link {
        #[serde(rename = "targetUri")]
        uri: String,
        #[serde(rename = "targetSelectionRange")]
        range: Range,
    },
    Direct {
        uri: String,
        range: Range,
    },
}

struct Source {
    root: PathBuf,
    file: PathBuf,
    text: String,
    position: Position,
    symbol: String,
    language: Language,
}

pub(super) fn revision(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn identifier_part(character: char) -> bool {
    character == '_' || unicode_ident::is_xid_continue(character)
}

pub(super) fn symbol_at_position(text: &str, line: u32, column: u32) -> Option<&str> {
    symbol_at(
        text,
        Position {
            line: line.checked_sub(1)?,
            character: column.checked_sub(1)?,
        },
    )
}

fn symbol_at(text: &str, position: Position) -> Option<&str> {
    let line = text
        .split('\n')
        .nth(position.line as usize)?
        .trim_end_matches('\r');
    let mut offset = 0;
    let index = line
        .char_indices()
        .find_map(|(index, character)| {
            let current = offset;
            offset += character.len_utf16() as u32;
            (current == position.character).then_some(index)
        })
        .or_else(|| (offset == position.character).then_some(line.len()))?;
    if !line[index..].chars().next().is_some_and(identifier_part) {
        return None;
    }
    let start = line[..index]
        .char_indices()
        .rev()
        .find(|(_, character)| !identifier_part(*character))
        .map_or(0, |(index, character)| index + character.len_utf8());
    let end = line[index..]
        .find(|character| !identifier_part(character))
        .map_or(line.len(), |end| index + end);
    let symbol = &line[start..end];
    (symbol.len() <= 160
        && symbol
            .chars()
            .next()
            .is_some_and(|first| first == '_' || unicode_ident::is_xid_start(first)))
    .then_some(symbol)
}

fn read_source(file: &Path) -> Option<String> {
    if !file.is_file() {
        return None;
    }
    let mut text = String::new();
    std::fs::File::open(file)
        .ok()?
        .take((MAX_SOURCE_BYTES + 1) as u64)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() <= MAX_SOURCE_BYTES && !text.contains('\0')).then_some(text)
}

fn source_at(
    cwd: &Path,
    request: &NavigationRequest,
    skip_revision: bool,
) -> Result<Source, NavigationResult> {
    let path = Path::new(&request.path);
    if !cwd.is_absolute()
        || path.as_os_str().is_empty()
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(NavigationResult::Unavailable);
    }
    let root = cwd
        .canonicalize()
        .map_err(|_| NavigationResult::Unavailable)?;
    let file = root
        .join(path)
        .canonicalize()
        .ok()
        .filter(|file| file.starts_with(&root))
        .ok_or(NavigationResult::Unavailable)?;
    let language = Language::of(&file).ok_or(NavigationResult::Unsupported)?;
    if !matches!(language, Language::Rust | Language::TypeScript)
        && !matches!(
            request.mode,
            Mode::Definition | Mode::References | Mode::Text
        )
    {
        return Err(NavigationResult::Unsupported);
    }
    let text = read_source(&file).ok_or(NavigationResult::Stale)?;
    if !skip_revision && request.revision != revision(&text) {
        return Err(NavigationResult::Stale);
    }
    let position = Position {
        line: request
            .line
            .checked_sub(1)
            .ok_or(NavigationResult::InvalidPosition)?,
        character: request
            .column
            .checked_sub(1)
            .ok_or(NavigationResult::InvalidPosition)?,
    };
    let symbol = if matches!(request.mode, Mode::Symbols | Mode::Diagnostics) {
        if position.line != 0 || position.character != 0 {
            return Err(NavigationResult::InvalidPosition);
        }
        String::new()
    } else {
        symbol_at(&text, position)
            .ok_or(NavigationResult::InvalidPosition)?
            .to_owned()
    };
    Ok(Source {
        root,
        file,
        text,
        position,
        symbol,
        language,
    })
}

fn location(
    root: &Path,
    language: Language,
    file: &Path,
    position: Position,
) -> Option<NavigationLocation> {
    let target = file.canonicalize().ok()?;
    let relative = target.strip_prefix(root).ok()?;
    if relative.as_os_str().is_empty()
        || Language::of(&target) != Some(language)
        || !target
            .metadata()
            .is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_SOURCE_BYTES as u64)
    {
        return None;
    }
    Some(NavigationLocation {
        path: relative
            .iter()
            .map(|part| part.to_str())
            .collect::<Option<Vec<_>>>()?
            .join("/"),
        line: position.line.checked_add(1)?,
        column: position.character.checked_add(1)?,
    })
}

fn semantic_result(
    mode: Mode,
    root: &Path,
    language: Language,
    result: serde_json::Value,
) -> NavigationResult {
    match mode {
        Mode::Hover => return semantic::hover(&result, language),
        Mode::Symbols => return semantic::symbols(&result, language),
        Mode::Diagnostics => return semantic::diagnostics(&result, language),
        _ => {}
    }
    let values = match result {
        serde_json::Value::Null => Vec::new(),
        serde_json::Value::Array(values) => values,
        value if value.is_object() => vec![value],
        _ => return NavigationResult::Unavailable,
    };
    let mut limited = values.len() > 300;
    let mut omitted = false;
    let mut locations = Vec::new();
    let mut seen = HashSet::new();
    for value in values.into_iter().take(300) {
        let target = serde_json::from_value::<Location>(value)
            .ok()
            .and_then(|value| {
                let (uri, range) = match value {
                    Location::Link { uri, range } | Location::Direct { uri, range } => (uri, range),
                };
                let url = Url::parse(&uri).ok()?;
                if url.scheme() != "file"
                    || url.host_str().is_some()
                    || url.query().is_some()
                    || url.fragment().is_some()
                {
                    return None;
                }
                location(root, language, &url.to_file_path().ok()?, range.start)
            });
        if let Some(target) = target {
            if seen.insert(target.clone()) {
                if locations.len() == MAX_RESULTS {
                    limited = true;
                    break;
                }
                locations.push(target);
            }
        } else {
            omitted = true;
        }
    }
    NavigationResult::Found {
        mode: match mode {
            Mode::Definition => "definition",
            Mode::TypeDefinition => "typeDefinition",
            _ => "references",
        },
        locations,
        omitted,
        limited,
    }
}

fn search(source: Source) -> NavigationResult {
    let now = Instant::now();
    let mut locations = Vec::new();
    let mut bytes_read = 0;
    let mut limited = false;
    let walker = ignore::WalkBuilder::new(&source.root)
        .require_git(false)
        .filter_entry(|entry| {
            !matches!(
                entry.file_name().to_str(),
                Some(".git" | "target" | "node_modules")
            )
        })
        .build();
    'walk: for (index, entry) in walker.enumerate() {
        if index == SEARCH_MAX_FILES
            || now.elapsed() > SEARCH_TIMEOUT
            || bytes_read >= SEARCH_MAX_BYTES
        {
            limited = true;
            break;
        }
        let Ok(entry) = entry else { continue };
        if !entry.file_type().is_some_and(|kind| kind.is_file())
            || Language::of(entry.path()) != Some(source.language)
        {
            continue;
        }
        let Ok(file) = entry.path().canonicalize() else {
            continue;
        };
        if !file.starts_with(&source.root) {
            continue;
        }
        let size = file
            .metadata()
            .ok()
            .map_or(u64::MAX, |metadata| metadata.len());
        if size > MAX_SOURCE_BYTES as u64 {
            limited = true;
            continue;
        }
        let Ok(handle) = std::fs::File::open(&file) else {
            continue;
        };
        let allowance = (MAX_SOURCE_BYTES as u64).min(SEARCH_MAX_BYTES - bytes_read);
        let mut reader = BufReader::new(handle.take(allowance));
        let mut line = String::new();
        for line_index in 0.. {
            line.clear();
            let Ok(count) = reader.read_line(&mut line) else {
                limited = true;
                break;
            };
            if count == 0 {
                break;
            }
            bytes_read += count as u64;
            if now.elapsed() > SEARCH_TIMEOUT {
                limited = true;
                break 'walk;
            }
            for (offset, _) in line.match_indices(&source.symbol) {
                let after = offset + source.symbol.len();
                if line[..offset]
                    .chars()
                    .next_back()
                    .is_some_and(identifier_part)
                    || line[after..].chars().next().is_some_and(identifier_part)
                {
                    continue;
                }
                if locations.len() == MAX_RESULTS {
                    limited = true;
                    break 'walk;
                }
                if let Some(target) = location(
                    &source.root,
                    source.language,
                    &file,
                    Position {
                        line: line_index,
                        character: line[..offset].encode_utf16().count() as u32,
                    },
                ) {
                    locations.push(target);
                }
            }
        }
        limited |= size > allowance;
    }
    NavigationResult::Found {
        mode: "text",
        locations,
        omitted: false,
        limited,
    }
}

pub async fn navigate(cwd: PathBuf, request: NavigationRequest) -> NavigationResult {
    navigate_with(
        cwd,
        request,
        PiPaths::resolve(),
        |project, language| language.resolve(project),
        false,
    )
    .await
}

/// Agent 用磁盘内容定位，查询结束仍需复核版本与信任。禁止自动退化为同名搜索。
pub(crate) async fn navigate_agent(
    cwd: PathBuf,
    path: String,
    line: u32,
    column: u32,
    mode: Mode,
    paths: PiPaths,
) -> NavigationResult {
    navigate_agent_with(cwd, path, line, column, mode, paths, |project, language| {
        language.resolve(project)
    })
    .await
}

async fn navigate_agent_with(
    cwd: PathBuf,
    path: String,
    line: u32,
    column: u32,
    mode: Mode,
    paths: PiPaths,
    find_server: impl FnOnce(&Path, Language) -> Option<PathBuf>,
) -> NavigationResult {
    let request = NavigationRequest {
        path,
        revision: String::new(),
        line,
        column,
        mode,
    };
    navigate_with(cwd, request, paths, find_server, true).await
}

pub(crate) async fn shutdown() {
    lsp::shutdown().await;
}

async fn navigate_with(
    cwd: PathBuf,
    request: NavigationRequest,
    paths: PiPaths,
    find_server: impl FnOnce(&Path, Language) -> Option<PathBuf>,
    skip_revision: bool,
) -> NavigationResult {
    let slot = if request.mode == Mode::Text {
        &SEARCH_SLOT
    } else {
        &SEMANTIC_SLOT
    };
    let Ok(permit) = slot.try_acquire() else {
        return NavigationResult::Busy;
    };
    let mode = request.mode;
    let cwd_to_read = cwd.clone();
    let source =
        match tokio::task::spawn_blocking(move || source_at(&cwd_to_read, &request, skip_revision))
            .await
        {
            Ok(Ok(source)) => source,
            Ok(Err(result)) => return result,
            Err(_) => return NavigationResult::Unavailable,
        };
    if mode == Mode::Text {
        return tokio::task::spawn_blocking(move || {
            let _permit = permit;
            search(source)
        })
        .await
        .unwrap_or(NavigationResult::Unavailable);
    }
    let Ok(trust) = ProjectTrust::inspect(&paths, &source.root) else {
        return NavigationResult::Untrusted;
    };
    let Some(project) = trust.trusted_root() else {
        return NavigationResult::Untrusted;
    };
    let nested_project = source
        .file
        .ancestors()
        .skip(1)
        .take_while(|dir| *dir != project)
        .any(|dir| dir.join(".git").exists());
    if !source.root.starts_with(project) || nested_project {
        return NavigationResult::Untrusted;
    }
    let server = find_server(project, source.language);
    let Some(server) = server else {
        return NavigationResult::MissingServer;
    };
    if !trust.still_trusted(&paths, &cwd) {
        return NavigationResult::Untrusted;
    }
    let result = match lsp::query(&server, &paths, &cwd, &trust, &source, mode).await {
        Ok(locations) => locations,
        Err(result) => return result,
    };
    if !trust.still_trusted(&paths, &cwd) {
        return NavigationResult::Untrusted;
    }
    if read_source(&source.file).as_ref() != Some(&source.text) {
        return NavigationResult::Stale;
    }
    semantic_result(mode, &source.root, source.language, result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::project_trust::set_project_trust;
    use serde_json::json;

    fn fixture() -> (super::super::git::TempDir, PathBuf, PiPaths) {
        let temp = super::super::git::TempDir::new().unwrap();
        let workspace = temp.0.join("project #导航");
        std::fs::create_dir_all(workspace.join("src")).unwrap();
        let paths = PiPaths::resolve_with_dir(Some(&temp.0.join("agent")));
        (temp, workspace, paths)
    }

    #[test]
    fn chooses_symbols_by_utf16_position_and_rejects_surrogate_halves() {
        let text = "// first\r\n    let _ = \"😀\"; pomoc_函数();\r\n";
        let line = text.lines().nth(1).unwrap();
        let at = |word| line[..line.find(word).unwrap()].encode_utf16().count() as u32;
        assert_eq!(
            symbol_at(
                text,
                Position {
                    line: 1,
                    character: at("pomoc") + 1
                }
            ),
            Some("pomoc_函数")
        );
        assert_eq!(
            symbol_at(
                text,
                Position {
                    line: 1,
                    character: at("😀") + 1
                }
            ),
            None
        );
        assert_eq!(
            symbol_at(
                text,
                Position {
                    line: 1,
                    character: at("(")
                }
            ),
            None
        );
    }

    #[test]
    fn language_extensions_are_ascii_case_insensitive() {
        for (name, language) in [
            ("MAIN.RS", Language::Rust),
            ("App.TS", Language::TypeScript),
            ("App.TSX", Language::TypeScript),
            ("lib.MTS", Language::TypeScript),
            ("lib.CTS", Language::TypeScript),
            ("main.GO", Language::Go),
            ("main.PY", Language::Python),
            ("types.PYI", Language::Python),
        ] {
            assert_eq!(Language::of(Path::new(name)), Some(language), "{name}");
        }
        assert_eq!(Language::of(Path::new("notes.MD")), None);
    }

    #[test]
    fn file_preview_exposes_revisions_for_each_navigable_language() {
        let (_temp, workspace, _) = fixture();
        for (name, supported) in [
            ("main.rs", true),
            ("main.ts", true),
            ("App.tsx", true),
            ("lib.mts", true),
            ("lib.cts", true),
            ("main.go", true),
            ("main.py", true),
            ("types.pyi", true),
            ("note.txt", false),
        ] {
            std::fs::write(workspace.join(name), "例子\r\n").unwrap();
            let preview = super::super::read_file_preview(&workspace, name).unwrap();
            assert_eq!(
                preview.revision.as_deref(),
                supported.then(|| revision("例子\r\n")).as_deref(),
                "{name}"
            );
        }
    }

    #[test]
    fn document_queries_use_the_file_origin_without_an_identifier() {
        let (_temp, workspace, _) = fixture();
        for path in ["src/app.ts", "src/main.rs", "src/app.go", "src/app.py"] {
            std::fs::write(workspace.join(path), "").unwrap();
            for mode in [Mode::Symbols, Mode::Diagnostics] {
                let mut request = NavigationRequest {
                    path: path.into(),
                    revision: revision(""),
                    mode,
                    line: 1,
                    column: 1,
                };
                if path.ends_with(".go") || path.ends_with(".py") {
                    assert!(matches!(
                        source_at(&workspace, &request, false),
                        Err(NavigationResult::Unsupported)
                    ));
                    continue;
                }
                assert!(source_at(&workspace, &request, false).is_ok());
                request.column = 2;
                assert!(matches!(
                    source_at(&workspace, &request, false),
                    Err(NavigationResult::InvalidPosition)
                ));
            }
        }
    }

    #[test]
    fn navigation_search_rejects_stale_and_uses_only_local_whole_identifier_matches() {
        let (temp, workspace, _) = fixture();
        let content = "fn target() { target_other(); }\r\n// target\r\n";
        std::fs::write(workspace.join("src/lib.rs"), content).unwrap();
        std::fs::write(workspace.join(".ignore"), "ignored.rs\n").unwrap();
        std::fs::write(workspace.join("ignored.rs"), "fn target() {}\n").unwrap();
        std::fs::write(temp.0.join("outside.rs"), "fn target() {}\n").unwrap();
        let mut request = NavigationRequest {
            path: "src/lib.rs".into(),
            revision: revision(content),
            line: 1,
            column: 4,
            mode: Mode::Text,
        };
        let source = source_at(&workspace, &request, false).unwrap();
        let NavigationResult::Found {
            mode,
            locations,
            limited,
            ..
        } = search(source)
        else {
            unreachable!()
        };
        assert_eq!(mode, "text");
        assert!(!limited);
        assert_eq!(
            locations
                .iter()
                .map(|result| (result.path.as_str(), result.line, result.column))
                .collect::<Vec<_>>(),
            [("src/lib.rs", 1, 4), ("src/lib.rs", 2, 4)]
        );
        request.revision = revision("older snapshot");
        assert!(matches!(
            source_at(&workspace, &request, false),
            Err(NavigationResult::Stale)
        ));
        request.path = "../outside.rs".into();
        assert!(matches!(
            source_at(&workspace, &request, false),
            Err(NavigationResult::Unavailable)
        ));
    }

    #[test]
    fn locations_accept_definition_links_but_not_external_files_or_remote_uris() {
        let (temp, workspace, _) = fixture();
        let path = workspace.join("src/定义.rs");
        let outside = temp.0.join("outside.rs");
        std::fs::write(&path, "fn target() {}\n").unwrap();
        std::fs::write(&outside, "fn target() {}\n").unwrap();
        let uri = Url::from_file_path(&path).unwrap().to_string();
        let outside = Url::from_file_path(&outside).unwrap().to_string();
        let range = json!({"start":{"line":0,"character":3},"end":{"line":0,"character":8}});
        let root = workspace.canonicalize().unwrap();
        let NavigationResult::Found {
            locations, omitted, ..
        } = semantic_result(
            Mode::Definition,
            &root,
            Language::Rust,
            json!([
                {"targetUri":uri, "targetSelectionRange":range}, {"uri":uri, "range":range},
                {"uri":"file://remote/share/target.rs", "range":range}, {"uri":outside, "range":range}
            ]),
        )
        else {
            unreachable!()
        };
        assert!(omitted);
        assert_eq!(
            locations,
            [NavigationLocation {
                path: "src/定义.rs".into(),
                line: 1,
                column: 4
            }]
        );
    }

    // 真实导航入口共用一个进程槽；测试之间不应相互制造 Busy。
    static TEST_NAV: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    #[tokio::test]
    async fn navigation_requires_trust_and_can_use_an_installed_rust_analyzer() {
        let _guard = TEST_NAV.lock().await;
        let (_temp, workspace, paths) = fixture();
        std::fs::write(
            workspace.join("Cargo.toml"),
            "[package]\nname='navigation-fixture'\nversion='0.1.0'\nedition='2021'\n",
        )
        .unwrap();
        std::fs::write(workspace.join("src/support.rs"), "pub fn helper() {}\n").unwrap();
        let content = "mod support;\nfn main() { support::helper(); }\n";
        std::fs::write(workspace.join("src/main.rs"), content).unwrap();
        let request = |mode| NavigationRequest {
            path: "src/main.rs".into(),
            revision: revision(content),
            line: 2,
            column: 22,
            mode,
        };
        let deny = ProjectTrust::inspect(&paths, &workspace).unwrap().status();
        set_project_trust(&paths, &workspace, &deny.revision, false).unwrap();
        let denied = navigate_with(
            workspace.clone(),
            request(Mode::Definition),
            paths.clone(),
            |_, _| panic!("untrusted workspace must not resolve a server"),
            false,
        )
        .await;
        assert!(matches!(denied, NavigationResult::Untrusted));
        let grant = ProjectTrust::inspect(&paths, &workspace).unwrap().status();
        set_project_trust(&paths, &workspace, &grant.revision, true).unwrap();
        let missing = navigate_with(
            workspace.clone(),
            request(Mode::Definition),
            paths.clone(),
            |_, _| None,
            false,
        )
        .await;
        assert!(
            matches!(missing, NavigationResult::MissingServer),
            "{missing:?}"
        );

        let Some(server) = std::env::var_os("PRAGENT_TEST_RUST_ANALYZER").map(PathBuf::from) else {
            check_external_servers().await;
            return;
        };
        let result = navigate_with(
            workspace.clone(),
            request(Mode::Definition),
            paths.clone(),
            |_, _| Some(server.clone()),
            false,
        )
        .await;
        assert!(
            matches!(&result, NavigationResult::Found { locations, .. } if locations.iter().any(|hit| hit.path == "src/support.rs" && hit.line == 1)),
            "{result:?}"
        );
        let declaration = "pub fn helper() {}\n";
        let references = navigate_with(
            workspace,
            NavigationRequest {
                path: "src/support.rs".into(),
                revision: revision(declaration),
                line: 1,
                column: 8,
                mode: Mode::References,
            },
            paths,
            |_, _| Some(server),
            false,
        )
        .await;
        assert!(
            matches!(&references, NavigationResult::Found { locations, .. } if locations.iter().any(|hit| hit.path == "src/main.rs" && hit.line == 2)),
            "{references:?}"
        );
        check_external_servers().await;
    }

    async fn check_external_servers() {
        for (key, language, main_name, helper_name, main_text, helper_text) in [
            (
                "PRAGENT_TEST_GOPLS",
                Language::Go,
                "main.go",
                "helper.go",
                "package main\nfunc main() { helper() }\n",
                "package main\nfunc helper() {}\n",
            ),
            (
                "PRAGENT_TEST_PYRIGHT",
                Language::Python,
                "main.py",
                "helper.py",
                "from helper import helper\nhelper()\n",
                "def helper():\n    pass\n",
            ),
        ] {
            let Some(program) = std::env::var_os(key).map(PathBuf::from) else {
                continue;
            };
            let (temp, workspace, paths) = fixture();
            let root = workspace.canonicalize().unwrap();
            if language == Language::Go {
                std::fs::write(
                    root.join("go.mod"),
                    "module example.invalid/navigation\n\ngo 1.21\n",
                )
                .unwrap();
            }
            std::fs::write(root.join(main_name), main_text).unwrap();
            std::fs::write(root.join(helper_name), helper_text).unwrap();
            let other = temp.0.join(helper_name);
            std::fs::write(&other, helper_text).unwrap();
            assert!(location(
                &root,
                language,
                &other,
                Position {
                    line: 0,
                    character: 0
                }
            )
            .is_none());
            let original_trust = ProjectTrust::inspect(&paths, &root).unwrap().status();
            set_project_trust(&paths, &root, &original_trust.revision, true).unwrap();
            let request = |mode| NavigationRequest {
                path: main_name.into(),
                revision: revision(main_text),
                line: 2,
                column: if language == Language::Go { 15 } else { 1 },
                mode,
            };
            for mode in [Mode::Definition, Mode::Text] {
                let found = navigate_with(
                    root.clone(),
                    request(mode),
                    paths.clone(),
                    |_, actual| {
                        assert_eq!(actual, language);
                        assert_eq!(mode, Mode::Definition);
                        Some(program.clone())
                    },
                    false,
                )
                .await;
                assert!(
                    matches!(&found, NavigationResult::Found {locations, ..} if locations.iter().any(|hit| hit.path == helper_name)),
                    "{language:?}: {found:?}"
                );
            }
            let process = lsp::cached_process(&root)
                .await
                .expect("read-only query should cache its server");
            let references = navigate_with(
                root.clone(),
                NavigationRequest {
                    path: helper_name.into(),
                    revision: revision(helper_text),
                    line: if language == Language::Go { 2 } else { 1 },
                    column: if language == Language::Go { 6 } else { 5 },
                    mode: Mode::References,
                },
                paths.clone(),
                |_, _| Some(program.clone()),
                false,
            )
            .await;
            assert!(
                matches!(&references, NavigationResult::Found { locations, .. } if locations.iter().any(|hit| hit.path == main_name && hit.line == 2)),
                "{language:?}: {references:?}"
            );
            assert_eq!(lsp::cached_process(&root).await, Some(process));
            std::fs::write(root.join(helper_name), format!("\n{helper_text}")).unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                while lsp::cached_process(&root).await.is_some() {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            })
            .await
            .expect("file changes must evict an idle server");
            let found = navigate_with(
                root.clone(),
                request(Mode::Definition),
                paths.clone(),
                |_, _| Some(program.clone()),
                false,
            )
            .await;
            let expected_line = if language == Language::Go { 3 } else { 2 };
            assert!(
                matches!(&found, NavigationResult::Found { locations, .. } if locations.iter().any(|hit| hit.path == helper_name && hit.line == expected_line)),
                "{language:?}: {found:?}"
            );
            assert!(lsp::cached_process(&root).await.is_some());
            set_project_trust(&paths, &root, &original_trust.revision, false).unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                while lsp::cached_process(&root).await.is_some() {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            })
            .await
            .expect("trust revocation must evict an idle server");
            let denied = navigate_with(
                root,
                request(Mode::Definition),
                paths,
                |_, _| panic!("revoked trust must not start the server"),
                false,
            )
            .await;
            assert!(matches!(denied, NavigationResult::Untrusted));
        }
    }

    #[tokio::test]
    async fn agent_entry_skips_revision_but_keeps_trust_and_position_checks() {
        let _guard = TEST_NAV.lock().await;
        let (_temp, workspace, paths) = fixture();
        let content = "fn target() { target_other(); }\n";
        std::fs::write(workspace.join("src/lib.rs"), content).unwrap();
        let query = |line, column, may_resolve: bool| {
            navigate_agent_with(
                workspace.clone(),
                "src/lib.rs".into(),
                line,
                column,
                Mode::Definition,
                paths.clone(),
                move |_, _| {
                    assert!(may_resolve);
                    None
                },
            )
        };
        // revision 不匹配不再导致 Stale，而是照常进入信任检查。
        let deny = ProjectTrust::inspect(&paths, &workspace).unwrap().status();
        set_project_trust(&paths, &workspace, &deny.revision, false).unwrap();
        let denied = query(1, 4, false).await;
        assert!(matches!(denied, NavigationResult::Untrusted), "{denied:?}");
        let grant = ProjectTrust::inspect(&paths, &workspace).unwrap().status();
        set_project_trust(&paths, &workspace, &grant.revision, true).unwrap();
        let missing = query(1, 4, true).await;
        assert!(
            matches!(missing, NavigationResult::MissingServer),
            "{missing:?}"
        );
        // 列必须落在标识符内部；行越界与 0 行同样拒绝。
        for (line, column) in [(1, 3), (1, 10), (1, 27), (1, 33), (2, 1), (0, 1)] {
            let invalid = query(line, column, false).await;
            assert!(
                matches!(invalid, NavigationResult::InvalidPosition),
                "{line},{column}: {invalid:?}"
            );
        }
    }

    #[tokio::test]
    #[ignore = "requires go and gopls on PATH"]
    async fn agent_entry_resolves_same_name_go_symbols_without_revision() {
        let _guard = TEST_NAV.lock().await;
        let (_temp, workspace, paths) = fixture();
        let root = workspace.canonicalize().unwrap();
        std::fs::write(
            root.join("go.mod"),
            "module example.invalid/agentnav

go 1.21
",
        )
        .unwrap();
        std::fs::write(
            root.join("types.go"),
            "package main
type A struct{}
type B struct{}
func (A) Run() {}
func (B) Run() {}
",
        )
        .unwrap();
        std::fs::write(
            root.join("main.go"),
            "package main
func main() {
 A{}.Run()
 B{}.Run()
}
",
        )
        .unwrap();
        let grant = ProjectTrust::inspect(&paths, &root).unwrap().status();
        set_project_trust(&paths, &root, &grant.revision, true).unwrap();
        let tool =
            crate::tools::tools_for_selection_with_paths(Some(&["code_navigate".into()]), paths)
                .pop()
                .unwrap();
        let ctx = crate::tools::ToolContext {
            cwd: root,
            ..Default::default()
        };
        for (call, def) in [(3, 4), (4, 5)] {
            for (mode, input, line, col, expected, dest, destcol) in [
                ("definition", "main.go", call, 6, "types.go", def, 10),
                ("references", "types.go", def, 10, "main.go", call, 6),
            ] {
                let args = json!({"mode":mode,"path":input,"line":line,"column":col});
                let out = tool
                    .execute(args, &ctx, tokio_util::sync::CancellationToken::new())
                    .await
                    .unwrap();
                assert!(!out.is_error, "{mode} {input}:{line}: {:?}", out.content);
                let [crate::llm::ToolResultContentPart::Text { text }] = &out.content[..] else {
                    panic!("expected a single text result")
                };
                let result: serde_json::Value = serde_json::from_str(text).unwrap();
                assert_eq!(
                    result["locations"],
                    json!([{"path":expected,"line":dest,"column":destcol}]),
                    "{mode} {input}:{line}"
                );
            }
        }
    }
}
