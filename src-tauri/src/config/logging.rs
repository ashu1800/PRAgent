use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use chrono::Local;

use crate::config::paths::PiPaths;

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
        let _ = std::fs::create_dir_all(&log_dir);
        prune_old_logs(&log_dir, 14);
        Self {
            log_dir,
            inner: Mutex::new(DailyLogState {
                date: String::new(),
                file: None,
            }),
        }
    }

    fn write_bytes(&self, buf: &[u8]) {
        let today = Local::now().format("%Y-%m-%d").to_string();
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let rotated = !guard.date.is_empty() && guard.date != today;
        if guard.date != today || guard.file.is_none() {
            guard.file = None;
            let _ = std::fs::create_dir_all(&self.log_dir);
            if rotated {
                prune_old_logs(&self.log_dir, 14);
            }
            let path = self.log_dir.join(format!("pragent-{today}.log"));
            let mut opts = OpenOptions::new();
            opts.create(true).append(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            guard.file = opts.open(path).ok();
            guard.date = today;
        }
        if let Some(ref mut f) = guard.file {
            let _ = f.write_all(buf);
        }
    }
}

pub struct TeeLogGuard<'a> {
    writer: &'a DailyLogWriter,
}

impl Write for TeeLogGuard<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.writer.write_bytes(buf);
        let _ = io::stderr().write_all(buf);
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
            writer: LOG_WRITER
                .get_or_init(|| DailyLogWriter::new(PiPaths::resolve().agent_dir.join("logs"))),
        }
    }
}

static LOG_WRITER: OnceLock<DailyLogWriter> = OnceLock::new();
static LOG_INIT: OnceLock<()> = OnceLock::new();

pub fn init_logging() {
    LOG_INIT.get_or_init(|| {
        let _ = LOG_WRITER
            .get_or_init(|| DailyLogWriter::new(PiPaths::resolve().agent_dir.join("logs")));
        let filter = tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
        let _ = tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_ansi(false)
            .with_writer(DailyMakeWriter)
            .try_init();
    });
}

fn prune_old_logs(dir: &PathBuf, keep_days: usize) {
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
