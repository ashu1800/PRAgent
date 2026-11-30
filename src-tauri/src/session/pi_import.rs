use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::manager::SessionManager;
use super::schema::{SessionLine, SessionPayload};
use crate::error::{AppError, AppResult};

const MAX_BYTES: u64 = 32 * 1024 * 1024;
const MAX_RECORDS: usize = 50_000;

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PiImportReport {
    source_version: u32,
    active_records: usize,
    other_branch_records: usize,
    other_branches: usize,
    recoverable: BTreeMap<&'static str, usize>,
    unavailable: BTreeMap<&'static str, usize>,
    can_import: bool,
    blocking_reasons: Vec<&'static str>,
}

struct PiImport {
    report: PiImportReport,
    entries: Vec<SessionLine>,
}

#[derive(Deserialize)]
struct Header {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    version: Option<u32>,
    id: String,
    timestamp: String,
    cwd: String,
}

#[derive(Deserialize)]
struct Record {
    id: String,
    #[serde(
        rename = "parentId",
        deserialize_with = "Option::<String>::deserialize"
    )]
    parent_id: Option<String>,
    timestamp: String,
}

struct Entry {
    record: Record,
    parent: Option<usize>,
    kind: &'static str,
    payload: Option<SessionPayload>,
    omitted_metadata: bool,
}

pub(crate) fn preflight(path: &Path) -> AppResult<PiImportReport> {
    Ok(read(path)?.report)
}

pub(crate) fn import(path: &Path, cwd: &Path, output_dir: &Path) -> AppResult<PathBuf> {
    let source = path.canonicalize()?;
    let plan = read(&source)?;
    if !plan.report.can_import {
        return Err(AppError::Session(format!(
            "Pi import refused: {}; run session preflight for details",
            plan.report.blocking_reasons.join(", ")
        )));
    }
    let cwd = cwd.canonicalize()?;
    if !cwd.is_dir() {
        return Err(AppError::InvalidArg(
            "Expected a workspace directory".into(),
        ));
    }
    let cwd = crate::workspace::format_display_path(&cwd);
    let output_dir = std::path::absolute(output_dir)?;
    SessionManager::write_imported_branch(Path::new(&cwd), &source, &output_dir, plan.entries)
}

fn read(path: &Path) -> AppResult<PiImport> {
    let metadata = fs::metadata(path)?;
    if !metadata.is_file() {
        return Err(AppError::InvalidArg(
            "Expected a regular Pi JSONL file".into(),
        ));
    }
    let too_large = || AppError::Session("Pi JSONL exceeds the 32 MiB input limit".into());
    if metadata.len() > MAX_BYTES {
        return Err(too_large());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    let opened = file.metadata()?;
    if !opened.is_file() {
        return Err(AppError::InvalidArg(
            "Expected a regular Pi JSONL file".into(),
        ));
    }
    if opened.len() > MAX_BYTES {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(too_large());
    }
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| AppError::Session("Pi JSONL is not valid UTF-8".into()))?;
    parse(text)
}

fn parse(text: &str) -> AppResult<PiImport> {
    let mut lines = text.trim_start_matches('\u{feff}').lines();
    let invalid_header = || AppError::Session("Invalid Pi session header".into());
    let header: Header = serde_json::from_str(lines.next().ok_or_else(invalid_header)?)
        .map_err(|_| invalid_header())?;
    if header.kind != "session"
        || header.id.is_empty()
        || header.timestamp.is_empty()
        || header.cwd.is_empty()
    {
        return Err(invalid_header());
    }
    let mut report = PiImportReport {
        source_version: header.version.unwrap_or(1),
        ..Default::default()
    };
    if report.source_version != 3 {
        report.blocking_reasons.push("unsupportedVersion");
        return Ok(PiImport {
            report,
            entries: Vec::new(),
        });
    }

    let mut entries = Vec::new();
    let mut index = HashMap::new();
    let mut parents = HashSet::new();
    for (offset, line) in lines.enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        if entries.len() == MAX_RECORDS {
            return Err(AppError::Session(
                "Pi JSONL exceeds the 50,000 record limit".into(),
            ));
        }
        let invalid = || {
            AppError::Session(format!(
                "Invalid Pi JSONL record or tree link at line {}",
                offset + 2
            ))
        };
        let record: Record = serde_json::from_str(line).map_err(|_| invalid())?;
        if record.id.is_empty() || record.timestamp.is_empty() || index.contains_key(&record.id) {
            return Err(invalid());
        }
        let parent = record
            .parent_id
            .as_ref()
            .map(|id| index.get(id).copied().ok_or_else(invalid))
            .transpose()?;
        parents.extend(parent);
        let mut value: Value = serde_json::from_str(line).map_err(|_| invalid())?;
        if !value
            .get("type")
            .and_then(Value::as_str)
            .is_some_and(|kind| !kind.is_empty() && kind != "session")
        {
            return Err(invalid());
        }
        let (kind, payload, omitted_metadata) = portable_payload(&mut value);
        index.insert(record.id.clone(), entries.len());
        entries.push(Entry {
            record,
            parent,
            kind,
            payload,
            omitted_metadata,
        });
    }

    let mut chain = Vec::new();
    let mut next = entries.len().checked_sub(1);
    while let Some(position) = next {
        chain.push(position);
        next = entries[position].parent;
    }
    chain.reverse();
    report.active_records = chain.len();
    report.other_branch_records = entries.len() - chain.len();
    report.other_branches = entries.len().saturating_sub(parents.len() + 1);

    let chain_positions: HashMap<_, _> = chain
        .iter()
        .enumerate()
        .map(|(position, &entry)| (entry, position))
        .collect();
    let mut next_portable = vec![None; chain.len()];
    let mut next = None;
    for (position, &entry) in chain.iter().enumerate().rev() {
        let entry = &mut entries[entry];
        if let Some(SessionPayload::Label { target_id, .. }) = &entry.payload {
            if !index
                .get(target_id)
                .is_some_and(|target| chain_positions.contains_key(target))
            {
                entry.kind = "offBranchLabel";
                entry.payload = None;
            }
        }
        if entry.payload.is_some() {
            next = Some(position);
        }
        next_portable[position] = next;
    }
    let mut result = Vec::new();
    let mut parent_id = None;
    for (position, &entry_index) in chain.iter().enumerate() {
        let entry = &mut entries[entry_index];
        if entry.omitted_metadata {
            *report.unavailable.entry("recordMetadata").or_default() += 1;
        }
        let Some(mut payload) = entry.payload.take() else {
            *report.unavailable.entry(entry.kind).or_default() += 1;
            match entry.kind {
                "contextEdit" => block(&mut report, "activeContextEdits"),
                "invalidCompaction" => block(&mut report, "invalidCompaction"),
                "unsupportedMessage" => block(&mut report, "unsupportedMessage"),
                _ => {}
            }
            continue;
        };
        if let SessionPayload::Compaction {
            first_kept_entry_id,
            ..
        } = &mut payload
        {
            let boundary = index
                .get(first_kept_entry_id)
                .and_then(|target| chain_positions.get(target))
                .filter(|&&target| target <= position)
                .and_then(|&target| next_portable[target]);
            if let Some(boundary) = boundary {
                *first_kept_entry_id = entries[chain[boundary]].record.id.clone();
            } else {
                *report.unavailable.entry("invalidCompaction").or_default() += 1;
                block(&mut report, "invalidCompaction");
                continue;
            }
        }
        let entry = &entries[entry_index];
        *report.recoverable.entry(entry.kind).or_default() += 1;
        let id = entry.record.id.clone();
        result.push(SessionLine {
            id: id.clone(),
            parent_id,
            timestamp: entry.record.timestamp.clone(),
            payload,
            raw_payload: None,
        });
        parent_id = Some(id);
    }
    report.can_import = report.blocking_reasons.is_empty();
    Ok(PiImport {
        report,
        entries: result,
    })
}

