use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_updater::UpdaterExt;

use crate::agent::state::AppRuntimeState;
use crate::error::{AppError, AppResult};

pub const GITHUB_RELEASES_URL: &str = "https://github.com/ashu1800/PRAgent/releases";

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
    },
    Progress {
        #[serde(rename = "chunkLength")]
        chunk_length: usize,
        downloaded: u64,
        total: Option<u64>,
    },
    Finished,
}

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
    let updater = app
        .updater()
        .map_err(|e| AppError::Updater(normalize_updater_error_message(&e.to_string())))?;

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
pub async fn app_download_and_install_update(
    app: AppHandle,
    channel: Channel<UpdateDownloadEvent>,
) -> AppResult<()> {
    let updater = app
        .updater()
        .map_err(|e| AppError::Updater(normalize_updater_error_message(&e.to_string())))?;
    let update = updater
        .check()
        .await
        .map_err(|e| AppError::Updater(normalize_updater_error_message(&e.to_string())))?
        .ok_or_else(|| AppError::Updater("当前已是最新版本，无需更新。".to_string()))?;

    let mut started = false;
    let mut downloaded: u64 = 0;

    let ch_progress = channel.clone();
    let ch_finish = channel.clone();

    update
        .download_and_install(
            move |chunk_length, content_length| {
                if !started {
                    started = true;
                    let _ = ch_progress.send(UpdateDownloadEvent::Started { content_length });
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

    Ok(())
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
