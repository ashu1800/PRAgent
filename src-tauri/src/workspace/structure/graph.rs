//! 按需只读代码关系图：语义位置来自本机语言服务，声明归属由 ast-grep 范围推断。
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use super::super::ensure_within_workspace;
use super::super::navigation::{navigate_agent, symbol_at_position, Mode, NavigationResult};
use super::{parser, Declaration, Source, RESULT_BYTES};
use crate::config::{paths::PiPaths, project_trust::ProjectTrust};
use crate::error::{AppError, AppResult};

const DEFAULT_LIMIT: usize = 24;
const MAX_FILES: usize = 8;
const MAX_SOURCE_BYTES: usize = 2 * 1024 * 1024;
const ATTRIBUTION_TIMEOUT: Duration = Duration::from_secs(8);
const NOTICE: &str = "关系来自本机语义服务与本机 ast-grep 声明范围；basis=semantic 为语义结果，basis=range 为按声明源码范围的归属推断，不是精确调用图。结果仅本次内存返回，不写入项目索引。";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    path: String,
    line: u32,
    column: u32,
    limit: Option<usize>,
}

impl Request {
    fn parse(args: Value) -> AppResult<Self> {
        let req: Self = serde_json::from_value(args).map_err(|e| {
            AppError::InvalidArg(format!(
                "请核对 path、从 1 开始的 line 和 column，以及可选整数 limit：{e}"
            ))
        })?;
        let path = Path::new(&req.path);
        if req.path.trim().is_empty()
            || req.path.contains('\0')
            || path
                .components()
                .any(|c| !matches!(c, Component::Normal(_)))
        {
            return Err(AppError::InvalidArg(
                "path 必须是工作区内相对源文件路径，不允许越界或 ..。".into(),
            ));
        }
        if req.line == 0 || req.column == 0 {
            return Err(AppError::InvalidArg(
                "line 和 column 必须从 1 开始。".into(),
            ));
        }
        if req.limit.is_some_and(|n| !(1..=60).contains(&n)) {
            return Err(AppError::InvalidArg("limit 必须为 1..60 的整数。".into()));
        }
        Ok(req)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Location {
    path: String,
    line: u32,
    column: u32,
}

struct Found {
    locations: Vec<Location>,
    limited: bool,
    omitted: bool,
}

fn sorted(mut locations: Vec<Location>) -> Vec<Location> {
    locations.sort_by(|a, b| {
        (a.path.as_str(), a.line, a.column).cmp(&(b.path.as_str(), b.line, b.column))
    });
    locations.dedup();
    locations
}

fn navigation_failure(result: &NavigationResult) -> &'static str {
    match result {
        NavigationResult::Untrusted => "工作区未获信任，无法使用本机语言服务。",
        NavigationResult::Unsupported => "当前文件或符号不受本机语言服务支持。",
        NavigationResult::MissingServer => {
            "未找到所需的本机语言服务。请检查 PATH 中的 rust-analyzer 或全局 Node/TypeScript（PRAGENT_TSSERVER 可指向 tsserver.js）。"
        }
        NavigationResult::Stale => "源文件已变化或无法读取，请重新读取并确认位置。",
        NavigationResult::InvalidPosition => {
            "line 和 column 必须从 1 开始并落在标识符内部（column 为 UTF-16 列）。"
        }
        NavigationResult::Busy => "另一个语义查询正在运行，请稍后重试。",
        NavigationResult::TimedOut => "语言服务查询超时。",
        _ => "本机语义服务不可用，请检查工作区相对路径、本机语言服务和文件内容。",
    }
}

fn found_result(result: NavigationResult, stage: &str) -> AppResult<Found> {
    match result {
        NavigationResult::Found {
            locations,
            limited,
            omitted,
            ..
        } => Ok(Found {
            locations: locations
                .into_iter()
                .map(|location| Location {
                    path: location.path,
                    line: location.line,
                    column: location.column,
                })
                .collect(),
            limited,
            omitted,
        }),
        other => Err(AppError::Tool(format!(
            "{stage}失败：{}",
            navigation_failure(&other)
        ))),
    }
}

#[derive(Clone)]
struct Owner {
    kind: String,
    name: String,
    line: usize,
    column: usize,
    start_line: usize,
    end_line: usize,
}

fn declaration_order(d: &Declaration) -> (usize, Reverse<usize>, &str, &str) {
    (
        d.end_byte - d.start_byte,
        Reverse(d.start_byte),
        d.kind.as_str(),
        d.name.as_str(),
    )
}

fn innermost(declarations: &[Declaration], offset: usize) -> Option<&Declaration> {
    declarations
        .iter()
        .filter(|decl| decl.start_byte <= offset && offset < decl.end_byte)
        .min_by(|a, b| declaration_order(a).cmp(&declaration_order(b)))
}

async fn owners_for(
    root: &Path,
    program: &Path,
    query: &Location,
    definitions: &[Location],
    references: &[Location],
    limited: &mut bool,
) -> AppResult<HashMap<(String, u32, u32), Owner>> {
    let locations: Vec<&Location> = std::iter::once(query)
        .chain(definitions.iter())
        .chain(references.iter())
        .collect();
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    for location in &locations {
        if seen.insert(location.path.clone()) {
            files.push(location.path.clone());
        }
    }
    files.sort();
    let start = Instant::now();
    let mut bytes = 0usize;
    let mut owners = HashMap::new();
    for (files_processed, path) in files.into_iter().enumerate() {
        if files_processed >= MAX_FILES
            || bytes >= MAX_SOURCE_BYTES
            || start.elapsed() > ATTRIBUTION_TIMEOUT
        {
            *limited = true;
            break;
        }
        let target = root.join(&path);
        let source = Source::read(root, &target)
            .map_err(|_| AppError::Tool(format!("无法读取引用文件 {path}，请重新查询。")))?;
        if bytes.saturating_add(source.text.len()) > MAX_SOURCE_BYTES {
            *limited = true;
            break;
        }
        bytes += source.text.len();
        let declarations = parser::declarations(program, &source).await?;
        for location in &locations {
            if location.path != path {
                continue;
            }
            let Some(offset) = source.offset(location.line as usize, location.column as usize)
            else {
                *limited = true;
                continue;
            };
            let Some(declaration) = innermost(&declarations, offset) else {
                continue;
            };
            owners.insert(
                (location.path.clone(), location.line, location.column),
                Owner {
                    kind: declaration.kind.clone(),
                    name: declaration.name.clone(),
                    line: declaration.line,
                    column: declaration.column,
                    start_line: declaration.start_line,
                    end_line: declaration.end_line,
                },
            );
        }
    }
    Ok(owners)
}

fn symbol_id(location: &Location) -> String {
    format!(
        "symbol:{}:{}:{}",
        location.path, location.line, location.column
    )
}

fn declaration_id(location: &Location, owner: &Owner) -> String {
    format!(
        "declaration:{}:{}:{}:{}:{}",
        location.path, owner.start_line, owner.end_line, owner.kind, owner.name
    )
}

fn symbol_node(location: &Location, name: &str) -> Value {
    json!({
        "id": symbol_id(location),
        "type": "symbol",
        "name": name,
        "path": location.path.as_str(),
        "line": location.line,
        "column": location.column,
    })
}

fn declaration_node(location: &Location, owner: &Owner) -> Value {
    json!({
        "id": declaration_id(location, owner),
        "type": "declaration",
        "kind": owner.kind.as_str(),
        "name": owner.name.as_str(),
        "path": location.path.as_str(),
        "line": owner.line,
        "column": owner.column,
        "startLine": owner.start_line,
        "endLine": owner.end_line,
    })
}

fn render(base: &Value, nodes: &[Value], edges: &[Value]) -> Value {
    let mut value = base.clone();
    if let Some(object) = value.as_object_mut() {
        object.insert("nodes".into(), Value::Array(nodes.to_vec()));
        object.insert("edges".into(), Value::Array(edges.to_vec()));
    }
    value
}

fn fits(
    base: &Value,
    nodes: &[Value],
    edges: &[Value],
    extra_nodes: &[Value],
    extra_edges: &[Value],
) -> bool {
    let mut all_nodes = nodes.to_vec();
    all_nodes.extend_from_slice(extra_nodes);
    let mut all_edges = edges.to_vec();
    all_edges.extend_from_slice(extra_edges);
    render(base, &all_nodes, &all_edges).to_string().len() <= RESULT_BYTES
}

/// 只在本次调用内构建有界只读图，不写项目索引，也不持久化结果。
pub(crate) async fn query(args: Value, cwd: &Path, paths: PiPaths) -> AppResult<Value> {
    let req = Request::parse(args)?;
    let root = std::fs::canonicalize(cwd)
        .ok()
        .filter(|dir| dir.is_dir())
        .ok_or_else(|| AppError::Tool("工作区目录不存在或无法读取。".into()))?;
    let trust = ProjectTrust::inspect(&paths, &root)
        .map_err(|_| AppError::Tool("无法确认工作区信任状态。".into()))?;
    let project = trust
        .trusted_root()
        .ok_or_else(|| AppError::Tool("工作区未获信任，无法生成代码关系图。".into()))?;
    if !root.starts_with(project) {
        return Err(AppError::Tool(
            "工作区未获信任，无法生成代码关系图。".into(),
        ));
    }
    let target = ensure_within_workspace(&root, &root.join(&req.path))
        .map_err(|_| AppError::InvalidArg("path 必须是工作区内已有的相对源文件。".into()))?;
    let source = Source::read(&root, &target)?;
    let symbol = symbol_at_position(&source.text, req.line, req.column)
        .ok_or_else(|| {
            AppError::InvalidArg(
                "line 和 column 必须从 1 开始并落在 Rust、TypeScript 或 TSX 标识符内部（column 为 UTF-16 列）。"
                    .into(),
            )
        })?
        .to_owned();
    let query_relative = target
        .strip_prefix(&root)
        .ok()
        .and_then(Path::to_str)
        .map(|path| path.replace(std::path::MAIN_SEPARATOR, "/"))
        .filter(|path| !path.is_empty())
        .ok_or_else(|| AppError::InvalidArg("path 必须是工作区内有效源文件路径。".into()))?;
    let program = parser::program(project)?;
    let definition = found_result(
        navigate_agent(
            root.clone(),
            query_relative.clone(),
            req.line,
            req.column,
            Mode::Definition,
            paths.clone(),
        )
        .await,
        "语义定义查询",
    )?;
    let references = found_result(
        navigate_agent(
            root.clone(),
            query_relative.clone(),
            req.line,
            req.column,
            Mode::References,
            paths.clone(),
        )
        .await,
        "语义引用查询",
    )?;
    if !trust.still_trusted(&paths, cwd) {
        return Err(AppError::Tool("工作区信任状态已变化，请重新查询。".into()));
    }
    let limit = req.limit.unwrap_or(DEFAULT_LIMIT);
    let mut limited = definition.limited || references.limited;
    let omitted = definition.omitted || references.omitted;
    let mut definitions = sorted(definition.locations);
    let mut references = sorted(references.locations);
    if definitions.len() > limit {
        definitions.truncate(limit);
        limited = true;
    }
    if references.len() > limit {
        references.truncate(limit);
        limited = true;
    }
    if definitions.is_empty() && references.is_empty() {
        return Err(AppError::Tool(
            "语义服务没有找到该符号的定义或引用，请确认 line 和 column 指向可解析的标识符。".into(),
        ));
    }
    let query_location = Location {
        path: query_relative,
        line: req.line,
        column: req.column,
    };
    let owners = owners_for(
        &root,
        &program,
        &query_location,
        &definitions,
        &references,
        &mut limited,
    )
    .await?;
    let query_id = symbol_id(&query_location);
    let base = json!({
        "status": "graph",
        "query": {
            "id": query_id.as_str(),
            "symbol": symbol.as_str(),
            "path": query_location.path.as_str(),
            "line": query_location.line,
            "column": query_location.column,
        },
        "nodes": [],
        "edges": [],
        "limited": false,
        "omitted": omitted,
        "notice": NOTICE,
    });
    let mut nodes = vec![symbol_node(&query_location, &symbol)];
    if render(&base, &nodes, &[]).to_string().len() > RESULT_BYTES {
        return Err(AppError::Tool(
            "查询路径过长，无法在结果上限内生成关系图。".into(),
        ));
    }
    let mut edges = Vec::new();
    let mut node_ids = HashSet::new();
    node_ids.insert(query_id.clone());
    let mut added: Vec<(Location, String)> = vec![(query_location.clone(), query_id.clone())];

    'entries: for (relation, locations) in [("definition", definitions), ("references", references)]
    {
        for location in locations {
            if location == query_location {
                continue;
            }
            let id = symbol_id(&location);
            let mut extra_nodes = Vec::new();
            if !node_ids.contains(&id) {
                extra_nodes.push(symbol_node(&location, &symbol));
            }
            let edge = json!({
                "from": query_id.as_str(),
                "to": id.as_str(),
                "kind": relation,
                "basis": "semantic",
            });
            if !fits(
                &base,
                &nodes,
                &edges,
                &extra_nodes,
                std::slice::from_ref(&edge),
            ) {
                limited = true;
                break 'entries;
            }
            if !extra_nodes.is_empty() {
                node_ids.insert(id.clone());
                nodes.extend(extra_nodes);
            }
            edges.push(edge);
            added.push((location, id));
        }
    }

    for (location, id) in &added {
        let key = (location.path.clone(), location.line, location.column);
        let Some(owner) = owners.get(&key) else {
            continue;
        };
        let decl_id = declaration_id(location, owner);
        let mut extra_nodes = Vec::new();
        if !node_ids.contains(&decl_id) {
            extra_nodes.push(declaration_node(location, owner));
        }
        let edge = json!({
            "from": decl_id.as_str(),
            "to": id.as_str(),
            "kind": "contains",
            "basis": "range",
        });
        if !fits(
            &base,
            &nodes,
            &edges,
            &extra_nodes,
            std::slice::from_ref(&edge),
        ) {
            limited = true;
            break;
        }
        if !extra_nodes.is_empty() {
            node_ids.insert(decl_id);
            nodes.extend(extra_nodes);
        }
        edges.push(edge);
    }

    let mut output = base;
    if let Some(object) = output.as_object_mut() {
        object.insert("nodes".into(), Value::Array(nodes));
        object.insert("edges".into(), Value::Array(edges));
        object.insert("limited".into(), json!(limited));
    }
    Ok(output)
}
