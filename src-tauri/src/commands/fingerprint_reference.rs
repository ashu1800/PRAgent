//! Dubias 的默认刷新是后台执行的，无法告知调用方是否成功。由 Agent 统一调度，
//! 沿用 SDK 的缓存与下载器，只在新文件通过校验后替换正在使用的版本。
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};

use lmfpd::{Detector, LoadOptions, DEFAULT_DATA_URLS};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

const DAY_MS: i64 = 86_400_000;
static SYNC: Mutex<()> = Mutex::const_new(());

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum ReferenceAction {
    Status,
    Automatic,
    Manual,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceStatus {
    built_at: Option<String>,
    model_count: usize,
    checked_at: Option<i64>,
    failed: bool,
}

#[derive(Deserialize)]
struct Bundle {
    built_at: String,
    models: Vec<serde::de::IgnoredAny>,
    files: std::collections::HashMap<String, DetectorFile>,
}

#[derive(Deserialize)]
struct DetectorFile {
    sha256: String,
}

// lmfpd 0.4 的 data.bin = 小端 u32 清单长度 + bundle.json + 检测器。
// 读取状态不必解压或加载检测器。
fn bundle(reader: &mut impl Read) -> Option<Bundle> {
    let mut size = [0; 4];
    reader.read_exact(&mut size).ok()?;
    let size = u32::from_le_bytes(size) as usize;
    if size > 1024 * 1024 {
        return None;
    }
    let mut bytes = vec![0; size];
    reader.read_exact(&mut bytes).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn modified(path: &Path) -> Option<i64> {
    let time = fs::metadata(path).ok()?.modified().ok()?;
    Some(time.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64)
}

fn status(cache: &Path) -> ReferenceStatus {
    let local = fs::File::open(cache).ok().and_then(|mut f| bundle(&mut f));
    let success = local.as_ref().and_then(|_| modified(cache));
    let failure = modified(&cache.with_extension("pragent-failed"));
    ReferenceStatus {
        model_count: local.as_ref().map_or(0, |b| b.models.len()),
        built_at: local.map(|b| b.built_at),
        checked_at: success.max(failure),
        failed: failure.is_some() && failure >= success,
    }
}

fn due(checked: Option<i64>, now: i64) -> bool {
    checked.is_none_or(|last| now - last >= DAY_MS)
}

async fn load_local(cache: &Path) -> Option<Detector> {
    let cache = cache.to_owned();
    tokio::task::spawn_blocking(move || {
        Detector::load(&LoadOptions {
            cache,
            sources: Vec::new(),
            ttl: f64::INFINITY,
        })
    })
    .await
    .ok()?
    .ok()
}

fn install(cache: &Path, source: &str, current: Option<&str>) -> Option<Detector> {
    let staging = cache.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let detector = Detector::load(&LoadOptions {
        sources: vec![source.to_owned()],
        cache: staging.clone(),
        ..Default::default()
    })
    .ok()?;
    let bytes = fs::read(&staging);
    let _ = fs::remove_file(staging);
    let bytes = bytes.ok()?;
    let mut data = &bytes[..];
    let incoming = bundle(&mut data)?;
    let expected = &incoming.files.get("shared_detector.bin")?.sha256;
    if current.is_some_and(|v| detector.built_at() < v)
        || format!("{:x}", Sha256::digest(data)) != *expected
    {
        return None;
    }
    crate::config::write_file_atomic(cache, &bytes).ok()?;
    Some(detector)
}

async fn sync(cache: &Path, local: Option<Bundle>) -> Result<Option<Detector>, ()> {
    let client = reqwest::Client::new();
    for &source in DEFAULT_DATA_URLS {
        if let Some(ref local) = local {
            let response = client
                .get(format!("{source}bundle.json"))
                .timeout(Duration::from_secs(10))
                .send()
                .await;
            let Ok(response) = response.and_then(|r| r.error_for_status()) else {
                continue;
            };
            let Ok(remote) = response.json::<Bundle>().await else {
                continue;
            };
            let Some(file) = remote.files.get("shared_detector.bin") else {
                continue;
            };
            if remote.built_at < local.built_at {
                continue;
            }
            if local
                .files
                .get("shared_detector.bin")
                .is_some_and(|f| f.sha256 == file.sha256)
            {
                fs::File::options()
                    .write(true)
                    .open(cache)
                    .and_then(|f| f.set_modified(std::time::SystemTime::now()))
                    .map_err(|_| ())?;
                return Ok(None);
            }
        }
        let path = cache.to_owned();
        let version = local.as_ref().map(|b| b.built_at.clone());
        if let Ok(Some(detector)) =
            tokio::task::spawn_blocking(move || install(&path, source, version.as_deref())).await
        {
            return Ok(Some(detector));
        }
    }
    Err(())
}

// 成功以缓存修改时间为准；失败也计入自动检查间隔，避免离线时反复请求。
async fn refresh(cache: &Path, local: Option<Bundle>) -> Result<Option<Detector>, ()> {
    let result = sync(cache, local).await;
    let marker = cache.with_extension("pragent-failed");
    if result.is_err() {
        let _ = crate::config::write_file_atomic(&marker, b"");
    } else {
        let _ = fs::remove_file(marker);
    }
    result
}

#[tauri::command]
pub async fn fingerprint_reference(action: ReferenceAction) -> ReferenceStatus {
    let cache = LoadOptions::default().cache;
    if action == ReferenceAction::Status {
        return status(&cache);
    }
    let _guard = SYNC.lock().await;
    if action == ReferenceAction::Automatic {
        let previous = status(&cache);
        if !due(previous.checked_at, chrono::Utc::now().timestamp_millis()) {
            return previous;
        }
    }
    let local = fs::File::open(&cache).ok().and_then(|mut f| bundle(&mut f));
    let failed = refresh(&cache, local).await.is_err();
    ReferenceStatus {
        failed,
        // 缓存目录不可写时也让当前窗口按正常间隔调度。
        checked_at: Some(chrono::Utc::now().timestamp_millis()),
        ..status(&cache)
    }
}

// 有本地库时测试不必等同步完成；首次使用或缓存损坏时才需要下载。
pub async fn for_test() -> Option<Detector> {
    let cache = LoadOptions::default().cache;
    let _guard = match SYNC.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            if let Some(detector) = load_local(&cache).await {
                return Some(detector);
            }
            SYNC.lock().await
        }
    };
    if let Some(detector) = load_local(&cache).await {
        return Some(detector);
    }
    refresh(&cache, None).await.ok()?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_check_waits_a_full_day_after_each_attempt() {
        assert!(due(None, 1));
        assert!(!due(Some(100), DAY_MS + 99));
        assert!(due(Some(100), DAY_MS + 100));
    }

    #[tokio::test]
    #[ignore = "访问 Dubias 公共参考库，不调用任何模型"]
    async fn downloads_loads_offline_and_skips_unchanged_detector() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let cache = dir.join("data.bin");
        let detector = refresh(&cache, None).await.unwrap().unwrap();
        let first = status(&cache);
        assert!(first.model_count > 0 && !first.failed);
        assert_eq!(first.built_at.as_deref(), Some(detector.built_at()));
        let local = bundle(&mut fs::File::open(&cache).unwrap());
        assert!(refresh(&cache, local).await.unwrap().is_none());
        assert_eq!(
            load_local(&cache).await.unwrap().built_at(),
            detector.built_at()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
