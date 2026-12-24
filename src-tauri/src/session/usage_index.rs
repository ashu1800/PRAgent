//! Incremental per-session index for usage statistics.
//!
//! Session JSONL files are append-only and can be very large because they store tool output
//! and base64 images inline. This module parses each file once into compact usage events
//! (never retaining message bodies or image payloads), caches those events by file metadata,
//! and only parses appended bytes on later scans. Reports are rebuilt from cached events with
//! the current model prices, so changing `models.json` never requires re-reading sessions.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, Metadata};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use chrono::Local;
use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};

use crate::config::models::ModelCost;
use crate::config::pricing::calculate_cost_usd;
use crate::error::AppResult;
use crate::llm::TokenUsage;
use crate::session::schema::{SessionHeader, SessionLine};

use super::usage::{
    configured_turn_cost, distribute_proportional, normalize_usage_model_id, parse_local_date,
    UsageDailyPoint, UsageModelDailyPoint, UsageModelSummary, UsageStatsReport,
    UsageTokenBreakdown,
};

/// Bump when the compact event format or parsing semantics change.
const CACHE_VERSION: u32 = 1;
/// Bump when the report snapshot shape changes; app upgrades also invalidate it.
const REPORT_CACHE_VERSION: u32 = 1;
const CACHE_FILE_NAME: &str = "usage-cache-v1.json.zst";
const BOUNDARY_BYTES: u64 = 64;
const READ_BUFFER_BYTES: usize = 64 * 1024;

