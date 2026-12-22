use std::backtrace::Backtrace;
use std::borrow::Cow;
use std::fs::{File, OpenOptions};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, OnceLock};

use chrono::Local;

use crate::config::paths::PiPaths;

const MAX_LOG_BYTES: usize = 10 * 1024 * 1024;
const RESET_NOTICE: &[u8] = b"[log] size limit reached; previous records discarded\n";

/// 同时覆盖 HTTP 错误、格式化日志中的请求头、配置字段和常见裸密钥。
pub(crate) fn redact_credentials(text: &str) -> Cow<'_, str> {
    static SECRETS: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r#"(?ix)
            ( \bbearer\s+
              | (?:\b|_)(?:api[-_\x20]?key|(?:access|refresh|id)?[-_]?token|client[-_]?secret|authorization)
                (?:\\?["'])?\s*[:=]\s*(?:(?:bearer|basic)\s+)?
              | [?&]key= )
            (?: "(?:[^"\\\r\n]|\\.)*"? | '[^'\r\n]*'? | \\"[^\r\n]*?(?:\\"|$|[\r\n]) | [^\s,;&"'\]}]+ )
            | \b(?:sk-[a-z0-9_-]{8,}|AIza[a-z0-9_-]{20,})"#,
        )
        .expect("valid credential pattern")
    });
    SECRETS.replace_all(text, "${1}[REDACTED]")
}

struct DailyLogState {
    date: String,
    file: Option<File>,
}

struct DailyLogWriter {
    log_dir: PathBuf,
    inner: Mutex<DailyLogState>,
}

impl DailyLogWriter {
    fn new(log_dir: PathBuf) -> Self {
        Self {
            log_dir,
            inner: Mutex::new(DailyLogState {
                date: String::new(),
                file: None,
            }),
        }
    }

    fn write_record(&self, text: &str, tee_stderr: bool) {
        let safe = redact_credentials(text);
        if tee_stderr {
            let _ = io::stderr().write_all(safe.as_bytes());
        }
        let today = Local::now().format("%Y-%m-%d").to_string();
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.date != today || guard.file.is_none() {
            guard.file = None;
            let _ = std::fs::create_dir_all(&self.log_dir);
            let path = self.log_dir.join(format!("pragent-{today}.log"));
            let mut opts = OpenOptions::new();
            opts.create(true).write(true).truncate(false);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            guard.file = opts.open(path).ok();
            if guard.date != today {
                prune_old_logs(&self.log_dir, 14);
                guard.date = today;
            }
        }
        if let Some(file) = &mut guard.file {
            if append_record(file, safe.as_bytes()).is_err() {
                // 出错时关闭句柄，同时释放文件锁，下次重新打开。
                guard.file = None;
            }
        }
    }
}

fn append_record(file: &mut File, mut bytes: &[u8]) -> io::Result<()> {
    if bytes.len() > MAX_LOG_BYTES - RESET_NOTICE.len() {
        bytes = b"[log] oversized record omitted\n";
    }
    // 桌面和多个 CLI 共用同一个文件。锁内取实际长度，不能只依赖进程内计数。
    file.lock()?;
    if file.seek(SeekFrom::End(0))? > (MAX_LOG_BYTES - bytes.len()) as u64 {
        file.set_len(0)?;
        file.rewind()?;
        file.write_all(RESET_NOTICE)?;
    }
    file.write_all(bytes)?;
    file.unlock()
}

pub struct TeeLogGuard<'a> {
    writer: &'a DailyLogWriter,
}

impl Write for TeeLogGuard<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        // tracing-subscriber 每次传入一个完整的格式化事件。
        self.writer
            .write_record(&String::from_utf8_lossy(buf), true);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        let _ = io::stderr().flush();
        Ok(())
    }
}

#[derive(Clone, Copy)]
pub struct DailyMakeWriter;

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for DailyMakeWriter {
    type Writer = TeeLogGuard<'a>;

    fn make_writer(&'a self) -> Self::Writer {
        TeeLogGuard {
            writer: log_writer(),
        }
    }
}

static LOG_WRITER: OnceLock<DailyLogWriter> = OnceLock::new();
static LOG_INIT: OnceLock<()> = OnceLock::new();
static PANIC_HOOK_INIT: OnceLock<()> = OnceLock::new();