fn block(report: &mut PiImportReport, reason: &'static str) {
    if !report.blocking_reasons.contains(&reason) {
        report.blocking_reasons.push(reason);
    }
}

fn portable_payload(value: &mut Value) -> (&'static str, Option<SessionPayload>, bool) {
    let (kind, failure) = match value["type"].as_str() {
        Some("message") => match value["message"]["role"].as_str() {
            Some("user") => ("userMessages", "unsupportedMessage"),
            Some("assistant") => ("assistantMessages", "unsupportedMessage"),
            Some("toolResult") => ("toolResults", "unsupportedMessage"),
            Some("system") => return ("systemCheckpoint", None, false),
            _ => return ("extensionMessages", None, false),
        },
        Some("compaction") => ("compactions", "invalidCompaction"),
        Some("branch_summary") => ("branchSummaries", "unsupportedRecord"),
        Some("label") => ("labels", "unsupportedRecord"),
        Some("session_info") => ("sessionInfo", "unsupportedRecord"),
        Some("model_change") => ("modelSelections", "unsupportedRecord"),
        Some("thinking_level_change") => ("thinkingLevels", "unsupportedRecord"),
        Some("context_edit") => return ("contextEdit", None, false),
        Some("usage") => return ("standaloneUsage", None, false),
        Some("custom_message") => return ("extensionMessages", None, false),
        Some("custom") if value["customType"] == "pi.virtual-model-state" => {
            return ("virtualModelState", None, false)
        }
        Some("custom") => return ("extensionState", None, false),
        _ => return ("unsupportedRecord", None, false),
    };

    if kind == "userMessages" {
        if let Some(text) = value["message"]["content"].as_str() {
            value["message"]["content"] = json!([{ "type": "text", "text": text }]);
        }
    }
    let mut omitted_metadata = false;
    if let Some(message) = value.get_mut("message").and_then(Value::as_object_mut) {
        for key in [
            "thinkingLevel",
            "providerThinkingLevel",
            "details",
            "nestedCalls",
            "responseModel",
            "responseId",
            "diagnostics",
            "rawStopReason",
            "endTurn",
        ] {
            omitted_metadata |= message.remove(key).is_some();
        }
        if kind == "toolResults" {
            omitted_metadata |= message.remove("usage").is_some();
        }
        if let Some(usage) = message.get_mut("usage").and_then(Value::as_object_mut) {
            for key in ["cost", "reasoning", "cacheWrite1h"] {
                omitted_metadata |= usage.remove(key).is_some();
            }
        }
        if let Some(parts) = message.get_mut("content").and_then(Value::as_array_mut) {
            for part in parts.iter_mut().filter_map(Value::as_object_mut) {
                for key in [
                    "textSignature",
                    "thinkingSignature",
                    "thoughtSignature",
                    "namespace",
                    "redacted",
                ] {
                    omitted_metadata |= part.remove(key).is_some();
                }
            }
        }
    }
    if matches!(kind, "compactions" | "branchSummaries") {
        if let Some(record) = value.as_object_mut() {
            for key in ["systemMessage", "usage", "fromHook", "details"] {
                omitted_metadata |= record.remove(key).is_some();
            }
        }
    }

    match serde_json::from_value::<SessionPayload>(value.take()) {
        Ok(payload) if !matches!(payload, SessionPayload::Unknown) => {
            (kind, Some(payload), omitted_metadata)
        }
        _ => (failure, None, omitted_metadata),
    }
}