pub(super) fn default_cache_path(agent_dir: &Path) -> PathBuf {
    agent_dir.join(CACHE_FILE_NAME)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageNumbers {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    total_tokens: u64,
}

impl UsageNumbers {
    fn from_usage(usage: &TokenUsage) -> Self {
        Self {
            input: usage.input,
            output: usage.output,
            cache_read: usage.cache_read,
            cache_write: usage.cache_write,
            total_tokens: usage.total_tokens,
        }
    }

    fn effective_total(&self) -> u64 {
        if self.total_tokens != 0 {
            self.total_tokens
        } else {
            self.input
                .saturating_add(self.cache_read)
                .saturating_add(self.cache_write)
                .saturating_add(self.output)
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind")]
enum UsageEvent {
    #[serde(rename = "compact")]
    Compact { injected: u64 },
    #[serde(rename = "context")]
    Context {
        #[serde(default)]
        user: u64,
        #[serde(default)]
        injected: u64,
        #[serde(default)]
        skill: u64,
        #[serde(default)]
        tool: u64,
    },
    #[serde(rename = "assistant")]
    Assistant {
        id: String,
        timestamp: String,
        date: String,
        provider: String,
        model: String,
        usage: UsageNumbers,
        thinking_w: u64,
        tool_call_w: u64,
        reply_w: u64,
    },
    #[serde(rename = "aux")]
    Auxiliary {
        id: String,
        timestamp: String,
        date: String,
        provider: String,
        model: String,
        usage: UsageNumbers,
        request_count: u32,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedHeader {
    id: String,
    parent_session: Option<String>,
    origin: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CachedFile {
    len: u64,
    mtime_secs: u64,
    mtime_nanos: u32,
    offset: u64,
    boundary_hash: u64,
    header_hash: u64,
    header: Option<CachedHeader>,
    events: Vec<UsageEvent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileMeta {
    len: u64,
    mtime_secs: u64,
    mtime_nanos: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReportCache {
    version: u32,
    app_version: String,
    sessions_root: String,
    pricing_fingerprint: u64,
    files: BTreeMap<String, FileMeta>,
    report: UsageStatsReport,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct UsageCache {
    version: u32,
    files: HashMap<String, CachedFile>,
}

struct SessionEvents<'a> {
    session_id: String,
    lineage: String,
    events: &'a [UsageEvent],
}

#[derive(Debug, Clone, Copy, Default)]
struct TextMetric {
    chars: u64,
    skill_block_chars: u64,
    has_injected_marker: bool,
    has_skill_md: bool,
}

fn analyze_text(text: &str) -> TextMetric {
    let chars = text.chars().count() as u64;
    let mut skill_block_chars = 0u64;
    let mut rest = text;
    while let Some(start) = rest.find("<skill") {
        if let Some(end_rel) = rest[start..].find("</skill>") {
            let block = &rest[start..start + end_rel + 8];
            skill_block_chars = skill_block_chars.saturating_add(block.chars().count() as u64);
            rest = &rest[start + end_rel + 8..];
        } else {
            break;
        }
    }
    TextMetric {
        chars,
        skill_block_chars,
        has_injected_marker: text.contains("<injected_")
            || text.contains("<file ")
            || text.contains("AGENTS.md"),
        has_skill_md: text.contains("SKILL.md"),
    }
}

impl<'de> Deserialize<'de> for TextMetric {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct MetricVisitor;

        impl<'de> Visitor<'de> for MetricVisitor {
            type Value = TextMetric;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a string")
            }

            fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(analyze_text(value))
            }

            fn visit_borrowed_str<E>(self, value: &'de str) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(analyze_text(value))
            }

            fn visit_string<E>(self, value: String) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(analyze_text(&value))
            }
        }

        deserializer.deserialize_str(MetricVisitor)
    }
}

fn user_weights(metric: TextMetric) -> (u64, u64, u64) {
    let total = metric.chars;
    if total == 0 {
        return (0, 0, 0);
    }
    let skill_w = metric.skill_block_chars;
    let injected_w = if metric.has_injected_marker {
        (total / 3).max(120).min(total.saturating_sub(skill_w))
    } else {
        0
    };
    let user_w = total.saturating_sub(skill_w.saturating_add(injected_w));
    (user_w, injected_w, skill_w)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FastPart {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    text: Option<TextMetric>,
    #[serde(default)]
    thinking: Option<TextMetric>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    arguments: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FastMessage {
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    content: Vec<FastPart>,
    #[serde(default)]
    tool_name: Option<String>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    usage: Option<TokenUsage>,
    #[serde(default)]
    timestamp: Option<i64>,
}

#[derive(Debug)]
enum MessageField {
    Message(FastMessage),
    Other,
}

impl Default for MessageField {
    fn default() -> Self {
        Self::Other
    }
}

impl<'de> Deserialize<'de> for MessageField {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct MessageVisitor;

        impl<'de> Visitor<'de> for MessageVisitor {
            type Value = MessageField;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a message object or an ignored value")
            }

            fn visit_map<A>(self, map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                FastMessage::deserialize(de::value::MapAccessDeserializer::new(map))
                    .map(MessageField::Message)
            }

            fn visit_str<E>(self, _value: &str) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(MessageField::Other)
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E>
            where
                E: de::Error,
            {
                Ok(MessageField::Other)
            }
        }

        deserializer.deserialize_any(MessageVisitor)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FastLine {
    id: String,
    timestamp: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    message: MessageField,
    #[serde(default)]
    summary: Option<TextMetric>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    usage: Option<TokenUsage>,
    #[serde(default, alias = "request_count")]
    request_count: Option<u32>,
    #[serde(default)]
    command: Option<TextMetric>,
    #[serde(default)]
    output: Option<TextMetric>,
    #[serde(default)]
    exclude_from_context: Option<bool>,
    #[serde(default)]
    inherited_entry_count: Option<usize>,
}

fn parse_fast_line(text: &str) -> Option<FastLine> {
    serde_json::from_str(text.trim_start_matches('\u{feff}').trim()).ok()
}

#[derive(Default)]
struct ContextDelta {
    user: u64,
    injected: u64,
    skill: u64,
    tool: u64,
}

impl ContextDelta {
    fn is_empty(&self) -> bool {
        self.user == 0 && self.injected == 0 && self.skill == 0 && self.tool == 0
    }
}

#[derive(Default)]
struct EventBuilder {
    events: Vec<UsageEvent>,
    pending: ContextDelta,
}

impl EventBuilder {
    fn new() -> Self {
        Self::default()
    }

    fn flush_context(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        let pending = std::mem::take(&mut self.pending);
        self.events.push(UsageEvent::Context {
            user: pending.user,
            injected: pending.injected,
            skill: pending.skill,
            tool: pending.tool,
        });
    }

    fn apply(&mut self, line: FastLine) {
        let FastLine {
            id,
            timestamp,
            kind,
            message,
            summary,
            provider,
            model,
            usage,
            request_count,
            command,
            output,
            exclude_from_context,
            inherited_entry_count: _,
        } = line;
        match kind.as_str() {
            "compaction" => {
                self.flush_context();
                let injected = summary.map_or(0, |metric| metric.chars);
                self.events.push(UsageEvent::Compact { injected });
            }
            "branch_summary" => {
                if let Some(metric) = summary {
                    self.pending.injected = self.pending.injected.saturating_add(metric.chars);
                }
            }
            "auxiliary_usage" => {
                let (Some(provider), Some(model), Some(usage)) = (provider, model, usage) else {
                    return;
                };
                self.flush_context();
                let date = parse_local_date(&timestamp, 0);
                self.events.push(UsageEvent::Auxiliary {
                    id,
                    timestamp,
                    date,
                    provider,
                    model,
                    usage: UsageNumbers::from_usage(&usage),
                    request_count: request_count.unwrap_or(1).max(1),
                });
            }
            "bash_execution" => {
                if !exclude_from_context.unwrap_or(false) {
                    let command = command.map_or(0, |metric| metric.chars);
                    let output = output.map_or(0, |metric| metric.chars);
                    self.pending.tool = self
                        .pending
                        .tool
                        .saturating_add(command)
                        .saturating_add(output);
                }
            }
            "message" | "subagent_message" => {
                let MessageField::Message(message) = message else {
                    return;
                };
                match message.role.as_deref() {
                    Some("user") => {
                        for part in message.content {
                            match part.kind.as_str() {
                                "text" => {
                                    if let Some(metric) = part.text {
                                        let (user, injected, skill) = user_weights(metric);
                                        self.pending.user = self.pending.user.saturating_add(user);
                                        self.pending.injected =
                                            self.pending.injected.saturating_add(injected);
                                        self.pending.skill =
                                            self.pending.skill.saturating_add(skill);
                                    }
                                }
                                "image" => {
                                    self.pending.user = self.pending.user.saturating_add(1024);
                                }
                                _ => {}
                            }
                        }
                    }
                    Some("toolResult") => {
                        let tool_name = message.tool_name.as_deref().unwrap_or("");
                        let mut chars = 0u64;
                        let mut looks_like_skill = false;
                        for part in message.content {
                            if part.kind == "text" {
                                if let Some(metric) = part.text {
                                    chars = chars.saturating_add(metric.chars);
                                    if tool_name == "read" && metric.has_skill_md {
                                        looks_like_skill = true;
                                    }
                                }
                            }
                        }
                        if looks_like_skill {
                            self.pending.skill = self.pending.skill.saturating_add(chars);
                        } else {
                            self.pending.tool = self.pending.tool.saturating_add(chars);
                        }
                    }
                    Some("assistant") => {
                        let Some(usage) = message.usage else {
                            return;
                        };
                        self.flush_context();
                        let mut thinking_w = 0u64;
                        let mut tool_call_w = 0u64;
                        let mut reply_w = 0u64;
                        for part in message.content {
                            match part.kind.as_str() {
                                "thinking" => {
                                    if let Some(metric) = part.thinking {
                                        thinking_w = thinking_w.saturating_add(metric.chars);
                                    }
                                }
                                "text" => {
                                    if let Some(metric) = part.text {
                                        reply_w = reply_w.saturating_add(metric.chars);
                                    }
                                }
                                "toolCall" => {
                                    let name_chars = part
                                        .name
                                        .as_deref()
                                        .map_or(0, |name| name.chars().count() as u64);
                                    let args_chars = part
                                        .arguments
                                        .as_ref()
                                        .map_or(0, |args| args.to_string().chars().count() as u64);
                                    tool_call_w = tool_call_w
                                        .saturating_add(name_chars)
                                        .saturating_add(args_chars);
                                }
                                _ => {}
                            }
                        }
                        let date = parse_local_date(&timestamp, message.timestamp.unwrap_or(0));
                        self.events.push(UsageEvent::Assistant {
                            id,
                            timestamp,
                            date,
                            provider: message.provider.unwrap_or_default(),
                            model: message.model.unwrap_or_default(),
                            usage: UsageNumbers::from_usage(&usage),
                            thinking_w,
                            tool_call_w,
                            reply_w,
                        });
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }

    fn finish(mut self) -> Vec<UsageEvent> {
        self.flush_context();
        self.events
    }
}

struct StreamParse {
    events: Vec<UsageEvent>,
    processed_offset: u64,
    total_read: u64,
}

fn parse_stream(
    reader: &mut impl BufRead,
    start_offset: u64,
    mut builder: EventBuilder,
    skip_valid: usize,
) -> std::io::Result<StreamParse> {
    let mut buffer = Vec::new();
    let mut position = start_offset;
    let mut processed = start_offset;
    let mut skipped = 0usize;
    loop {
        buffer.clear();
        let read = reader.read_until(b'\n', &mut buffer)?;
        if read == 0 {
            break;
        }
        let line_end = position + read as u64;
        let has_newline = buffer.last() == Some(&b'\n');
        let non_empty = buffer.iter().any(|byte| !byte.is_ascii_whitespace());
        let mut parsed = false;
        if non_empty {
            if let Ok(text) = std::str::from_utf8(&buffer) {
                if skipped < skip_valid {
                    // The inherited prefix is skipped with the same validity rules as the full
                    // parser so legacy entries that FastLine cannot decode (for example old
                    // timeline rows with a duplicate `id` key) still count as skipped entries.
                    let trimmed = text.trim_start_matches('\u{feff}').trim();
                    if SessionLine::from_jsonl(trimmed).is_ok() {
                        skipped += 1;
                        parsed = true;
                    }
                } else if let Some(line) = parse_fast_line(text) {
                    parsed = true;
                    builder.apply(line);
                }
            }
        }
        if has_newline || !non_empty || parsed {
            processed = line_end;
        }
        position = line_end;
        if !has_newline {
            break;
        }
    }
    Ok(StreamParse {
        events: builder.finish(),
        processed_offset: processed,
        total_read: position,
    })
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty()
        && haystack.len() >= needle.len()
        && haystack
            .windows(needle.len())
            .any(|window| window == needle)
}

/// Returns `(end_offset_of_descriptor_line, inherited_entry_count, non_empty_lines_before)`.
fn scan_subagent_descriptor(
    reader: &mut impl BufRead,
    start_offset: u64,
) -> std::io::Result<Option<(u64, usize, usize)>> {
    let mut buffer = Vec::new();
    let mut position = start_offset;
    let mut non_empty_before = 0usize;
    loop {
        buffer.clear();
        let read = reader.read_until(b'\n', &mut buffer)?;
        if read == 0 {
            return Ok(None);
        }
        let line_end = position + read as u64;
        if buffer.iter().any(|byte| !byte.is_ascii_whitespace()) {
            if find_bytes(&buffer, b"subagent_descriptor") {
                if let Ok(text) = std::str::from_utf8(&buffer) {
                    if let Some(line) = parse_fast_line(text) {
                        if line.kind == "subagent_descriptor" {
                            return Ok(Some((
                                line_end,
                                line.inherited_entry_count.unwrap_or(0),
                                non_empty_before,
                            )));
                        }
                    }
                }
            }
            non_empty_before += 1;
        }
        position = line_end;
    }
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn mtime_of(meta: &Metadata) -> (u64, u32) {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or((0, 0), |duration| {
            (duration.as_secs(), duration.subsec_nanos())
        })
}

fn parse_header(bytes: &[u8]) -> Option<CachedHeader> {
    let text = std::str::from_utf8(bytes).ok()?;
    let header: SessionHeader =
        serde_json::from_str(text.trim_start_matches('\u{feff}').trim()).ok()?;
    if header.record_type != "session" {
        return None;
    }
    Some(CachedHeader {
        id: header.id,
        parent_session: header.parent_session,
        origin: header.origin,
    })
}

fn boundary_hash(path: &Path, offset: u64) -> Option<u64> {
    let sample_len = offset.min(BOUNDARY_BYTES) as usize;
    if sample_len == 0 {
        return Some(fnv1a64(&[]));
    }
    if offset < sample_len as u64 {
        return None;
    }
    let mut file = File::open(path).ok()?;
    file.seek(SeekFrom::Start(offset - sample_len as u64))
        .ok()?;
    let mut buffer = vec![0u8; sample_len];
    file.read_exact(&mut buffer).ok()?;
    Some(fnv1a64(&buffer))
}

/// Incremental append is only valid when `offset` sits on a line boundary. If the cached file
/// ended without a trailing newline and the appended bytes do not start with one, the previous
/// last line was extended and must be reparsed in full.
fn offset_ends_line(path: &Path, offset: u64) -> bool {
    if offset == 0 {
        return true;
    }
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    if file.seek(SeekFrom::Start(offset - 1)).is_err() {
        return false;
    }
    let mut last = [0u8; 1];
    if file.read_exact(&mut last).is_err() {
        return false;
    }
    if last[0] == b'\n' {
        return true;
    }
    if file.seek(SeekFrom::Start(offset)).is_err() {
        return false;
    }
    let mut next = [0u8; 1];
    matches!(file.read(&mut next), Ok(1)) && next[0] == b'\n'
}

fn parse_full_file(path: &Path, meta: &Metadata) -> Option<CachedFile> {
    let initial_len = meta.len();
    let (initial_secs, initial_nanos) = mtime_of(meta);
    let file = File::open(path).ok()?;
    let mut reader = BufReader::with_capacity(READ_BUFFER_BYTES, file);
    let mut header_buffer = Vec::new();
    if reader.read_until(b'\n', &mut header_buffer).is_err() {
        return None;
    }
    let header_hash = fnv1a64(&header_buffer);
    let header_end = header_buffer.len() as u64;
    let Some(header) = parse_header(&header_buffer) else {
        return Some(CachedFile {
            len: initial_len,
            mtime_secs: initial_secs,
            mtime_nanos: initial_nanos,
            offset: initial_len,
            boundary_hash: 0,
            header_hash,
            header: None,
            events: Vec::new(),
        });
    };
    let is_subagent = header.origin.as_deref() == Some("subagent");
    let parsed = if is_subagent {
        match scan_subagent_descriptor(&mut reader, header_end) {
            Ok(Some((descriptor_end, inherited, non_empty_before)))
                if non_empty_before == inherited =>
            {
                let file = File::open(path).ok()?;
                let mut suffix_reader = BufReader::with_capacity(READ_BUFFER_BYTES, file);
                suffix_reader.seek(SeekFrom::Start(descriptor_end)).ok()?;
                parse_stream(&mut suffix_reader, descriptor_end, EventBuilder::new(), 0).ok()?
            }
            Ok(Some((_, inherited, _))) => {
                reader.seek(SeekFrom::Start(header_end)).ok()?;
                parse_stream(&mut reader, header_end, EventBuilder::new(), inherited).ok()?
            }
            _ => {
                reader.seek(SeekFrom::Start(header_end)).ok()?;
                parse_stream(&mut reader, header_end, EventBuilder::new(), 0).ok()?
            }
        }
    } else {
        parse_stream(&mut reader, header_end, EventBuilder::new(), 0).ok()?
    };
    let processed = parsed.processed_offset;
    let total_read = parsed.total_read;
    let mut len = total_read;
    let mut mtime_secs = initial_secs;
    let mut mtime_nanos = initial_nanos;
    if let Ok(current) = fs::metadata(path) {
        if current.len() < total_read {
            return None;
        }
        if current.len() == total_read {
            len = total_read;
            (mtime_secs, mtime_nanos) = mtime_of(&current);
        }
    }
    let hash = boundary_hash(path, processed).unwrap_or(0);
    Some(CachedFile {
        len,
        mtime_secs,
        mtime_nanos,
        offset: processed,
        boundary_hash: hash,
        header_hash,
        header: Some(header),
        events: parsed.events,
    })
}

fn try_append(path: &Path, meta: &Metadata, entry: &mut CachedFile) -> bool {
    if entry.header.is_none() || meta.len() <= entry.len || entry.offset > meta.len() {
        return false;
    }
    let Ok(file) = File::open(path) else {
        return false;
    };
    let mut reader = BufReader::with_capacity(READ_BUFFER_BYTES, file);
    let mut header_buffer = Vec::new();
    if reader.read_until(b'\n', &mut header_buffer).is_err() {
        return false;
    }
    if fnv1a64(&header_buffer) != entry.header_hash {
        return false;
    }
    let Some(hash) = boundary_hash(path, entry.offset) else {
        return false;
    };
    if hash != entry.boundary_hash || !offset_ends_line(path, entry.offset) {
        return false;
    }
    if reader.seek(SeekFrom::Start(entry.offset)).is_err() {
        return false;
    }
    let Ok(parsed) = parse_stream(&mut reader, entry.offset, EventBuilder::new(), 0) else {
        return false;
    };
    let Some(new_hash) = boundary_hash(path, parsed.processed_offset) else {
        return false;
    };
    let (initial_secs, initial_nanos) = mtime_of(meta);
    let mut mtime_secs = initial_secs;
    let mut mtime_nanos = initial_nanos;
    if let Ok(current) = fs::metadata(path) {
        if current.len() < parsed.total_read {
            return false;
        }
        if current.len() == parsed.total_read {
            (mtime_secs, mtime_nanos) = mtime_of(&current);
        }
    }
    entry.events.extend(parsed.events);
    entry.offset = parsed.processed_offset;
    entry.boundary_hash = new_hash;
    entry.len = parsed.total_read;
    entry.mtime_secs = mtime_secs;
    entry.mtime_nanos = mtime_nanos;
    true
}

fn update_entry(path: &Path, meta: &Metadata, previous: Option<CachedFile>) -> Option<CachedFile> {
    if let Some(mut entry) = previous {
        if entry.header.is_some() && meta.len() > entry.len && try_append(path, meta, &mut entry) {
            return Some(entry);
        }
    }
    parse_full_file(path, meta)
}

fn collect_jsonl_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_jsonl_files(&path, out);
        } else if path.is_file() && path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            out.push(path);
        }
    }
}

fn scan_sessions(sessions_root: &Path) -> Vec<(String, PathBuf, Metadata)> {
    let mut files = Vec::new();
    if sessions_root.exists() {
        collect_jsonl_files(sessions_root, &mut files);
    }
    let mut discovered = Vec::with_capacity(files.len());
    let mut seen = HashSet::new();
    for path in files {
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let canonical = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
        let key = canonical.to_string_lossy().into_owned();
        if !seen.insert(key.clone()) {
            continue;
        }
        discovered.push((key, path, meta));
    }
    discovered.sort_by(|left, right| left.0.cmp(&right.0));
    discovered
}

fn snapshot_of(discovered: &[(String, PathBuf, Metadata)]) -> BTreeMap<String, FileMeta> {
    discovered
        .iter()
        .map(|(key, _, meta)| {
            let (mtime_secs, mtime_nanos) = mtime_of(meta);
            (
                key.clone(),
                FileMeta {
                    len: meta.len(),
                    mtime_secs,
                    mtime_nanos,
                },
            )
        })
        .collect()
}

fn refresh_cache(discovered: &[(String, PathBuf, Metadata)], cache: &mut UsageCache) -> bool {
    let mut dirty = false;
    if cache.version != CACHE_VERSION {
        cache.version = CACHE_VERSION;
        cache.files.clear();
        dirty = true;
    }
    let present: HashSet<&str> = discovered.iter().map(|(key, _, _)| key.as_str()).collect();
    let before = cache.files.len();
    cache.files.retain(|key, _| present.contains(key.as_str()));
    if cache.files.len() != before {
        dirty = true;
    }
    let mut jobs: Vec<(String, PathBuf, Metadata, Option<CachedFile>)> = Vec::new();
    for (key, path, meta) in discovered {
        let len = meta.len();
        let (secs, nanos) = mtime_of(meta);
        let needs_update = cache.files.get(key).map_or(true, |entry| {
            entry.len != len || entry.mtime_secs != secs || entry.mtime_nanos != nanos
        });
        if !needs_update {
            continue;
        }
        let previous = cache.files.remove(key);
        jobs.push((key.clone(), path.clone(), meta.clone(), previous));
    }
    if !jobs.is_empty() {
        dirty = true;
        // Parse the largest files first and round-robin them across workers so a single huge
        // session does not leave the other workers idle at the tail of the scan.
        jobs.sort_by(|left, right| {
            right
                .2
                .len()
                .cmp(&left.2.len())
                .then_with(|| left.0.cmp(&right.0))
        });
        let workers = std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(1)
            .clamp(1, 8)
            .min(jobs.len());
        let mut buckets: Vec<Vec<(String, PathBuf, Metadata, Option<CachedFile>)>> =
            (0..workers).map(|_| Vec::new()).collect();
        for (index, job) in jobs.into_iter().enumerate() {
            buckets[index % workers].push(job);
        }
        let results: Vec<Vec<(String, Option<CachedFile>)>> = std::thread::scope(|scope| {
            let handles: Vec<_> = buckets
                .into_iter()
                .map(|bucket| {
                    scope.spawn(move || {
                        bucket
                            .into_iter()
                            .map(|(key, path, meta, previous)| {
                                let updated = update_entry(&path, &meta, previous);
                                (key, updated)
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| {
                    handle
                        .join()
                        .unwrap_or_else(|payload| std::panic::resume_unwind(payload))
                })
                .collect()
        });
        for bucket in results {
            for (key, entry) in bucket {
                if let Some(entry) = entry {
                    cache.files.insert(key, entry);
                }
            }
        }
    }
    dirty
}

fn canonical_parent(parent: &str) -> Option<PathBuf> {
    let path = PathBuf::from(parent);
    if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") {
        return None;
    }
    Some(fs::canonicalize(&path).unwrap_or(path))
}

fn build_session_views<'a>(cache: &'a UsageCache) -> Vec<SessionEvents<'a>> {
    let mut headers: HashMap<PathBuf, (String, String, Option<PathBuf>)> = HashMap::new();
    for (key_str, entry) in &cache.files {
        let Some(header) = &entry.header else {
            continue;
        };
        let key = PathBuf::from(key_str);
        let is_subagent = header.origin.as_deref() == Some("subagent");
        let parent = if is_subagent {
            None
        } else {
            header.parent_session.as_deref().and_then(canonical_parent)
        };
        headers.insert(key, (key_str.clone(), header.id.clone(), parent));
    }
    let mut ordered: Vec<(usize, PathBuf, PathBuf)> = Vec::with_capacity(headers.len());
    for key in headers.keys() {
        let mut root = key.clone();
        let mut depth = 0usize;
        let mut visited = HashSet::new();
        while visited.insert(root.clone()) {
            let Some(parent) = headers
                .get(&root)
                .and_then(|(_, _, parent)| parent.as_ref())
            else {
                break;
            };
            root = parent.clone();
            depth += 1;
        }
        ordered.push((depth, key.clone(), root));
    }
    ordered.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1)));
    ordered
        .into_iter()
        .filter_map(|(_, key, root)| {
            let (key_str, session_id, _) = headers.get(&key)?;
            let entry = cache.files.get(key_str)?;
            Some(SessionEvents {
                session_id: session_id.clone(),
                lineage: root.to_string_lossy().into_owned(),
                events: &entry.events,
            })
        })
        .collect()
}

#[derive(Default)]
struct DailyAcc {
    total_tokens: u64,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cost_usd: f64,
    unpriced_tokens: u64,
    turns: u32,
    sessions: HashSet<String>,
}

#[derive(Default)]
struct ModelAcc {
    model_id: String,
    model_name: String,
    has_configured_name: bool,
    total_tokens: u64,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
    cost_usd: f64,
    turns: u32,
}

fn update_model_meta(acc: &mut ModelAcc, display_id: &str, configured_name: Option<&str>) {
    if acc.model_id.is_empty() {
        acc.model_id = display_id.to_string();
    }
    if let Some(name) = configured_name.filter(|name| !name.trim().is_empty()) {
        if !acc.has_configured_name {
            acc.model_name = name.trim().to_string();
            acc.has_configured_name = true;
        }
    } else if acc.model_name.is_empty() {
        acc.model_name = acc.model_id.clone();
    }
}

fn collect_report(
    sessions: &[SessionEvents<'_>],
    model_names: &HashMap<String, String>,
    model_costs: &HashMap<String, ModelCost>,
) -> UsageStatsReport {
    let today = Local::now().format("%Y-%m-%d").to_string();
    let mut model_display_ids: HashMap<String, String> = HashMap::new();
    let mut model_names_by_id: HashMap<String, String> = HashMap::new();
    let mut sorted_name_entries: Vec<(&String, &String)> = model_names.iter().collect();
    sorted_name_entries.sort_by(|left, right| left.0.cmp(right.0));
    for (key, value) in sorted_name_entries {
        let lower_key = key.trim().to_ascii_lowercase();
        if let Some((provider, model_id)) = lower_key.split_once('/') {
            let normalized = normalize_usage_model_id(provider, model_id);
            if !value.trim().is_empty() {
                model_names_by_id
                    .entry(normalized.clone())
                    .or_insert_with(|| value.trim().to_string());
            }
            model_display_ids
                .entry(normalized.clone())
                .or_insert(normalized);
        } else if !lower_key.is_empty() {
            if !value.trim().is_empty() {
                model_names_by_id
                    .entry(lower_key.clone())
                    .or_insert_with(|| value.trim().to_string());
            }
            model_display_ids
                .entry(lower_key.clone())
                .or_insert_with(|| key.trim().to_string());
        }
    }

    let mut daily_map: BTreeMap<String, DailyAcc> = BTreeMap::new();
    let mut model_daily_map: BTreeMap<(String, String), ModelAcc> = BTreeMap::new();
    let mut model_map: HashMap<String, ModelAcc> = HashMap::new();
    let mut counted_sessions: HashSet<String> = HashSet::new();
    let mut counted_usage_entries: HashSet<(String, String, String)> = HashSet::new();
    let mut breakdown = UsageTokenBreakdown::default();
    let mut total_tokens = 0u64;
    let mut total_input_tokens = 0u64;
    let mut total_output_tokens = 0u64;
    let mut total_cache_read_tokens = 0u64;
    let mut total_cache_write_tokens = 0u64;
    let mut total_cost_usd = 0.0f64;
    let mut total_unpriced_tokens = 0u64;
    let mut unpriced_models: HashSet<String> = HashSet::new();
    let mut total_turns = 0u32;

    for session in sessions {
        let session_id = &session.session_id;
        let lineage = &session.lineage;
        let mut ctx_user_w = 0u64;
        let mut ctx_injected_w = 0u64;
        let mut ctx_skill_w = 0u64;
        let mut ctx_tool_w = 0u64;
        for event in session.events {
            match event {
                UsageEvent::Compact { injected } => {
                    ctx_user_w = 0;
                    ctx_skill_w = 0;
                    ctx_tool_w = 0;
                    ctx_injected_w = *injected;
                }
                UsageEvent::Context {
                    user,
                    injected,
                    skill,
                    tool,
                } => {
                    ctx_user_w = ctx_user_w.saturating_add(*user);
                    ctx_injected_w = ctx_injected_w.saturating_add(*injected);
                    ctx_skill_w = ctx_skill_w.saturating_add(*skill);
                    ctx_tool_w = ctx_tool_w.saturating_add(*tool);
                }
                UsageEvent::Auxiliary {
                    id,
                    timestamp,
                    date,
                    provider,
                    model,
                    usage,
                    request_count,
                } => {
                    if !counted_usage_entries.insert((
                        lineage.clone(),
                        id.clone(),
                        timestamp.clone(),
                    )) {
                        continue;
                    }
                    let turn_total = usage.effective_total();
                    if turn_total == 0 {
                        continue;
                    }
                    let prompt_in = usage
                        .input
                        .saturating_add(usage.cache_read)
                        .saturating_add(usage.cache_write);
                    let out_tokens = turn_total.saturating_sub(prompt_in).max(usage.output);
                    let prompt_tokens = turn_total.saturating_sub(out_tokens);
                    let model_key = normalize_usage_model_id(provider, model);
                    let display_id = model_display_ids
                        .get(&model_key)
                        .cloned()
                        .unwrap_or_else(|| model_key.clone());
                    let lookup_key = format!(
                        "{}/{}",
                        provider.trim().to_ascii_lowercase(),
                        model.trim().to_ascii_lowercase()
                    );
                    let configured_name = model_names
                        .get(&lookup_key)
                        .or_else(|| model_names_by_id.get(&model_key))
                        .map(String::as_str);
                    let turn_cost = configured_turn_cost(model_costs, &lookup_key, model);
                    let turn_priced = turn_cost.is_some();
                    let turn_cost_usd = turn_cost
                        .map(|cost| {
                            calculate_cost_usd(
                                usage.input,
                                usage.output,
                                usage.cache_read,
                                usage.cache_write,
                                &cost,
                            )
                        })
                        .unwrap_or(0.0);
                    let request_count = (*request_count).max(1);

                    total_tokens = total_tokens.saturating_add(turn_total);
                    total_input_tokens = total_input_tokens.saturating_add(prompt_tokens);
                    total_output_tokens = total_output_tokens.saturating_add(out_tokens);
                    total_cache_read_tokens =
                        total_cache_read_tokens.saturating_add(usage.cache_read);
                    total_cache_write_tokens =
                        total_cache_write_tokens.saturating_add(usage.cache_write);
                    total_cost_usd += turn_cost_usd;
                    if !turn_priced {
                        total_unpriced_tokens = total_unpriced_tokens.saturating_add(turn_total);
                        unpriced_models.insert(model_key.clone());
                    }
                    total_turns = total_turns.saturating_add(request_count);
                    counted_sessions.insert(session_id.clone());
                    breakdown.injected_content =
                        breakdown.injected_content.saturating_add(prompt_tokens);
                    breakdown.model_reply = breakdown.model_reply.saturating_add(out_tokens);

                    let day = daily_map.entry(date.clone()).or_default();
                    day.total_tokens = day.total_tokens.saturating_add(turn_total);
                    day.input_tokens = day.input_tokens.saturating_add(prompt_tokens);
                    day.output_tokens = day.output_tokens.saturating_add(out_tokens);
                    day.cache_read_tokens = day.cache_read_tokens.saturating_add(usage.cache_read);
                    day.cost_usd += turn_cost_usd;
                    if !turn_priced {
                        day.unpriced_tokens = day.unpriced_tokens.saturating_add(turn_total);
                    }
                    day.turns = day.turns.saturating_add(request_count);
                    day.sessions.insert(session_id.clone());

                    let model_daily = model_daily_map
                        .entry((date.clone(), model_key.clone()))
                        .or_default();
                    update_model_meta(model_daily, &display_id, configured_name);
                    model_daily.total_tokens = model_daily.total_tokens.saturating_add(turn_total);
                    model_daily.cost_usd += turn_cost_usd;

                    let model_acc = model_map.entry(model_key).or_default();
                    update_model_meta(model_acc, &display_id, configured_name);
                    model_acc.total_tokens = model_acc.total_tokens.saturating_add(turn_total);
                    model_acc.input_tokens = model_acc.input_tokens.saturating_add(prompt_tokens);
                    model_acc.output_tokens = model_acc.output_tokens.saturating_add(out_tokens);
                    model_acc.cache_read_tokens =
                        model_acc.cache_read_tokens.saturating_add(usage.cache_read);
                    model_acc.cache_write_tokens = model_acc
                        .cache_write_tokens
                        .saturating_add(usage.cache_write);
                    model_acc.cost_usd += turn_cost_usd;
                    model_acc.turns = model_acc.turns.saturating_add(request_count);
                }
                UsageEvent::Assistant {
                    id,
                    timestamp,
                    date,
                    provider,
                    model,
                    usage,
                    thinking_w,
                    tool_call_w,
                    reply_w,
                } => {
                    if !counted_usage_entries.insert((
                        lineage.clone(),
                        id.clone(),
                        timestamp.clone(),
                    )) {
                        continue;
                    }
                    let turn_total = usage.effective_total();
                    if turn_total == 0 {
                        continue;
                    }
                    let prompt_in = usage
                        .input
                        .saturating_add(usage.cache_read)
                        .saturating_add(usage.cache_write);
                    let out_tokens = turn_total.saturating_sub(prompt_in).max(usage.output);
                    let prompt_tokens = turn_total.saturating_sub(out_tokens);

                    let in_parts = distribute_proportional(
                        prompt_tokens,
                        &[
                            3200,
                            11000,
                            ctx_user_w,
                            ctx_injected_w,
                            ctx_skill_w,
                            ctx_tool_w,
                        ],
                    );
                    breakdown.system_prompt = breakdown.system_prompt.saturating_add(in_parts[0]);
                    breakdown.tool_definitions =
                        breakdown.tool_definitions.saturating_add(in_parts[1]);
                    breakdown.user_messages = breakdown.user_messages.saturating_add(in_parts[2]);
                    breakdown.injected_content =
                        breakdown.injected_content.saturating_add(in_parts[3]);
                    breakdown.skill_injections =
                        breakdown.skill_injections.saturating_add(in_parts[4]);
                    breakdown.tool_calls = breakdown.tool_calls.saturating_add(in_parts[5]);

                    let out_parts = distribute_proportional(
                        out_tokens,
                        &[*thinking_w, *tool_call_w, (*reply_w).max(1)],
                    );
                    breakdown.model_thinking =
                        breakdown.model_thinking.saturating_add(out_parts[0]);
                    breakdown.tool_calls = breakdown.tool_calls.saturating_add(out_parts[1]);
                    breakdown.model_reply = breakdown.model_reply.saturating_add(out_parts[2]);

                    ctx_tool_w = ctx_tool_w.saturating_add(*tool_call_w);

                    let model_key = normalize_usage_model_id(provider, model);
                    let display_id = model_display_ids
                        .get(&model_key)
                        .cloned()
                        .unwrap_or_else(|| model_key.clone());
                    let lookup_key = format!(
                        "{}/{}",
                        provider.trim().to_ascii_lowercase(),
                        model.trim().to_ascii_lowercase()
                    );
                    let configured_name = model_names
                        .get(&lookup_key)
                        .or_else(|| model_names_by_id.get(&model_key))
                        .map(String::as_str);
                    let turn_cost = configured_turn_cost(model_costs, &lookup_key, model);
                    let turn_priced = turn_cost.is_some();
                    let turn_cost_usd = turn_cost
                        .map(|cost| {
                            calculate_cost_usd(
                                usage.input,
                                usage.output,
                                usage.cache_read,
                                usage.cache_write,
                                &cost,
                            )
                        })
                        .unwrap_or(0.0);

                    total_tokens = total_tokens.saturating_add(turn_total);
                    total_input_tokens = total_input_tokens.saturating_add(prompt_tokens);
                    total_output_tokens = total_output_tokens.saturating_add(out_tokens);
                    total_cache_read_tokens =
                        total_cache_read_tokens.saturating_add(usage.cache_read);
                    total_cache_write_tokens =
                        total_cache_write_tokens.saturating_add(usage.cache_write);
                    total_cost_usd += turn_cost_usd;
                    if !turn_priced {
                        total_unpriced_tokens = total_unpriced_tokens.saturating_add(turn_total);
                        unpriced_models.insert(model_key.clone());
                    }
                    total_turns = total_turns.saturating_add(1);
                    counted_sessions.insert(session_id.clone());

                    let day = daily_map.entry(date.clone()).or_default();
                    day.total_tokens = day.total_tokens.saturating_add(turn_total);
                    day.input_tokens = day.input_tokens.saturating_add(prompt_tokens);
                    day.output_tokens = day.output_tokens.saturating_add(out_tokens);
                    day.cache_read_tokens = day.cache_read_tokens.saturating_add(usage.cache_read);
                    day.cost_usd += turn_cost_usd;
                    if !turn_priced {
                        day.unpriced_tokens = day.unpriced_tokens.saturating_add(turn_total);
                    }
                    day.turns = day.turns.saturating_add(1);
                    day.sessions.insert(session_id.clone());

                    let model_daily = model_daily_map
                        .entry((date.clone(), model_key.clone()))
                        .or_default();
                    update_model_meta(model_daily, &display_id, configured_name);
                    model_daily.total_tokens = model_daily.total_tokens.saturating_add(turn_total);
                    model_daily.cost_usd += turn_cost_usd;

                    let model_acc = model_map.entry(model_key.clone()).or_default();
                    update_model_meta(model_acc, &display_id, configured_name);
                    model_acc.total_tokens = model_acc.total_tokens.saturating_add(turn_total);
                    model_acc.input_tokens = model_acc.input_tokens.saturating_add(prompt_tokens);
                    model_acc.output_tokens = model_acc.output_tokens.saturating_add(out_tokens);
                    model_acc.cache_read_tokens =
                        model_acc.cache_read_tokens.saturating_add(usage.cache_read);
                    model_acc.cache_write_tokens = model_acc
                        .cache_write_tokens
                        .saturating_add(usage.cache_write);
                    model_acc.cost_usd += turn_cost_usd;
                    model_acc.turns = model_acc.turns.saturating_add(1);
                }
            }
        }
    }

    let daily: Vec<UsageDailyPoint> = daily_map
        .into_iter()
        .map(|(date, acc)| UsageDailyPoint {
            date,
            total_tokens: acc.total_tokens,
            input_tokens: acc.input_tokens,
            output_tokens: acc.output_tokens,
            cache_read_tokens: acc.cache_read_tokens,
            cost_usd: acc.cost_usd,
            unpriced_tokens: acc.unpriced_tokens,
            sessions: acc.sessions.len() as u32,
            turns: acc.turns,
        })
        .collect();
    let model_daily: Vec<UsageModelDailyPoint> = model_daily_map
        .into_iter()
        .map(|((date, model_key), acc)| UsageModelDailyPoint {
            date,
            model_key,
            model_id: acc.model_id,
            model_name: acc.model_name,
            total_tokens: acc.total_tokens,
            cost_usd: acc.cost_usd,
        })
        .collect();
    let mut models: Vec<UsageModelSummary> = model_map
        .into_iter()
        .map(|(model_key, acc)| UsageModelSummary {
            model_key,
            model_id: acc.model_id,
            model_name: acc.model_name,
            total_tokens: acc.total_tokens,
            input_tokens: acc.input_tokens,
            output_tokens: acc.output_tokens,
            cache_read_tokens: acc.cache_read_tokens,
            cache_write_tokens: acc.cache_write_tokens,
            cost_usd: acc.cost_usd,
            turns: acc.turns,
        })
        .collect();
    models.sort_by_key(|model| std::cmp::Reverse(model.total_tokens));
    let active_days = daily.len() as u32;
    let mut unpriced_models: Vec<String> = unpriced_models.into_iter().collect();
    unpriced_models.sort();
    UsageStatsReport {
        today,
        total_tokens,
        total_input_tokens,
        total_output_tokens,
        total_cache_read_tokens,
        total_cache_write_tokens,
        total_cost_usd,
        unpriced_tokens: total_unpriced_tokens,
        unpriced_models,
        total_sessions: counted_sessions.len() as u32,
        total_turns,
        active_days,
        daily,
        model_daily,
        models,
        breakdown,
    }
}

fn load_cache_file(path: &Path) -> UsageCache {
    let Ok(bytes) = fs::read(path) else {
        return UsageCache::default();
    };
    let Ok(decoded) = zstd::stream::decode_all(&bytes[..]) else {
        return UsageCache::default();
    };
    let Ok(cache) = serde_json::from_slice::<UsageCache>(&decoded) else {
        return UsageCache::default();
    };
    if cache.version != CACHE_VERSION {
        return UsageCache::default();
    }
    cache
}

fn save_cache_file(path: &Path, cache: &UsageCache) -> Option<()> {
    let bytes = serde_json::to_vec(cache).ok()?;
    let compressed = zstd::stream::encode_all(&bytes[..], 1).ok()?;
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    crate::config::write_file_atomic_private(path, &compressed).ok()
}

fn report_cache_path(cache_path: &Path) -> PathBuf {
    let file_name = cache_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("usage-cache");
    let stem = file_name.strip_suffix(".json.zst").unwrap_or(file_name);
    cache_path.with_file_name(format!("{stem}.report.json"))
}

fn load_report_cache(path: &Path) -> Option<ReportCache> {
    let bytes = fs::read(path).ok()?;
    let parsed: ReportCache = serde_json::from_slice(&bytes).ok()?;
    if parsed.version != REPORT_CACHE_VERSION || parsed.app_version != env!("CARGO_PKG_VERSION") {
        return None;
    }
    Some(parsed)
}

fn save_report_cache(path: &Path, report_cache: &ReportCache) {
    if let Ok(bytes) = serde_json::to_vec(report_cache) {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = crate::config::write_file_atomic_private(path, &bytes);
    }
}

fn process_caches() -> &'static Mutex<HashMap<PathBuf, CacheState>> {
    static CACHES: OnceLock<Mutex<HashMap<PathBuf, CacheState>>> = OnceLock::new();
    CACHES.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Default)]
struct CacheState {
    cache: Option<UsageCache>,
    memo: Option<(u64, UsageStatsReport)>,
    snapshot: Option<BTreeMap<String, FileMeta>>,
}

fn hash_bytes(hash: &mut u64, bytes: &[u8]) {
    for byte in bytes {
        *hash ^= *byte as u64;
        *hash = hash.wrapping_mul(0x100000001b3);
    }
    *hash ^= 0xff;
    *hash = hash.wrapping_mul(0x100000001b3);
}

fn pricing_fingerprint(
    model_names: &HashMap<String, String>,
    model_costs: &HashMap<String, ModelCost>,
) -> u64 {
    let mut parts: Vec<String> = Vec::with_capacity(model_names.len() + model_costs.len());
    for (key, name) in model_names {
        parts.push(format!("n:{key}={name}"));
    }
    for (key, cost) in model_costs {
        parts.push(format!(
            "c:{key}={:?}",
            [cost.input, cost.output, cost.cache_read, cost.cache_write]
        ));
    }
    parts.sort();
    let mut hash = 0xcbf29ce484222325u64;
    for part in parts {
        hash_bytes(&mut hash, part.as_bytes());
    }
    hash_bytes(
        &mut hash,
        Local::now().format("%Y-%m-%d %:z").to_string().as_bytes(),
    );
    hash
}

pub(super) fn collect_cached(
    sessions_root: &Path,
    cache_path: &Path,
    model_names: &HashMap<String, String>,
    model_costs: &HashMap<String, ModelCost>,
) -> AppResult<UsageStatsReport> {
    let fingerprint = pricing_fingerprint(model_names, model_costs);
    let report_path = report_cache_path(cache_path);
    let root_key = sessions_root.to_string_lossy().into_owned();
    let mut caches = process_caches()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let state = caches.entry(cache_path.to_path_buf()).or_default();
    let discovered = scan_sessions(sessions_root);
    let snapshot = snapshot_of(&discovered);
    let snapshot_matches = state.snapshot.as_ref() == Some(&snapshot);
    if snapshot_matches {
        if let Some((memo_fingerprint, report)) = &state.memo {
            if *memo_fingerprint == fingerprint {
                return Ok(report.clone());
            }
        }
    }
    if !snapshot_matches {
        if let Some(report_cache) = load_report_cache(&report_path) {
            if report_cache.sessions_root == root_key
                && report_cache.pricing_fingerprint == fingerprint
                && report_cache.files == snapshot
            {
                state.snapshot = Some(snapshot);
                state.memo = Some((fingerprint, report_cache.report.clone()));
                return Ok(report_cache.report);
            }
        }
    }
    if state.cache.is_none() {
        state.cache = Some(load_cache_file(cache_path));
    }
    let report = {
        let cache = state.cache.as_mut().expect("usage cache loaded");
        let dirty = refresh_cache(&discovered, cache);
        let views = build_session_views(cache);
        let report = collect_report(&views, model_names, model_costs);
        drop(views);
        if dirty {
            save_cache_file(cache_path, cache);
        }
        report
    };
    save_report_cache(
        &report_path,
        &ReportCache {
            version: REPORT_CACHE_VERSION,
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            sessions_root: root_key,
            pricing_fingerprint: fingerprint,
            files: snapshot.clone(),
            report: report.clone(),
        },
    );
    state.snapshot = Some(snapshot);
    state.memo = Some((fingerprint, report.clone()));
    Ok(report)
}

pub(super) fn collect_fresh(
    sessions_root: &Path,
    model_names: &HashMap<String, String>,
    model_costs: &HashMap<String, ModelCost>,
) -> AppResult<UsageStatsReport> {
    let discovered = scan_sessions(sessions_root);
    let mut cache = UsageCache {
        version: CACHE_VERSION,
        files: HashMap::new(),
    };
    refresh_cache(&discovered, &mut cache);
    let views = build_session_views(&cache);
    Ok(collect_report(&views, model_names, model_costs))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::usage::collect_usage_stats_from_dir_with_costs;
    use std::io::Write;

    fn write_jsonl(path: &Path, lines: &[serde_json::Value]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(
            path,
            lines
                .iter()
                .map(serde_json::Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();
    }

    fn header(id: &str, parent: Option<&Path>, origin: Option<&str>) -> serde_json::Value {
        let mut value = serde_json::json!({
            "type": "session",
            "version": 3,
            "id": id,
            "timestamp": "2026-12-10T10:00:00Z",
            "cwd": "E:/PRAgent"
        });
        if let Some(parent) = parent {
            value["parentSession"] = serde_json::json!(parent.to_string_lossy());
        }
        if let Some(origin) = origin {
            value["origin"] = serde_json::json!(origin);
        }
        value
    }

    fn assistant_line(
        id: &str,
        timestamp: &str,
        input: u64,
        output: u64,
        total: u64,
    ) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "parentId": null,
            "timestamp": timestamp,
            "type": "message",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": "thinking body"},
                    {"type": "text", "text": "reply body"},
                    {"type": "toolCall", "id": "call-1", "name": "bash", "arguments": {"command": "ls"}}
                ],
                "api": "openai-completions",
                "provider": "provider",
                "model": "model",
                "usage": {
                    "input": input,
                    "output": output,
                    "cacheRead": 0,
                    "cacheWrite": 0,
                    "totalTokens": total
                },
                "timestamp": 1765360860000i64
            }
        })
    }

    #[test]
    fn cached_report_matches_fresh_and_updates_after_append_rewrite_and_delete() {
        let base =
            std::env::temp_dir().join(format!("pragent-usage-index-{}", uuid::Uuid::new_v4()));
        let sessions = base.join("sessions");
        let cache_path = base.join("usage-cache.json.zst");
        let file = sessions.join("--repo--").join("s1.jsonl");
        let image_data = "A".repeat(64 * 1024);
        let lines = [
            header("s1", None, None),
            serde_json::json!({
                "id": "u1", "parentId": null, "timestamp": "2026-12-10T10:00:01Z", "type": "message",
                "message": {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "<skill>skill body</skill> check AGENTS.md"},
                        {"type": "image", "data": image_data, "mimeType": "image/png"}
                    ],
                    "timestamp": 1
                }
            }),
            serde_json::json!({
                "id": "t1", "parentId": "u1", "timestamp": "2026-12-10T10:00:02Z", "type": "message",
                "message": {
                    "role": "toolResult", "toolName": "read", "toolCallId": "call-1",
                    "content": [{"type": "text", "text": "SKILL.md loaded"}],
                    "isError": false, "timestamp": 2
                }
            }),
            serde_json::json!({
                "id": "b1", "parentId": "t1", "timestamp": "2026-12-10T10:00:03Z", "type": "bash_execution",
                "command": "echo hi", "output": "hi", "exitCode": 0, "cancelled": false,
                "truncated": false, "excludeFromContext": false
            }),
            assistant_line("a1", "2026-12-10T10:00:04Z", 1000, 200, 1200),
            serde_json::json!({
                "id": "aux1", "parentId": "a1", "timestamp": "2026-12-10T10:00:05Z",
                "type": "auxiliary_usage", "kind": "auto_title", "provider": "provider",
                "model": "model",
                "usage": {"input": 100, "output": 50, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 150},
                "requestCount": 2
            }),
            serde_json::json!({
                "id": "br1", "parentId": "aux1", "timestamp": "2026-12-10T10:00:06Z",
                "type": "branch_summary", "fromId": "a1", "summary": "branch context"
            }),
            serde_json::json!({
                "id": "c1", "parentId": "br1", "timestamp": "2026-12-10T10:00:07Z",
                "type": "compaction", "summary": "compacted context", "firstKeptEntryId": "a1",
                "tokensBefore": 1200
            }),
            assistant_line("a2", "2026-12-10T10:00:08Z", 2000, 300, 2300),
        ];
        write_jsonl(&file, &lines);
        let names = HashMap::new();
        let costs = HashMap::new();

        let fresh = collect_usage_stats_from_dir_with_costs(&sessions, &names, &costs).unwrap();
        let cached = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh).unwrap(),
            serde_json::to_value(&cached).unwrap()
        );
        assert_eq!(cached.total_tokens, 3650);
        assert_eq!(cached.total_turns, 4);
        assert!(cache_path.exists());

        // Simulate a restart: the small report snapshot answers without loading events.
        let report_path = report_cache_path(&cache_path);
        assert!(report_path.exists());
        process_caches().lock().unwrap().remove(&cache_path);
        let reloaded = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh).unwrap(),
            serde_json::to_value(&reloaded).unwrap()
        );

        // Without the report snapshot, the compressed event cache must reload from disk.
        fs::remove_file(&report_path).unwrap();
        process_caches().lock().unwrap().remove(&cache_path);
        let reloaded_events = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh).unwrap(),
            serde_json::to_value(&reloaded_events).unwrap()
        );
        assert!(report_path.exists());

        // Append a partially written line: it must not count until completed.
        let appended = assistant_line("a3", "2026-12-10T10:00:09Z", 700, 300, 1000);
        let serialized = appended.to_string();
        let split = serialized.len() / 2;
        {
            let mut handle = fs::OpenOptions::new().append(true).open(&file).unwrap();
            write!(handle, "\n{}", &serialized[..split]).unwrap();
        }
        let fresh_partial =
            collect_usage_stats_from_dir_with_costs(&sessions, &names, &costs).unwrap();
        let cached_partial = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh_partial).unwrap(),
            serde_json::to_value(&cached_partial).unwrap()
        );
        assert_eq!(cached_partial.total_turns, 4);

        {
            let mut handle = fs::OpenOptions::new().append(true).open(&file).unwrap();
            write!(handle, "{}\n", &serialized[split..]).unwrap();
        }
        let fresh_complete =
            collect_usage_stats_from_dir_with_costs(&sessions, &names, &costs).unwrap();
        let cached_complete = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh_complete).unwrap(),
            serde_json::to_value(&cached_complete).unwrap()
        );
        assert_eq!(cached_complete.total_turns, 5);
        assert_eq!(cached_complete.total_tokens, 4650);

        // Rewrite the file with different content (same path, new size/mtime).
        let rewritten = [
            header("s1", None, None),
            assistant_line("a9", "2026-12-11T10:00:00Z", 5000, 500, 5500),
        ];
        write_jsonl(&file, &rewritten);
        let fresh_rewrite =
            collect_usage_stats_from_dir_with_costs(&sessions, &names, &costs).unwrap();
        let cached_rewrite = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh_rewrite).unwrap(),
            serde_json::to_value(&cached_rewrite).unwrap()
        );
        assert_eq!(cached_rewrite.total_tokens, 5500);
        assert_eq!(cached_rewrite.total_turns, 1);

        // Deleting the session must remove it from the cached report.
        fs::remove_file(&file).unwrap();
        let fresh_deleted =
            collect_usage_stats_from_dir_with_costs(&sessions, &names, &costs).unwrap();
        let cached_deleted = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh_deleted).unwrap(),
            serde_json::to_value(&cached_deleted).unwrap()
        );
        assert_eq!(cached_deleted.total_tokens, 0);
        assert_eq!(cached_deleted.total_sessions, 0);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cached_subagent_reports_skip_inherited_prefixes_in_all_descriptor_layouts() {
        let base =
            std::env::temp_dir().join(format!("pragent-usage-subagent-{}", uuid::Uuid::new_v4()));
        let sessions = base.join("sessions");
        let cache_path = base.join("usage-cache.json.zst");
        let workspace = sessions.join("--repo--");
        let parent = workspace.join("parent.jsonl");
        let inherited_one = assistant_line("p1", "2026-12-10T10:00:01Z", 100, 50, 150);
        let inherited_two = assistant_line("p2", "2026-12-10T10:00:02Z", 200, 50, 250);
        write_jsonl(
            &parent,
            &[
                header("parent", None, None),
                inherited_one.clone(),
                inherited_two.clone(),
            ],
        );

        // Clean fork: descriptor sits exactly after the inherited entries.
        let clean_fork = workspace.join("subagents").join("clean.jsonl");
        write_jsonl(
            &clean_fork,
            &[
                header("clean", Some(&parent), Some("subagent")),
                inherited_one.clone(),
                inherited_two.clone(),
                serde_json::json!({
                    "id": "d-clean", "parentId": "p2", "timestamp": "2026-12-10T10:01:00Z",
                    "type": "subagent_descriptor", "mode": "fork", "label": "helper",
                    "agentProvider": "provider", "agentModel": "model",
                    "thinkingLevel": "off", "inheritedEntryCount": 2
                }),
                assistant_line("c-clean", "2026-12-10T10:01:01Z", 300, 100, 400),
            ],
        );

        // Spawn: descriptor comes first with zero inherited entries.
        let spawn = workspace.join("subagents").join("spawn.jsonl");
        write_jsonl(
            &spawn,
            &[
                header("spawn", Some(&parent), Some("subagent")),
                serde_json::json!({
                    "id": "d-spawn", "parentId": null, "timestamp": "2026-12-10T10:02:00Z",
                    "type": "subagent_descriptor", "mode": "spawn", "label": "worker",
                    "agentProvider": "provider", "agentModel": "model",
                    "thinkingLevel": "off", "inheritedEntryCount": 0
                }),
                assistant_line("c-spawn", "2026-12-10T10:02:01Z", 500, 100, 600),
            ],
        );

        // Descriptor count does not match the physical line count (a malformed line in the
        // prefix): fall back to skipping the declared number of valid entries.
        let fallback = workspace.join("subagents").join("fallback.jsonl");
        let fallback_lines = [
            header("fallback", Some(&parent), Some("subagent")),
            inherited_one.clone(),
            serde_json::json!({"broken": true}),
            inherited_two.clone(),
            serde_json::json!({
                "id": "d-fallback", "parentId": "p2", "timestamp": "2026-12-10T10:03:00Z",
                "type": "subagent_descriptor", "mode": "fork", "label": "fallback",
                "agentProvider": "provider", "agentModel": "model",
                "thinkingLevel": "off", "inheritedEntryCount": 2
            }),
            assistant_line("c-fallback", "2026-12-10T10:03:01Z", 700, 100, 800),
        ];
        write_jsonl(&fallback, &fallback_lines);

        let names = HashMap::new();
        let costs = HashMap::new();
        let fresh = collect_usage_stats_from_dir_with_costs(&sessions, &names, &costs).unwrap();
        let cached = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh).unwrap(),
            serde_json::to_value(&cached).unwrap()
        );
        // Parent 400 + clean child 400 + spawn child 600 + fallback child 800.
        assert_eq!(cached.total_tokens, 2200);
        assert_eq!(cached.total_turns, 5);
        assert_eq!(cached.total_sessions, 4);

        // Appending to a subagent file after the descriptor must be parsed incrementally.
        let extra = assistant_line("c-clean-2", "2026-12-10T10:01:02Z", 100, 0, 100);
        {
            let mut handle = fs::OpenOptions::new()
                .append(true)
                .open(&clean_fork)
                .unwrap();
            write!(handle, "\n{}\n", extra).unwrap();
        }
        let fresh_appended =
            collect_usage_stats_from_dir_with_costs(&sessions, &names, &costs).unwrap();
        let cached_appended = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh_appended).unwrap(),
            serde_json::to_value(&cached_appended).unwrap()
        );
        assert_eq!(cached_appended.total_tokens, 2300);
        assert_eq!(cached_appended.total_turns, 6);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cached_report_reparses_when_append_extends_unterminated_last_line() {
        let base =
            std::env::temp_dir().join(format!("pragent-usage-glue-{}", uuid::Uuid::new_v4()));
        let sessions = base.join("sessions");
        let cache_path = base.join("usage-cache.json.zst");
        let file = sessions.join("--repo--").join("glue.jsonl");
        write_jsonl(
            &file,
            &[
                header("glue", None, None),
                assistant_line("a1", "2026-12-10T10:00:01Z", 100, 0, 100),
            ],
        );

        let names = HashMap::new();
        let costs = HashMap::new();
        let cached_initial = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(cached_initial.total_tokens, 100);

        // Appending without a newline extends the previous last line: the cached prefix is no
        // longer a valid line boundary, so the file must be reparsed in full.
        let second = assistant_line("a2", "2026-12-10T10:00:02Z", 200, 0, 100);
        {
            let mut handle = fs::OpenOptions::new().append(true).open(&file).unwrap();
            write!(handle, "{}", second).unwrap();
        }
        let fresh = collect_usage_stats_from_dir_with_costs(&sessions, &names, &costs).unwrap();
        let cached = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh).unwrap(),
            serde_json::to_value(&cached).unwrap()
        );
        assert_eq!(cached.total_tokens, 0);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cached_subagent_fallback_skips_legacy_duplicate_id_entries() {
        let base =
            std::env::temp_dir().join(format!("pragent-usage-legacy-{}", uuid::Uuid::new_v4()));
        let sessions = base.join("sessions");
        let cache_path = base.join("usage-cache.json.zst");
        let file = sessions
            .join("--repo--")
            .join("subagents")
            .join("legacy.jsonl");
        let lines = [
            header("legacy-child", None, Some("subagent")).to_string(),
            r#"{"broken":true}"#.to_string(),
            assistant_line("p1", "2026-12-10T10:00:01Z", 100, 0, 100).to_string(),
            r#"{"id":"legacy-1","parentId":"p1","timestamp":"2026-12-10T10:00:02Z","type":"timeline_failure","id":"report-1","message":"boom"}"#.to_string(),
            r#"{"id":"legacy-2","parentId":"legacy-1","timestamp":"2026-12-10T10:00:03Z","type":"timeline_failure","id":"report-2","message":"boom again"}"#.to_string(),
            serde_json::json!({
                "id": "d-legacy", "parentId": "legacy-2", "timestamp": "2026-12-10T10:00:04Z",
                "type": "subagent_descriptor", "mode": "fork", "label": "legacy",
                "agentProvider": "provider", "agentModel": "model",
                "thinkingLevel": "off", "inheritedEntryCount": 3
            })
            .to_string(),
            assistant_line("c-legacy", "2026-12-10T10:00:05Z", 300, 100, 400).to_string(),
        ];
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, lines.join("\n")).unwrap();

        let names = HashMap::new();
        let costs = HashMap::new();
        let fresh = collect_usage_stats_from_dir_with_costs(&sessions, &names, &costs).unwrap();
        let cached = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh).unwrap(),
            serde_json::to_value(&cached).unwrap()
        );
        assert_eq!(cached.total_tokens, 400);
        assert_eq!(cached.total_turns, 1);
        assert_eq!(cached.total_sessions, 1);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cached_report_accepts_legacy_snake_case_request_count() {
        let base =
            std::env::temp_dir().join(format!("pragent-usage-alias-{}", uuid::Uuid::new_v4()));
        let sessions = base.join("sessions");
        let cache_path = base.join("usage-cache.json.zst");
        let file = sessions.join("--repo--").join("alias.jsonl");
        write_jsonl(
            &file,
            &[
                header("alias", None, None),
                serde_json::json!({
                    "id": "aux-legacy", "parentId": null, "timestamp": "2026-12-10T10:00:01Z",
                    "type": "auxiliary_usage", "kind": "auto_title", "provider": "provider",
                    "model": "model",
                    "usage": {"input": 100, "output": 20, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 120},
                    "request_count": 4
                }),
            ],
        );
        let names = HashMap::new();
        let costs = HashMap::new();
        let fresh = collect_usage_stats_from_dir_with_costs(&sessions, &names, &costs).unwrap();
        let cached = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh).unwrap(),
            serde_json::to_value(&cached).unwrap()
        );
        assert_eq!(cached.total_turns, 4);
        assert_eq!(cached.total_tokens, 120);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn report_snapshot_from_another_app_version_is_ignored() {
        let base =
            std::env::temp_dir().join(format!("pragent-usage-version-{}", uuid::Uuid::new_v4()));
        let sessions = base.join("sessions");
        let cache_path = base.join("usage-cache.json.zst");
        let file = sessions.join("--repo--").join("version.jsonl");
        write_jsonl(
            &file,
            &[
                header("version", None, None),
                assistant_line("a1", "2026-12-10T10:00:01Z", 100, 0, 100),
            ],
        );
        let names = HashMap::new();
        let costs = HashMap::new();
        let initial = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(initial.total_tokens, 100);

        let report_path = report_cache_path(&cache_path);
        let mut stale = load_report_cache(&report_path).expect("report snapshot");
        stale.app_version = "0.0.0".to_string();
        stale.report.total_tokens = 999_999;
        save_report_cache(&report_path, &stale);
        assert!(load_report_cache(&report_path).is_none());
        process_caches().lock().unwrap().remove(&cache_path);

        let recomputed = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(recomputed.total_tokens, 100);
        let rewritten = load_report_cache(&report_path).expect("rewritten report snapshot");
        assert_eq!(rewritten.app_version, env!("CARGO_PKG_VERSION"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn cached_report_rebuilds_costs_when_pricing_changes() {
        let base =
            std::env::temp_dir().join(format!("pragent-usage-pricing-{}", uuid::Uuid::new_v4()));
        let sessions = base.join("sessions");
        let cache_path = base.join("usage-cache.json.zst");
        let file = sessions.join("--repo--").join("pricing.jsonl");
        let mut line = assistant_line("a1", "2026-12-10T10:00:00Z", 1_000_000, 0, 1_000_000);
        line["message"]["provider"] = serde_json::json!("relay");
        line["message"]["model"] = serde_json::json!("custom-model");
        write_jsonl(&file, &[header("pricing", None, None), line]);

        let names = HashMap::new();
        let unpriced = collect_cached(&sessions, &cache_path, &names, &HashMap::new()).unwrap();
        assert_eq!(unpriced.total_tokens, 1_000_000);
        assert_eq!(unpriced.unpriced_tokens, 1_000_000);
        assert_eq!(unpriced.total_cost_usd, 0.0);
        assert!(report_cache_path(&cache_path).exists());

        // Simulate a restart with new prices: the persisted report snapshot has the old
        // pricing fingerprint and must be rebuilt from the event cache.
        process_caches().lock().unwrap().remove(&cache_path);
        let mut costs = HashMap::new();
        costs.insert(
            "relay/custom-model".to_string(),
            ModelCost {
                input: Some(2.0),
                output: None,
                cache_read: None,
                cache_write: None,
            },
        );
        let priced = collect_cached(&sessions, &cache_path, &names, &costs).unwrap();
        assert_eq!(priced.total_tokens, 1_000_000);
        assert_eq!(priced.unpriced_tokens, 0);
        assert!((priced.total_cost_usd - 2.0).abs() < 1e-9);
        let fresh = collect_usage_stats_from_dir_with_costs(&sessions, &names, &costs).unwrap();
        assert_eq!(
            serde_json::to_value(&fresh).unwrap(),
            serde_json::to_value(&priced).unwrap()
        );

        let _ = fs::remove_dir_all(&base);
    }
}
