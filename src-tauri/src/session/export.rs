use std::fmt::Write as _;
use std::path::Path;

use crate::config::settings::PiSettings;
use crate::error::{AppError, AppResult};
use crate::llm::{AgentMessage, AssistantContentPart, ToolResultContentPart, UserContentPart};
use crate::session::manager::SessionManager;
use crate::session::schema::DisplayEntry;

/// Exports the active branch of a session into a self-contained static HTML document.
pub fn export_session_to_html(mgr: &SessionManager, out_path: &Path) -> AppResult<()> {
    export_session_to_html_with_settings(mgr, out_path, &PiSettings::default(), 128_000)
}

pub fn export_session_to_html_with_settings(
    mgr: &SessionManager,
    out_path: &Path,
    settings: &PiSettings,
    context_window: u32,
) -> AppResult<()> {
    let loaded = mgr.to_loaded_state(settings, context_window);
    let title = loaded.name.clone().unwrap_or_else(|| {
        format!(
            "PRAgent Session {}",
            &loaded.session_id[..8.min(loaded.session_id.len())]
        )
    });

    let mut body = String::new();
    for entry in &loaded.linear_entries {
        match entry {
            DisplayEntry::Message {
                timestamp,
                label,
                message,
                source,
                ..
            } => render_message_html(
                &mut body,
                timestamp,
                label.as_deref(),
                message,
                source.as_deref(),
            ),
            DisplayEntry::BashExecution {
                timestamp,
                command,
                output,
                exit_code,
                cancelled,
                truncated,
                exclude_from_context,
                ..
            } => {
                let prefix = if *exclude_from_context { "!!" } else { "!" };
                let badge = if *cancelled {
                    "cancelled".to_string()
                } else if let Some(c) = exit_code {
                    format!("exit {c}")
                } else {
                    "done".to_string()
                };
                let ctx_note = if *exclude_from_context {
                    " · excluded from context"
                } else {
                    ""
                };
                let trunc_note = if *truncated { " · truncated" } else { "" };
                let _ = writeln!(
                    body,
                    r#"<section class="entry bash">
  <div class="meta"><span class="role">SHELL ({badge}{ctx_note}{trunc_note})</span><span class="time">{ts}</span></div>
  <pre class="cmd">{prefix} {cmd}</pre>
  <pre class="out">{out}</pre>
</section>"#,
                    ts = escape_html(timestamp),
                    cmd = escape_html(command),
                    out = escape_html(output)
                );
            }
            DisplayEntry::Compaction {
                timestamp,
                summary,
                tokens_before,
                read_files,
                modified_files,
                ..
            } => {
                let files_html = format_file_lists(read_files, modified_files);
                let _ = writeln!(
                    body,
                    r#"<section class="entry compaction">
  <div class="meta"><span class="role">COMPACTION ({tokens_before} tokens compacted)</span><span class="time">{ts}</span></div>
  <pre class="md">{summary}</pre>
  {files_html}
</section>"#,
                    ts = escape_html(timestamp),
                    summary = escape_html(summary)
                );
            }
            DisplayEntry::BranchSummary {
                timestamp, summary, ..
            } => {
                let _ = writeln!(
                    body,
                    r#"<section class="entry compaction">
  <div class="meta"><span class="role">BRANCH SUMMARY</span><span class="time">{ts}</span></div>
  <pre class="md">{summary}</pre>
</section>"#,
                    ts = escape_html(timestamp),
                    summary = escape_html(summary)
                );
            }
        }
    }

    let model_str = if !loaded.active_provider.is_empty() && !loaded.active_model_id.is_empty() {
        format!("{}/{}", loaded.active_provider, loaded.active_model_id)
    } else {
        "—".to_string()
    };

    let html = format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="pragent">
<title>{title}</title>
<style>
  :root {{
    color-scheme: light dark;
    --bg: #fafafa;
    --card: #ffffff;
    --border: #e4e4e7;
    --text: #18181b;
    --muted: #71717a;
    --accent: #2563eb;
    --code-bg: #f4f4f5;
    --err-bg: #fef2f2;
    --err-text: #b91c1c;
  }}
  @media (prefers-color-scheme: dark) {{
    :root {{
      --bg: #0f1115;
      --card: #16181e;
      --border: #27272a;
      --text: #f4f4f5;
      --muted: #a1a1aa;
      --accent: #60a5fa;
      --code-bg: #1e2028;
      --err-bg: #3b1214;
      --err-text: #fca5a5;
    }}
  }}
  body {{
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--text);
    margin: 0;
    padding: 24px 16px 64px;
    line-height: 1.55;
  }}
  main {{ max-width: 920px; margin: 0 auto; }}
  header {{
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px 20px;
    margin-bottom: 20px;
  }}
  header h1 {{ margin: 0 0 8px; font-size: 18px; }}
  .stats {{ font-size: 12px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 12px; }}
  .entry {{
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 16px;
    margin-bottom: 12px;
  }}
  .entry.user {{ border-left: 3px solid var(--accent); }}
  .entry.bash {{ border-left: 3px solid #f59e0b; }}
  .entry.compaction {{ border-left: 3px solid #10b981; }}
  .entry.tool-error {{ background: var(--err-bg); color: var(--err-text); }}
  .meta {{ display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); margin-bottom: 8px; gap: 8px; }}
  .role {{ font-weight: 600; color: var(--text); }}
  pre {{
    margin: 6px 0 0;
    padding: 10px 12px;
    background: var(--code-bg);
    border-radius: 8px;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
  }}
  pre.md {{ background: transparent; padding: 0; font-family: inherit; font-size: 14px; }}
  details {{ margin-top: 8px; }}
  summary {{ cursor: pointer; font-size: 12px; color: var(--muted); font-weight: 500; }}
  .badge {{ display: inline-block; font-size: 11px; padding: 1px 6px; border-radius: 999px; background: var(--code-bg); margin-left: 6px; }}
  .files {{ margin-top: 8px; font-size: 12px; color: var(--muted); }}
</style>
</head>
<body>
<main>
  <header>
    <h1>{title}</h1>
    <div class="stats">
      <span>Workspace: {cwd}</span>
      <span>Model: {model}</span>
      <span>Thinking: {thinking}</span>
      <span>Tokens ≈ {tokens}</span>
      <span>Compactions: {compactions}</span>
      <span>Entries: {count}</span>
    </div>
  </header>
  {body}
</main>
</body>
</html>
"#,
        title = escape_html(&title),
        cwd = escape_html(&loaded.cwd),
        model = escape_html(&model_str),
        thinking = escape_html(loaded.thinking_level.as_str()),
        tokens = loaded.context_stats.estimated_tokens,
        compactions = loaded.context_stats.compaction_count,
        count = loaded.linear_entries.len(),
        body = body,
    );

    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if out_path.exists() && !was_generated_by_pragent(out_path)? {
        return Err(AppError::InvalidArg(
            "Refusing to overwrite an existing file that was not generated by PRAgent".to_string(),
        ));
    }
    std::fs::write(out_path, html)?;
    Ok(())
}

/// Overwrite is only allowed onto a file this exporter wrote before (identified by the
/// generator meta tag), so a wrong `out_path` cannot clobber an unrelated document.
fn was_generated_by_pragent(path: &Path) -> AppResult<bool> {
    use std::io::Read;
    let file = std::fs::File::open(path)?;
    let mut head = Vec::new();
    file.take(2048).read_to_end(&mut head)?;
    let head = String::from_utf8_lossy(&head);
    Ok(head.contains(r#"<meta name="generator" content="pragent">"#))
}

fn render_message_html(
    body: &mut String,
    timestamp: &str,
    label: Option<&str>,
    message: &AgentMessage,
    source: Option<&crate::session::schema::MessageSource>,
) {
    let label_badge = label
        .map(|l| format!(r#"<span class="badge">{}</span>"#, escape_html(l)))
        .unwrap_or_default();
    let source_badge = match source {
        Some(crate::session::schema::MessageSource::AgentMessage { sender_name, .. }) => {
            format!(
                r#"<span class="badge">AGENT: {}</span>"#,
                escape_html(sender_name)
            )
        }
        Some(crate::session::schema::MessageSource::SubagentSettled { sender_name, .. }) => {
            format!(
                r#"<span class="badge">SUBAGENT: {}</span>"#,
                escape_html(sender_name)
            )
        }
        None => String::new(),
    };
    match message {
        AgentMessage::User { content, .. } => {
            let mut txt = String::new();
            let mut image_count = 0usize;
            for part in content {
                match part {
                    UserContentPart::Text { text } => {
                        if !txt.is_empty() {
                            txt.push('\n');
                        }
                        txt.push_str(text);
                    }
                    UserContentPart::Image { .. } => image_count += 1,
                }
            }
            let img_note = if image_count > 0 {
                format!(r#"<span class="badge">{image_count} image(s)</span>"#)
            } else {
                String::new()
            };
            let _ = writeln!(
                body,
                r#"<section class="entry user">
  <div class="meta"><span class="role">USER{source_badge}{label_badge}{img_note}</span><span class="time">{ts}</span></div>
  <pre class="md">{text}</pre>
</section>"#,
                ts = escape_html(timestamp),
                text = escape_html(&txt)
            );
        }
        AgentMessage::Assistant { content, usage, .. } => {
            let usage_note = usage
                .as_ref()
                .map(|u| format!(" · in {} / out {}", u.input, u.output))
                .unwrap_or_default();
            let mut inner = String::new();
            for part in content {
                match part {
                    AssistantContentPart::Thinking { thinking, .. } => {
                        let _ = writeln!(
                            inner,
                            "<details><summary>Thinking</summary><pre>{}</pre></details>",
                            escape_html(thinking)
                        );
                    }
                    AssistantContentPart::Text { text } => {
                        let _ = writeln!(inner, r#"<pre class="md">{}</pre>"#, escape_html(text));
                    }
                    AssistantContentPart::ToolCall {
                        name, arguments, ..
                    } => {
                        let pretty = serde_json::to_string_pretty(arguments)
                            .unwrap_or_else(|_| arguments.to_string());
                        let _ = writeln!(
                            inner,
                            "<details><summary>Tool: {}</summary><pre>{}</pre></details>",
                            escape_html(name),
                            escape_html(&pretty)
                        );
                    }
                }
            }
            let _ = writeln!(
                body,
                r#"<section class="entry assistant">
  <div class="meta"><span class="role">ASSISTANT{label_badge}{usage_note}</span><span class="time">{ts}</span></div>
  {inner}
</section>"#,
                ts = escape_html(timestamp),
            );
        }
        AgentMessage::ToolResult {
            tool_name,
            content,
            is_error,
            ..
        } => {
            let err_cls = if *is_error { " tool-error" } else { "" };
            let status = if *is_error { "ERROR" } else { "OK" };
            let txt: String = content
                .iter()
                .map(|p| match p {
                    ToolResultContentPart::Text { text } => text.as_str(),
                    ToolResultContentPart::Image { mime_type, .. } => mime_type.as_str(),
                })
                .collect::<Vec<_>>()
                .join("\n");
            let _ = writeln!(
                body,
                r#"<section class="entry{err_cls}">
  <details>
    <summary>Tool Result: {name} ({status}) · {ts}</summary>
    <pre>{txt}</pre>
  </details>
</section>"#,
                name = escape_html(tool_name),
                ts = escape_html(timestamp),
                txt = escape_html(&txt)
            );
        }
    }
}

fn format_file_lists(read_files: &[String], modified_files: &[String]) -> String {
    let mut parts = Vec::new();
    if !read_files.is_empty() {
        parts.push(format!(
            "Read: {}",
            read_files
                .iter()
                .map(|s| escape_html(s))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if !modified_files.is_empty() {
        parts.push(format!(
            "Modified: {}",
            modified_files
                .iter()
                .map(|s| escape_html(s))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!(r#"<div class="files">{}</div>"#, parts.join("<br>"))
    }
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn export_refuses_to_clobber_foreign_html_but_rewrites_own() {
        let dir = std::env::temp_dir().join(format!("pragent_export_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("session.html");
        std::fs::write(
            &out,
            "<!doctype html><html><head><title>mine</title></head></html>",
        )
        .unwrap();

        let mgr = SessionManager::create_in_memory(
            dir.as_path(),
            "",
            "",
            crate::config::settings::ThinkingLevel::Off,
            None,
        )
        .unwrap();
        let err = export_session_to_html(&mgr, &out).unwrap_err();
        assert!(err.to_string().contains("Refusing to overwrite"));

        // A file we generated carries the marker and may be overwritten again.
        std::fs::remove_file(&out).unwrap();
        export_session_to_html(&mgr, &out).unwrap();
        export_session_to_html(&mgr, &out).unwrap();
        assert!(std::fs::read_to_string(&out)
            .unwrap()
            .contains(r#"<meta name="generator" content="pragent">"#));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
