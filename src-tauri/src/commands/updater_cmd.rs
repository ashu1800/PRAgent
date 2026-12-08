use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_updater::{Update, Updater, UpdaterExt};
use tauri_plugin_window_state::{AppHandleExt as WindowStateExt, StateFlags};
use tokio::sync::Mutex;

use crate::agent::state::AppRuntimeState;
use crate::error::{AppError, AppResult};

pub const GITHUB_RELEASES_URL: &str = "https://github.com/ashu1800/PRAgent/releases";

/// A hung metadata request must not leave the UI stuck in "checking" forever.
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
/// Downloads are larger, but still need a finite budget so a stalled transfer cannot hold
/// the pending-update mutex forever.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);

fn build_updater(app: &AppHandle, timeout: Duration) -> AppResult<Updater> {
    app.updater_builder()
        .timeout(timeout)
        .build()
        .map_err(|e| AppError::Updater(normalize_updater_error_message(&e.to_string())))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub available: bool,
    pub version: Option<String>,
    pub date: Option<String>,
    pub notes: Option<String>,
    pub release_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum UpdateDownloadEvent {
    Started {
        #[serde(rename = "contentLength")]
        content_length: Option<u64>,
        version: String,
    },
    Progress {
        #[serde(rename = "chunkLength")]
        chunk_length: usize,
        downloaded: u64,
        total: Option<u64>,
    },
    Finished,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadResult {
    pub version: String,
    pub date: Option<String>,
    pub notes: Option<String>,
    pub release_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallResult {
    pub version: String,
}

/// The verified package stays in memory until the user explicitly confirms the restart.
struct PendingUpdate {
    update: Update,
    bytes: Vec<u8>,
}

#[derive(Default)]
pub struct PendingUpdateStore(Mutex<Option<PendingUpdate>>);

pub fn normalize_updater_error_message(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    // Bare "404" also appears in unrelated messages (chunk sizes, ports, signed byte counts);
    // only treat it as a missing manifest when the "not found" phrase confirms an HTTP status.
    let not_found = lower.contains("not found") || lower.contains("valid release json");
    if not_found {
        return "GitHub Releases 暂未发现可用的更新清单 (latest.json)，请确认仓库已发布带签名产物的 Release。".to_string();
    }
    if lower.contains("pubkey") || lower.contains("signature") {
        return format!("更新签名或公钥验证失败：{raw}");
    }
    if lower.contains("timed out") || lower.contains("connect") || lower.contains("dns") {
        return format!("连接 GitHub 更新服务器失败，请检查网络或代理设置：{raw}");
    }
    raw.to_string()
}

#[tauri::command]
pub async fn app_check_update(app: AppHandle) -> AppResult<UpdateCheckResult> {
    let current_version = app.package_info().version.to_string();
    let updater = build_updater(&app, CHECK_TIMEOUT)?;

    match updater.check().await {
        Ok(Some(update)) => Ok(UpdateCheckResult {
            current_version,
            available: true,
            version: Some(update.version),
            date: update.date.map(|d| d.to_string()),
            notes: update.body,
            release_url: GITHUB_RELEASES_URL.to_string(),
        }),
        Ok(None) => Ok(UpdateCheckResult {
            current_version,
            available: false,
            version: None,
            date: None,
            notes: None,
            release_url: GITHUB_RELEASES_URL.to_string(),
        }),
        Err(e) => Err(AppError::Updater(normalize_updater_error_message(
            &e.to_string(),
        ))),
    }
}

#[tauri::command]
pub async fn app_download_update(
    app: AppHandle,
    channel: Channel<UpdateDownloadEvent>,
    state: State<'_, PendingUpdateStore>,
) -> AppResult<UpdateDownloadResult> {
    let updater = build_updater(&app, CHECK_TIMEOUT)?;

    // Keep downloads and installs serialized. A newer release discovered while the user is
    // still deciding replaces the previously cached package instead of racing it.
    let mut slot = state.0.lock().await;
    let mut update = updater
        .check()
        .await
        .map_err(|e| AppError::Updater(normalize_updater_error_message(&e.to_string())))?
        .ok_or_else(|| AppError::Updater("当前已是最新版本，无需更新。".to_string()))?;
    update.timeout = Some(DOWNLOAD_TIMEOUT);

    let version = update.version.clone();
    let date = update.date.map(|d| d.to_string());
    let notes = update.body.clone();

    if let Some(pending) = slot.as_ref() {
        if pending.update.version == version {
            let _ = channel.send(UpdateDownloadEvent::Finished);
            return Ok(UpdateDownloadResult {
                version,
                date,
                notes,
                release_url: GITHUB_RELEASES_URL.to_string(),
            });
        }
    }

    let mut started = false;
    let mut downloaded: u64 = 0;
    let started_version = version.clone();

    let ch_progress = channel.clone();
    let ch_finish = channel.clone();

    let bytes = update
        .download(
            move |chunk_length, content_length| {
                if !started {
                    started = true;
                    let _ = ch_progress.send(UpdateDownloadEvent::Started {
                        content_length,
                        version: started_version.clone(),
                    });
                }
                downloaded = downloaded.saturating_add(chunk_length as u64);
                let _ = ch_progress.send(UpdateDownloadEvent::Progress {
                    chunk_length,
                    downloaded,
                    total: content_length,
                });
            },
            move || {
                let _ = ch_finish.send(UpdateDownloadEvent::Finished);
            },
        )
        .await
        .map_err(|e| AppError::Updater(normalize_updater_error_message(&e.to_string())))?;

    let result = UpdateDownloadResult {
        version: version.clone(),
        date,
        notes,
        release_url: GITHUB_RELEASES_URL.to_string(),
    };
    // Only replace the cached package after a fully verified download succeeds. If a newer
    // download fails, the previous ready package remains available for the user.
    *slot = Some(PendingUpdate { update, bytes });
    Ok(result)
}

#[tauri::command]
pub async fn app_install_update(
    app: AppHandle,
    state: State<'_, PendingUpdateStore>,
) -> AppResult<UpdateInstallResult> {
    // Windows launches the installer and exits from inside `Update::install`, bypassing the
    // normal exit event. Persist the latest window geometry before that happens.
    let _ = app.save_window_state(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED);
    let mut slot = state.0.lock().await;
    let pending = slot.as_ref().ok_or_else(|| {
        AppError::Updater("更新包尚未下载完成，请等待下载完成后再试。".to_string())
    })?;
    let version = pending.update.version.clone();
    pending
        .update
        .install(&pending.bytes)
        .map_err(|e| AppError::Updater(normalize_updater_error_message(&e.to_string())))?;
    *slot = None;
    Ok(UpdateInstallResult { version })
}

#[tauri::command]
pub async fn app_relaunch(app: AppHandle, state: State<'_, Arc<AppRuntimeState>>) -> AppResult<()> {
    crate::tray::mark_exit_requested(&app);
    let jobs = Arc::clone(&state.jobs);
    tokio::spawn(async move {
        jobs.shutdown().await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        app.restart();
    });
    Ok(())
}