fn log_writer() -> &'static DailyLogWriter {
    LOG_WRITER.get_or_init(|| DailyLogWriter::new(PiPaths::resolve().agent_dir.join("logs")))
}

fn format_panic_report(thread: &str, location: &str, backtrace: &str) -> String {
    let timestamp = Local::now().format("%Y-%m-%d %H:%M:%S");
    let mut report =
        format!("{timestamp} [panic] thread '{thread}' panicked at {location}\nstack backtrace:\n");
    report.push_str(backtrace.trim_end());
    report.push('\n');
    report
}

fn write_panic_log(report: &str) {
    log_writer().write_record(report, false);
}

/// 崩溃报告直接写入每日日志，不经 `RUST_LOG` 过滤；消息正文可能含敏感数据，故不落盘。
fn install_panic_hook() {
    PANIC_HOOK_INIT.get_or_init(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let location = info
                .location()
                .map(|location| {
                    format!(
                        "{}:{}:{}",
                        location.file(),
                        location.line(),
                        location.column()
                    )
                })
                .unwrap_or_else(|| "<unknown>".to_string());
            let thread = std::thread::current()
                .name()
                .unwrap_or("<unnamed>")
                .to_string();
            let backtrace = Backtrace::force_capture().to_string();
            write_panic_log(&format_panic_report(&thread, &location, &backtrace));
            previous(info);
        }));
    });
}

pub fn init_logging() {
    install_panic_hook();
    LOG_INIT.get_or_init(|| {
        let _ = log_writer();
        let filter = tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
        let _ = tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_ansi(false)
            .with_writer(DailyMakeWriter)
            .try_init();
    });
}

fn prune_old_logs(dir: &Path, keep_days: usize) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(String, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_string();
            if p.is_file() && name.starts_with("pragent-") && name.ends_with(".log") {
                Some((name, p))
            } else {
                None
            }
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in files.into_iter().skip(keep_days) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn redacts_credentials_without_hiding_diagnostics() {
        let text = r#"401 Authorization: BEARER private.jwt+/== x-api-key: private-header
OPENAI_API_KEY=private-env api key='private key' Bearer private-bare
{"apiKey":"private quoted value","access_token":"private-access","clientSecret":"private-client"}
{\"refresh_token\":\"private-refresh\"} https://example.test/?key=private-url&limit=7
sk-proj-private-key AIzaprivate0123456789abcdef"#;
        let safe = redact_credentials(text);
        assert!(!safe.contains("private"), "{safe}");
        assert!(safe.contains("401 Authorization: BEARER [REDACTED]"));
        assert!(safe.contains("&limit=7"));
        assert!(!redact_credentials(r#"{"api_key":"private-cut"#).contains("private"));
        let normal = "request=42 status=401 token_count=91";
        assert_eq!(redact_credentials(normal), normal);
    }

    #[test]
    fn caps_shared_daily_file_and_keeps_writing_redacted_records() {
        let dir = std::env::temp_dir().join(format!("pragent-log-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        for n in 1..=14 {
            fs::write(dir.join(format!("pragent-2000-01-{n:02}.log")), "").unwrap();
        }
        let desktop = DailyLogWriter::new(dir.clone());
        let cli = DailyLogWriter::new(dir.clone());
        let path = dir.join(format!("pragent-{}.log", Local::now().format("%Y-%m-%d")));
        desktop.write_record("start\n", false);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 14);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let last = "尾\n";
        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len((MAX_LOG_BYTES - last.len()) as u64)
            .unwrap();
        cli.write_record(last, false);
        assert_eq!(fs::metadata(&path).unwrap().len(), MAX_LOG_BYTES as u64);
        desktop.write_record("api_key=private-value\n", false);
        cli.write_record("[panic] Bearer private-token\n", false);
        let log = fs::read_to_string(&path).unwrap();
        assert!(log.as_bytes().starts_with(RESET_NOTICE));
        assert!(log.ends_with("api_key=[REDACTED]\n[panic] Bearer [REDACTED]\n"));
        drop((desktop, cli));
        let mut file = OpenOptions::new().write(true).open(&path).unwrap();
        append_record(&mut file, &vec![b'x'; MAX_LOG_BYTES + 1]).unwrap();
        assert!(fs::read_to_string(&path)
            .unwrap()
            .ends_with("oversized record omitted\n"));
        drop(file);
        fs::remove_dir_all(dir).unwrap();
    }
}
