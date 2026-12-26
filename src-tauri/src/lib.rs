pub mod agent;
pub mod cli;
pub mod commands;
pub mod config;
mod context;
pub mod error;
pub mod llm;
pub mod mcp;
mod plugins;
pub mod resources;
pub mod session;
pub mod subagent;
pub mod terminal;
pub mod text_encoding;
pub mod tools;
pub mod tray;
pub mod workspace;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::Manager;
use tauri_plugin_window_state::StateFlags;

use agent::state::{AppRuntimeState, CliStartupOptions};
use terminal::pty::TerminalManager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    run_with_startup(None);
}

pub fn run_with_startup(startup: Option<CliStartupOptions>) {
    config::logging::init_logging();

    let exit_requested = Arc::new(AtomicBool::new(false));
    let exit_for_run = Arc::clone(&exit_requested);

    // 单实例插件必须第一个注册：第二次启动会在其余插件与 setup 之前退出，
    // 避免重复初始化运行时状态和插件宿主。
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    let builder =
        tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::show_main_window(app);
        }));
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    let builder = tauri::Builder::default();

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
                .with_denylist(&[tray::TRAY_MENU_LABEL])
                .build(),
        )
        .manage(workspace::remote::RemoteWorkspaceManager::default())
        .manage(tray::TrayExitState(exit_requested))
        .manage(commands::updater_cmd::PendingUpdateStore::default())
        .register_uri_scheme_protocol("pragent-plugin", move |ctx, request| {
            let plugin_id = request
                .uri()
                .path()
                .trim_start_matches('/')
                .split('/')
                .next()
                .unwrap_or("")
                .to_string();
            let result = ctx
                .app_handle()
                .try_state::<Arc<plugins::PluginManager>>()
                .ok_or_else(|| "plugin manager is unavailable".to_string())
                .and_then(|manager| {
                    manager
                        .load_enabled_ui(&plugin_id)
                        .map_err(|error| error.to_string())
                });
            match result {
                Ok(html) => tauri::http::Response::builder()
                    .status(200)
                    .header("Content-Type", "text/html; charset=utf-8")
                    .header("Cache-Control", "no-store")
                    .header(
                        "Content-Security-Policy",
                        plugins::ui_csp::content_security_policy(&html),
                    )
                    .body(html.into_bytes())
                    .unwrap_or_else(|_| tauri::http::Response::new(Vec::new())),
                Err(error) => tauri::http::Response::builder()
                    .status(404)
                    .header("Content-Type", "text/plain; charset=utf-8")
                    .body(error.into_bytes())
                    .unwrap_or_else(|_| tauri::http::Response::new(Vec::new())),
            }
        })
        .setup(move |app| {
            let runtime_state = Arc::new(AppRuntimeState::new());
            let plugin_manager = plugins::attach_default_plugin_runtime(&runtime_state, None);
            if let Some(opts) = startup {
                runtime_state.set_startup_options(opts);
            }
            let terminal_mgr = Arc::new(TerminalManager::new());
            plugin_manager.set_app_handle(app.handle().clone());
            app.manage(Arc::clone(&plugin_manager));
            app.manage(runtime_state);
            app.manage(terminal_mgr);
            tray::setup_tray(app.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                if window.label() == tray::TRAY_MENU_LABEL {
                    api.prevent_close();
                    let _ = window.hide();
                    return;
                }
                if window.label() == commands::computer_use_cmd::WINDOW_LABEL {
                    api.prevent_close();
                    let _ = window.hide();
                    return;
                }
                if window.label() == "main" {
                    let should_exit = window
                        .app_handle()
                        .try_state::<tray::TrayExitState>()
                        .map(|s| s.0.load(Ordering::SeqCst))
                        .unwrap_or(false);
                    if !should_exit {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
            tauri::WindowEvent::Focused(false) if window.label() == tray::TRAY_MENU_LABEL => {
                tray::hide_tray_menu(window.app_handle(), true);
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::session_import_cmd::session_import_scan,
            commands::session_import_cmd::session_import_apply,
            commands::remote_workspace_cmd::remote_workspace_connect_wsl,
            commands::remote_workspace_cmd::remote_workspace_connect_ssh,
            commands::remote_workspace_cmd::remote_workspace_query,
            commands::remote_workspace_cmd::remote_workspace_disconnect,
            commands::remote_workspace_cmd::remote_workspace_prompt,
            commands::remote_workspace_cmd::remote_workspace_stop_prompt,
            commands::remote_workspace_cmd::remote_workspace_terminal,
            commands::computer_use_cmd::computer_use_overlay_update,
            commands::computer_use_cmd::computer_use_overlay_hide,
            commands::agent_cmd::agent_prompt,
            commands::agent_cmd::agent_retry,
            commands::clipboard_cmd::composer_clipboard_paths,
            commands::coding_tools_cmd::coding_tools_status,
            commands::composer_cmd::composer_stage_paths,
            commands::composer_cmd::composer_stage_files,
            commands::clipboard_cmd::copy_image_to_clipboard,
            commands::clipboard_cmd::preview_remote_image,
            commands::agent_cmd::agent_run_report,
            commands::agent_cmd::agent_abort,
            commands::agent_cmd::agent_stop_computer_observation,
            commands::agent_cmd::agent_remove_queued,
            commands::agent_cmd::agent_send_recovered,
            commands::agent_cmd::agent_update_queued,
            commands::agent_cmd::agent_set_model,
            commands::agent_cmd::agent_set_thinking,
            commands::agent_cmd::agent_set_plan_mode,
            commands::agent_cmd::agent_set_permission_mode,
            commands::agent_cmd::agent_resolve_plan_review,
            commands::agent_cmd::agent_resolve_tool_approval,
            commands::agent_cmd::agent_resolve_user_question,
            commands::agent_cmd::agent_goal_command,
            commands::agent_cmd::agent_run_inline_bash,
            commands::jobs_cmd::jobs_list,
            commands::jobs_cmd::jobs_receipts,
            commands::jobs_cmd::jobs_snapshot,
            commands::jobs_cmd::jobs_recovered,
            commands::jobs_cmd::jobs_stop,
            commands::jobs_cmd::jobs_wake,
            commands::session_cmd::session_list,
            commands::session_cmd::session_search,
            commands::session_cmd::session_preview_file_rewind,
            commands::session_cmd::session_apply_file_rewind,
            commands::session_cmd::session_create,
            commands::session_cmd::session_load,
            commands::subagent_cmd::subagent_list_tree,
            commands::subagent_cmd::subagent_get_transcript,
            commands::subagent_cmd::subagent_interrupt,
            commands::subagent_cmd::subagent_send_message,
            commands::subagent_cmd::team_set_enabled,
            commands::session_cmd::session_get_tool_image,
            commands::session_cmd::session_get_tool_text,
            commands::session_cmd::session_get_tree,
            commands::session_cmd::session_switch_branch,
            commands::session_cmd::session_fork,
            commands::session_cmd::session_set_label,
            commands::session_cmd::session_rename,
            commands::session_cmd::session_rename_by_path,
            commands::session_cmd::session_compact,
            commands::session_cmd::session_delete,
            commands::session_cmd::session_clear,
            commands::session_cmd::session_export_html,
            commands::session_cmd::session_export_pragent,
            commands::session_cmd::session_import_pragent,
            commands::config_cmd::config_get_state,
            commands::config_cmd::config_get_startup_options,
            commands::config_cmd::config_save_settings,
            commands::config_cmd::smart_context_clear,
            commands::config_cmd::config_save_models,
            commands::config_cmd::config_save_auth_key,
            commands::config_cmd::auth_logout,
            commands::config_cmd::config_save_ui_prefs,
            commands::config_cmd::config_fetch_models,
            commands::fingerprint_cmd::test_model_fingerprint,
            commands::fingerprint_reference::fingerprint_reference,
            commands::config_cmd::config_probe_computer_use,
            commands::config_cmd::config_cancel_computer_use_probe,
            commands::config_cmd::config_test_web_search,
            commands::config_cmd::web_search_health,
            commands::config_cmd::reset_web_search_health,
            commands::config_cmd::system_list_shells,
            commands::config_cmd::system_pick_shell,
            commands::config_cmd::system_get_usage_stats,
            commands::config_cmd::system_doctor,
            commands::config_cmd::resources_list,
            commands::plugins_cmd::plugin_link_development,
            commands::plugins_cmd::plugin_list_development,
            commands::plugins_cmd::plugin_refresh_development,
            commands::plugins_cmd::plugin_inspect,
            commands::plugins_cmd::plugin_install,
            commands::plugins_cmd::plugin_update,
            commands::plugins_cmd::plugin_list,
            commands::plugins_cmd::plugin_set_enabled,
            commands::plugins_cmd::plugin_uninstall,
            commands::plugins_cmd::plugin_invoke,
            commands::plugins_cmd::plugin_runtime_status,
            commands::plugins_cmd::plugin_service_restart,
            commands::plugins_cmd::plugin_config_get,
            commands::plugins_cmd::plugin_config_set,
            commands::plugins_cmd::plugin_ui_state,
            commands::plugins_cmd::plugin_ui_call,
            commands::skills_cmd::skills_list_all,
            commands::skills_cmd::skills_set_enabled,
            commands::skills_cmd::skills_read_content,
            commands::skills_cmd::skills_save,
            commands::skills_cmd::skills_delete,
            commands::skills_cmd::skills_scan_external_agents,
            commands::skills_cmd::skills_import,
            commands::skills_cmd::skills_pick_source,
            commands::mcp_cmd::mcp_get_state,
            commands::mcp_cmd::mcp_project_status,
            commands::mcp_cmd::mcp_set_project_approval,
            commands::mcp_cmd::mcp_list_resources,
            commands::mcp_cmd::mcp_read_resource,
            commands::mcp_cmd::mcp_list_prompts,
            commands::mcp_cmd::mcp_get_prompt,
            commands::mcp_cmd::mcp_subscribe_resource,
            commands::mcp_cmd::mcp_unsubscribe_resource,
            commands::mcp_cmd::mcp_subscribed_resources,
            commands::mcp_cmd::mcp_drain_notifications,
            commands::mcp_cmd::mcp_read_app_preview,
            commands::mcp_cmd::mcp_oauth_login,
            commands::mcp_cmd::mcp_oauth_logout,
            commands::mcp_cmd::mcp_set_oauth_client_secret,
            commands::mcp_cmd::mcp_save_server,
            commands::mcp_cmd::mcp_set_tool_exposure,
            commands::mcp_cmd::mcp_delete_server,
            commands::mcp_cmd::mcp_restart_all,
            commands::mcp_cmd::mcp_restart_server,
            commands::workspace_cmd::workspace_pick_directory,
            commands::workspace_cmd::workspace_list_tree,
            commands::workspace_cmd::workspace_search_files,
            commands::workspace_cmd::workspace_open_dir,
            commands::workspace_cmd::workspace_open_file,
            commands::workspace_cmd::workspace_open_file_in_browser,
            commands::workspace_cmd::workspace_reveal_path,
            commands::workspace_cmd::workspace_detect_ides,
            commands::workspace_cmd::workspace_open_in_ide,
            commands::workspace_cmd::workspace_read_file_preview,
            commands::workspace_cmd::workspace_navigate,
            commands::workspace_cmd::workspace_git_status_and_diff,
            commands::workspace_cmd::workspace_pull_request,
            commands::workspace_cmd::workspace_git_stage,
            commands::workspace_cmd::workspace_git_unstage,
            commands::workspace_cmd::workspace_git_stage_hunk,
            commands::workspace_cmd::workspace_git_unstage_hunk,
            commands::workspace_cmd::workspace_git_commit,
            commands::terminal_cmd::terminal_spawn,
            commands::terminal_cmd::terminal_write,
            commands::terminal_cmd::terminal_resize,
            commands::terminal_cmd::terminal_kill,
            commands::timeline_cmd::timeline_get_view,
            commands::task_evidence_cmd::task_get_evidence,
            commands::task_evidence_cmd::task_list_artifacts,
            commands::task_evidence_cmd::task_edit_artifact,
            commands::task_evidence_cmd::task_artifact_destination,
            commands::timeline_cmd::timeline_annotate,
            commands::timeline_cmd::timeline_control_task,
            commands::timeline_cmd::timeline_mark_delivery,
            commands::timeline_cmd::timeline_set_priority,
            commands::timeline_cmd::timeline_import_tree,
            commands::timeline_cmd::timeline_import_from_path,
            commands::timeline_cmd::timeline_remove_tree,
            commands::updater_cmd::app_check_update,
            commands::updater_cmd::app_download_update,
            commands::updater_cmd::app_install_update,
            commands::updater_cmd::app_relaunch,
            commands::tray_cmd::tray_get_state,
            commands::tray_cmd::tray_show_main,
            commands::tray_cmd::tray_new_session,
            commands::tray_cmd::tray_toggle_theme,
            commands::tray_cmd::tray_hide_menu,
            commands::tray_cmd::tray_quit_app,
            commands::tray_cmd::tray_run_status,
            commands::tray_cmd::tray_open_session,
        ])
        .build(tauri::generate_context!())
        .expect("error while building PRAgent")
        .run(move |app_handle, event| match event {
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                let should_exit = code.is_some() || exit_for_run.load(Ordering::SeqCst);
                if !should_exit {
                    api.prevent_exit();
                }
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => {
                tray::show_main_window(app_handle);
            }
            tauri::RunEvent::Exit => {
                let runtime_state = app_handle.try_state::<Arc<AppRuntimeState>>();
                if let Some(rt) = runtime_state.as_ref() {
                    for entry in rt.active_runs.iter() {
                        entry.value().cancel.cancel();
                    }
                }
                if let Some(plugins) = app_handle.try_state::<Arc<plugins::PluginManager>>() {
                    tauri::async_runtime::block_on(plugins.shutdown());
                }
                if let Some(rt) = runtime_state.as_ref() {
                    tauri::async_runtime::block_on(rt.jobs.shutdown());
                }
                tauri::async_runtime::block_on(workspace::navigation::shutdown());
                if let Some(terminal_mgr) = app_handle.try_state::<Arc<TerminalManager>>() {
                    terminal_mgr.kill_all();
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    static TEST_ENV_LOCK: Mutex<()> = Mutex::new(());

    use tokio_util::sync::CancellationToken;

    use crate::config::settings::{PiSettings, ThinkingLevel};
    use crate::llm::{AgentMessage, UserContentPart};
    use crate::resources::prompts::expand_prompt_template;
    use crate::session::manager::SessionManager;
    use crate::session::path::encode_cwd;

    #[test]
    fn test_jsonl_torn_tail_does_not_swallow_next_entry() {
        use crate::session::schema::{SessionHeader, SessionPayload};

        let dir = std::env::temp_dir().join(format!("pragent_torn_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let sess_path = dir.join("sess.jsonl");
        let hdr = SessionHeader {
            worktree: None,
            record_type: "session".to_string(),
            version: 3,
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            cwd: dir.to_string_lossy().to_string(),
            parent_session: None,
            origin: None,
            delegation_depth: None,
        };
        // Simulated crash: header followed by a torn line with no trailing newline.
        std::fs::write(
            &sess_path,
            format!(
                "{}\n{{\"type\":\"message\",\"id\":\"tor",
                serde_json::to_string(&hdr).unwrap()
            ),
        )
        .unwrap();

        let mut mgr = SessionManager::open(&sess_path).unwrap();
        let saved = mgr
            .append_payload(SessionPayload::PlanModeChange { plan_mode: true })
            .unwrap();

        let reopened = SessionManager::open(&sess_path).unwrap();
        assert!(
            reopened.entries.iter().any(|e| e.id == saved.id),
            "entry appended after a torn tail must survive reopen"
        );
        assert_eq!(
            reopened.load_warnings.len(),
            1,
            "only the torn fragment is skipped"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_strictest_permission_never_widens() {
        use crate::subagent::manager::strictest_permission;
        assert_eq!(strictest_permission([None, None]), "full");
        assert_eq!(
            strictest_permission([Some("full"), Some("confirm")]),
            "confirm"
        );
        assert_eq!(
            strictest_permission([Some("readOnly"), Some("full"), Some("confirm")]),
            "readOnly"
        );
        assert_eq!(strictest_permission([Some("read-only"), None]), "readOnly");
        // Parent override must win over a wider global setting (P1-4).
        assert_eq!(
            strictest_permission([Some("readOnly"), Some("full"), None]),
            "readOnly"
        );
    }
    use crate::session::schema::SessionPayload;
    use crate::tools::edit::EditTool;
    use crate::tools::read::ReadTool;
    use crate::tools::{AgentTool, ToolContext};

    #[test]
    fn test_encode_cwd_windows_and_unix() {
        assert_eq!(encode_cwd(Path::new("/Users/me/app")), "--Users-me-app--");
        assert_eq!(encode_cwd(Path::new(r"E:\PRAgent")), "--E--PRAgent--");
    }

    #[test]
    fn test_prompt_template_expansion() {
        let tpl = "Fix $1 in $2; extra=${@:3}; all=$ARGUMENTS";
        let out = expand_prompt_template(tpl, r#"bug1 "src/main.rs" extra1 extra2"#);
        assert_eq!(
            out,
            r#"Fix bug1 in src/main.rs; extra=extra1 extra2; all=bug1 "src/main.rs" extra1 extra2"#
        );
    }

    #[tokio::test]
    async fn test_edit_preserves_crlf_and_fuzzy_matches() {
        let dir = std::env::temp_dir().join(format!("pragent-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sample.txt");
        std::fs::write(&file, "line1\r\nline2   \r\nline3\r\n").unwrap();

        let ctx = ToolContext {
            cwd: dir.clone(),
            supports_image: false,
            shell_path_override: None,
            output_tx: None,
            allow_outside_workspace: false,
            strict_workspace_reads: false,
            file_rewind: None,
            edit_snapshots: None,
            jobs: None,
            web_search: None,
            ..Default::default()
        };
        let tool = EditTool;
        let out = tool
            .execute(
                serde_json::json!({
                    "path": "sample.txt",
                    "oldText": "line1\nline2\nline3",
                    "newText": "line1\nline2_edited\nline3"
                }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        let updated = std::fs::read_to_string(&file).unwrap();
        assert_eq!(updated, "line1\r\nline2_edited\r\nline3\r\n");

        let read_out = ReadTool
            .execute(
                serde_json::json!({ "path": "sample.txt" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!read_out.is_error);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_session_tree_branching_and_context_rebuild() {
        let _guard = TEST_ENV_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("pragent-sess-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let prev_env = std::env::var("PRAGENT_AGENT_DIR").ok();
        std::env::set_var("PRAGENT_AGENT_DIR", dir.to_str().unwrap());

        let mut mgr =
            SessionManager::create(&dir, "deepseek", "deepseek-chat", ThinkingLevel::Off, None)
                .unwrap();

        let u1 = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "hello 1".to_string(),
                    }],
                    timestamp: 1,
                },
            })
            .unwrap();

        let _u2 = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "branch A".to_string(),
                    }],
                    timestamp: 2,
                },
            })
            .unwrap();

        // Jump back to u1 and branch B
        mgr.active_leaf_id = Some(u1.id.clone());
        let _u3 = mgr
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "branch B".to_string(),
                    }],
                    timestamp: 3,
                },
            })
            .unwrap();

        let ctx = mgr.build_context(&PiSettings::default());
        assert_eq!(ctx.llm_messages.len(), 2);
        let nodes = mgr.get_tree_nodes();
        assert_eq!(nodes.len(), 5); // model_change + thinking_change + u1 + u2 + u3

        if let Some(v) = prev_env {
            std::env::set_var("PRAGENT_AGENT_DIR", v);
        } else {
            std::env::remove_var("PRAGENT_AGENT_DIR");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_read_truncates_at_2000_lines_and_paginates() {
        let dir = std::env::temp_dir().join(format!("pragent-read-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let big = dir.join("big.txt");
        let content: String = (1..=2500).map(|i| format!("line-{i}\n")).collect();
        std::fs::write(&big, content).unwrap();

        let ctx = ToolContext {
            cwd: dir.clone(),
            supports_image: false,
            shell_path_override: None,
            output_tx: None,
            allow_outside_workspace: false,
            strict_workspace_reads: false,
            file_rewind: None,
            edit_snapshots: None,
            jobs: None,
            web_search: None,
            ..Default::default()
        };
        let out = ReadTool
            .execute(
                serde_json::json!({ "path": "big.txt" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        let crate::llm::ToolResultContentPart::Text { text } = &out.content[0] else {
            panic!("expected text");
        };
        assert!(text.contains("Use offset=2001 to continue."));
        assert_eq!(out.details.as_ref().unwrap()["truncated"], true);

        let page2 = ReadTool
            .execute(
                serde_json::json!({ "path": "big.txt", "offset": 2001, "limit": 600 }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let crate::llm::ToolResultContentPart::Text { text: text2 } = &page2.content[0] else {
            panic!("expected text");
        };
        assert!(text2.contains("line-2500"));
        assert_eq!(page2.details.as_ref().unwrap()["truncated"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_read_decodes_gbk_text_file() {
        let dir = std::env::temp_dir().join(format!("pragent-read-gbk-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("错误记录.txt");
        // "保存注册数量失败" written as GBK, the Windows Chinese default code page.
        std::fs::write(
            &file,
            [
                0xB1, 0xA3, 0xB4, 0xE6, 0xD7, 0xA2, 0xB2, 0xE1, 0xCA, 0xFD, 0xC1, 0xBF, 0xCA, 0xA7,
                0xB0, 0xDC,
            ],
        )
        .unwrap();

        let ctx = ToolContext {
            cwd: dir.clone(),
            supports_image: false,
            shell_path_override: None,
            output_tx: None,
            allow_outside_workspace: false,
            strict_workspace_reads: false,
            file_rewind: None,
            edit_snapshots: None,
            jobs: None,
            web_search: None,
            ..Default::default()
        };
        let out = ReadTool
            .execute(
                serde_json::json!({ "path": "错误记录.txt" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error, "GBK text should not be rejected as binary");
        let crate::llm::ToolResultContentPart::Text { text } = &out.content[0] else {
            panic!("expected text");
        };
        assert_eq!(
            text.trim_end(),
            "1| 保存注册数量失败\n\n[Decoded as gb18030.]"
        );
        assert_eq!(out.details.as_ref().unwrap()["encoding"], "gb18030");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_bash_executes_and_reports_exit_code() {
        let dir = std::env::temp_dir().join(format!("pragent-bash-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = ToolContext {
            cwd: dir.clone(),
            supports_image: false,
            shell_path_override: None,
            output_tx: None,
            allow_outside_workspace: false,
            strict_workspace_reads: false,
            file_rewind: None,
            edit_snapshots: None,
            jobs: None,
            web_search: None,
            ..Default::default()
        };
        let out = crate::tools::bash::BashTool
            .execute(
                serde_json::json!({ "command": "echo pragent-ok" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        let crate::llm::ToolResultContentPart::Text { text } = &out.content[0] else {
            panic!("expected text");
        };
        assert!(text.contains("pragent-ok"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_compaction_cut_never_orphans_tool_result() {
        use crate::config::models::ApiProtocol;
        use crate::llm::AssistantContentPart;
        use crate::llm::ToolResultContentPart;
        use crate::session::compaction::find_safe_cut_index;
        use crate::session::schema::SessionLine;

        let mk_line = |id: &str, msg: AgentMessage| SessionLine {
            id: id.to_string(),
            parent_id: None,
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            payload: SessionPayload::Message { message: msg },
            raw_payload: None,
        };

        let path = vec![
            mk_line(
                "u1",
                AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "a".repeat(400),
                    }],
                    timestamp: 1,
                },
            ),
            mk_line(
                "a1",
                AgentMessage::Assistant {
                    content: vec![AssistantContentPart::ToolCall {
                        id: "tc1".to_string(),
                        name: "read".to_string(),
                        arguments: serde_json::json!({"path": "x"}),
                    }],
                    api: ApiProtocol::AnthropicMessages,
                    provider: "anthropic".to_string(),
                    model: "claude".to_string(),
                    usage: None,
                    stop_reason: None,
                    error_message: None,
                    timestamp: 2,
                },
            ),
            mk_line(
                "tr1",
                AgentMessage::ToolResult {
                    tool_call_id: "tc1".to_string(),
                    tool_name: "read".to_string(),
                    content: vec![ToolResultContentPart::Text {
                        text: "b".repeat(400),
                    }],
                    is_error: false,
                    details: None,
                    timestamp: 3,
                },
            ),
        ];

        // keep_recent_tokens = 50 (200 chars) lands inside tr1 -> must walk back to u1 (index 0)
        let cut = find_safe_cut_index(&path, 0, 50);
        assert_eq!(cut, 0);
    }

    #[test]
    fn test_anthropic_and_openai_chat_request_builders() {
        use crate::config::models::{ApiProtocol, ResolvedModel};
        use crate::config::settings::ThinkingBudgets;
        use crate::llm::anthropic::build_anthropic_body;
        use crate::llm::openai_chat::build_openai_chat_body;
        use crate::llm::{AssistantContentPart, LlmRequest};
        use std::collections::HashMap;

        let model = ResolvedModel {
            id: "claude-sonnet-4-5-20250929".to_string(),
            name: "Claude".to_string(),
            provider: "anthropic".to_string(),
            api: ApiProtocol::AnthropicMessages,
            base_url: "https://api.anthropic.com".to_string(),
            reasoning: true,
            reasoning_levels: Vec::new(),
            supports_image: true,
            desktop_profile: Default::default(),
            context_window: 200_000,
            max_tokens: 8192,
            compaction_keep_recent_tokens: None,
            headers: HashMap::new(),
            auth_header: None,
            cost: None,
            compat: None,
        };

        let req = LlmRequest {
            model: model.clone(),
            api_key: Some("k".to_string()),
            system_prompt: "sys".to_string(),
            messages: vec![
                AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "hi".to_string(),
                    }],
                    timestamp: 1,
                },
                AgentMessage::Assistant {
                    content: vec![
                        AssistantContentPart::Thinking {
                            thinking: "ponder".to_string(),
                            thinking_signature: Some("sig123".to_string()),
                        },
                        AssistantContentPart::Text {
                            text: "hello".to_string(),
                        },
                    ],
                    api: ApiProtocol::AnthropicMessages,
                    provider: "anthropic".to_string(),
                    model: "claude".to_string(),
                    usage: None,
                    stop_reason: None,
                    error_message: None,
                    timestamp: 2,
                },
            ],
            tools: Vec::new(),
            thinking_level: ThinkingLevel::Medium,
            thinking_budgets: ThinkingBudgets::default(),
            desktop_task: false,
            max_tokens_override: None,
            extra_headers: HashMap::new(),
            session_id: Some("sess-1".to_string()),
        };

        let anth = build_anthropic_body(&req);
        assert_eq!(anth["thinking"]["type"], "enabled");
        assert_eq!(anth["thinking"]["budget_tokens"], 10240);
        assert!(anth["max_tokens"].as_u64().unwrap() > 10240);
        assert_eq!(anth["messages"][1]["content"][0]["signature"], "sig123");

        let mut ds_req = req;
        ds_req.model.provider = "deepseek".to_string();
        ds_req.model.id = "deepseek-reasoner".to_string();
        ds_req.model.base_url = "https://api.deepseek.com/v1".to_string();
        let ds = build_openai_chat_body(&ds_req);
        // Active turn assistant keeps reasoning_content for DeepSeek
        assert_eq!(ds["messages"][2]["reasoning_content"], "ponder");

        // Other OpenAI-compatible reasoning vendors (e.g. GLM through a relay) need the same
        // passthrough: without it the model writes its reasoning into `content` after tool calls.
        let mut glm_req = ds_req;
        glm_req.model.provider = "magpie".to_string();
        glm_req.model.id = "glm-5.4".to_string();
        glm_req.model.base_url = "https://relay.example.com/v1".to_string();
        let glm_parts: Vec<AssistantContentPart> = match &glm_req.messages[1] {
            AgentMessage::Assistant { content, .. } => content
                .iter()
                .map(|p| match p {
                    AssistantContentPart::Thinking { thinking, .. } => {
                        AssistantContentPart::Thinking {
                            thinking: thinking.clone(),
                            thinking_signature: None,
                        }
                    }
                    other => other.clone(),
                })
                .collect(),
            _ => unreachable!("messages[1] is the assistant message built above"),
        };
        glm_req.messages[1] = AgentMessage::Assistant {
            content: glm_parts,
            api: ApiProtocol::OpenaiCompletions,
            provider: "magpie".to_string(),
            model: "glm-5.4".to_string(),
            usage: None,
            stop_reason: None,
            error_message: None,
            timestamp: 2,
        };
        let glm = build_openai_chat_body(&glm_req);
        assert_eq!(glm["messages"][2]["reasoning_content"], "ponder");

        // OpenAI itself rejects unknown message fields, so it must never be sent there.
        let mut oai_req = glm_req.clone();
        oai_req.model.provider = "openai".to_string();
        oai_req.model.base_url = "https://api.openai.com/v1".to_string();
        let oai = build_openai_chat_body(&oai_req);
        assert!(oai["messages"][2].get("reasoning_content").is_none());

        // Reasoning from a finished (earlier) turn is dropped for every vendor.
        let mut earlier_req = glm_req.clone();
        earlier_req.messages.insert(
            2,
            AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "next turn".to_string(),
                }],
                timestamp: 3,
            },
        );
        let earlier = build_openai_chat_body(&earlier_req);
        assert!(earlier["messages"][2].get("reasoning_content").is_none());

        // A trailing transient `<system-reminder>` injected after tool results must not
        // strip active-turn `reasoning_content` or thrash the KV prefix cache mid-turn.
        let mut reminder_req = glm_req;
        reminder_req.messages.push(AgentMessage::User {
            content: vec![UserContentPart::Text {
                text: "<system-reminder>\nCheckpoint\n</system-reminder>".to_string(),
            }],
            timestamp: 0,
        });
        let with_reminder = build_openai_chat_body(&reminder_req);
        assert_eq!(with_reminder["messages"][2]["reasoning_content"], "ponder");
    }

    #[test]
    fn test_custom_providers_only() {
        use crate::config::models::{
            build_resolved_providers, find_resolved_model, ApiProtocol, ModelDefinition,
            ModelsConfig, ProviderConfig,
        };

        let empty = ModelsConfig::default();
        assert!(build_resolved_providers(&empty).is_empty());

        let mut custom = ModelsConfig::default();
        custom.providers.insert(
            "my-gw".to_string(),
            ProviderConfig {
                name: Some("My Gateway".to_string()),
                base_url: "https://gw.example.com/v1/".to_string(),
                api: Some(ApiProtocol::OpenaiCompletions),
                models: vec![ModelDefinition {
                    id: "m1".to_string(),
                    api_key_id: None,
                    name: None,
                    api: None,
                    reasoning: true,
                    reasoning_levels: Vec::new(),
                    input: None,
                    context_window: None,
                    max_tokens: None,
                    compaction_keep_recent_tokens: None,
                    cost: None,
                    headers: None,
                    compat: None,
                    extra: std::collections::HashMap::new(),
                }],
                ..Default::default()
            },
        );
        let list = build_resolved_providers(&custom);
        assert_eq!(list.len(), 1);
        let gateway = list.iter().find(|p| p.id == "my-gw").unwrap();
        assert!(!gateway.is_builtin);
        let found = find_resolved_model(&list, "my-gw", "m1").unwrap();
        assert_eq!(found.base_url, "https://gw.example.com/v1");
        assert!(find_resolved_model(&list, "", "").is_none());
    }

    #[test]
    fn test_resolve_provider_retry_and_scoped_models() {
        use crate::config::models::{
            is_model_enabled, resolve_provider_retry, ApiProtocol, ResolvedProvider,
        };
        use crate::config::settings::RetrySettings;

        let providers = vec![
            ResolvedProvider {
                id: "p_none".to_string(),
                name: "NoRetry".to_string(),
                base_url: "https://example.com/v1".to_string(),
                api: ApiProtocol::OpenaiCompletions,
                retry_policy: Some("none".to_string()),
                auth_header: None,
                headers: Default::default(),
                compat: None,
                is_builtin: false,
                models: vec![],
            },
            ResolvedProvider {
                id: "p_aggr".to_string(),
                name: "Aggressive".to_string(),
                base_url: "https://example.com/v1".to_string(),
                api: ApiProtocol::OpenaiCompletions,
                retry_policy: Some("aggressive".to_string()),
                auth_header: None,
                headers: Default::default(),
                compat: None,
                is_builtin: false,
                models: vec![],
            },
            ResolvedProvider {
                id: "p_def".to_string(),
                name: "Default".to_string(),
                base_url: "https://example.com/v1".to_string(),
                api: ApiProtocol::OpenaiCompletions,
                retry_policy: Some("default".to_string()),
                auth_header: None,
                headers: Default::default(),
                compat: None,
                is_builtin: false,
                models: vec![],
            },
        ];

        let global = RetrySettings {
            enabled: Some(true),
            max_retries: Some(2),
            base_delay_ms: Some(1500),
            max_delay_ms: Some(15000),
        };
        let r_none = resolve_provider_retry(&providers, "p_none", Some(&global));
        assert!(!r_none.enabled);
        assert_eq!(r_none.max_retries, 0);

        let r_aggr = resolve_provider_retry(&providers, "p_aggr", Some(&global));
        assert!(r_aggr.enabled);
        assert!(r_aggr.max_retries >= 6);
        assert!(r_aggr.base_delay_ms <= 1000);
        assert!(r_aggr.max_delay_ms >= 30_000);

        let r_def = resolve_provider_retry(&providers, "p_def", Some(&global));
        assert!(r_def.enabled);
        assert_eq!(r_def.max_retries, 2);

        // Empty/None scoped models enables everything
        assert!(is_model_enabled(None, "p", "m"));
        assert!(is_model_enabled(Some(&[]), "p", "m"));

        let scope = vec!["anthropic/*".to_string(), "openai/gpt-5".to_string()];
        assert!(is_model_enabled(Some(&scope), "anthropic", "claude-sonnet"));
        assert!(is_model_enabled(Some(&scope), "openai", "gpt-5"));
        assert!(!is_model_enabled(Some(&scope), "openai", "gpt-4o"));
    }

    #[test]
    fn test_normalize_image_for_llm_downscales_oversized_png() {
        use crate::tools::read::{normalize_image_for_llm, MAX_IMAGE_EDGE};
        use image::{DynamicImage, GenericImageView, ImageFormat, RgbImage};
        use std::io::Cursor;

        let raw_img = RgbImage::new(2400, 1200);
        let mut png_bytes = Vec::new();
        DynamicImage::ImageRgb8(raw_img)
            .write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
            .unwrap();

        let norm = normalize_image_for_llm(&png_bytes, "image/png");
        assert!(norm.note.is_some());
        let decoded = image::load_from_memory(&norm.data).unwrap();
        let (w, h) = decoded.dimensions();
        assert!(w <= MAX_IMAGE_EDGE && h <= MAX_IMAGE_EDGE);
        assert_eq!(w, 2000);
        assert_eq!(h, 1000);
    }

    #[test]
    fn test_prepare_user_prompt_parts_inlines_at_files_and_ignores_emails() {
        use crate::commands::agent_cmd::prepare_user_prompt_parts;

        let dir = std::env::temp_dir().join(format!("pragent_at_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src").join("demo.txt"), "hello workspace\nline2").unwrap();

        let (text, imgs) = prepare_user_prompt_parts(
            &dir,
            "Please inspect @src/demo.txt, and contact user@example.com",
            Vec::new(),
        );
        assert!(imgs.is_empty());
        assert!(text.contains("<attached_files>"));
        assert!(text.contains(r#"<file path="src/demo.txt">"#));
        assert!(text.contains("hello workspace"));
        assert!(!text.contains("example.com\""));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_pasted_path_references_inline_only_workspace_files() {
        use crate::commands::agent_cmd::prepare_user_prompt_parts;

        let sandbox = std::env::temp_dir().join(format!("pragent_paste_{}", uuid::Uuid::new_v4()));
        let root = sandbox.join("workspace");
        let folder = root.join("目录 example");
        let file = root.join("带空格 example.txt");
        let outside = sandbox.join("outside.txt");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(&file, "selected file contents").unwrap();
        std::fs::write(folder.join("child.txt"), "not recursively loaded").unwrap();
        std::fs::write(&outside, "outside file contents").unwrap();

        let draft = [&file, &folder, &outside]
            .map(|path| format!("@\"{}\"", path.display()))
            .join(" ");
        let (prompt, images) = prepare_user_prompt_parts(&root, &draft, Vec::new());
        assert!(prompt.starts_with(&draft));
        assert_eq!(prompt.matches("<file path=").count(), 1);
        assert!(prompt.contains("selected file contents"));
        assert!(!prompt.contains("not recursively loaded"));
        assert!(!prompt.contains("outside file contents"));
        assert!(images.is_empty());

        std::fs::remove_file(folder.join("child.txt")).unwrap();
        std::fs::remove_file(file).unwrap();
        std::fs::remove_file(outside).unwrap();
        std::fs::remove_dir(folder).unwrap();
        std::fs::remove_dir(root).unwrap();
        std::fs::remove_dir(sandbox).unwrap();
    }

    #[test]
    fn test_staged_attachment_references_inline_without_widening_workspace() {
        use crate::commands::agent_cmd::prepare_user_prompt_parts;
        use crate::tools::resolve_workspace_read_path;
        use crate::tools::ToolContext;

        let _guard = TEST_ENV_LOCK.lock().unwrap();
        let sandbox = std::env::temp_dir().join(format!("pragent_staged_{}", uuid::Uuid::new_v4()));
        let root = sandbox.join("workspace");
        let agent = sandbox.join("agent");
        let staged_dir = agent.join("attachments").join("abc123");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&staged_dir).unwrap();
        let video = staged_dir.join("clip.mp4");
        std::fs::write(&video, [0u8, 1, 2, 3, b'v']).unwrap();
        let outside = sandbox.join("outside.mp4");
        std::fs::write(&outside, [0u8, 4, 5, 6, b'x']).unwrap();

        let prev = std::env::var("PRAGENT_AGENT_DIR").ok();
        std::env::set_var("PRAGENT_AGENT_DIR", &agent);

        let draft = format!("@\"{}\" @\"{}\"", video.display(), outside.display());
        let (prompt, images) = prepare_user_prompt_parts(&root, &draft, Vec::new());
        assert!(prompt.contains(&format!(
            "<file path=\"{}\" note=\"binary file skipped\" />",
            video.display()
        )));
        assert!(!prompt.contains(&format!("<file path=\"{}\"", outside.display())));
        assert!(images.is_empty());

        let ctx = ToolContext {
            cwd: root.clone(),
            ..Default::default()
        };
        assert!(resolve_workspace_read_path(&ctx, video.to_str().unwrap()).is_ok());
        assert!(resolve_workspace_read_path(&ctx, outside.to_str().unwrap()).is_err());

        match prev {
            Some(value) => std::env::set_var("PRAGENT_AGENT_DIR", value),
            None => std::env::remove_var("PRAGENT_AGENT_DIR"),
        }
        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn test_bash_execution_context_exclusion_and_html_export() {
        use crate::session::export::export_session_to_html;
        use crate::session::manager::SessionManager;
        use crate::session::schema::{DisplayEntry, SessionHeader, SessionPayload};

        let dir = std::env::temp_dir().join(format!("pragent_bash_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let sess_path = dir.join("sess.jsonl");
        let hdr = SessionHeader {
            worktree: None,
            record_type: "session".to_string(),
            version: 3,
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            cwd: dir.to_string_lossy().to_string(),
            parent_session: None,
            origin: None,
            delegation_depth: None,
        };
        std::fs::write(
            &sess_path,
            format!("{}\n", serde_json::to_string(&hdr).unwrap()),
        )
        .unwrap();
        let mut mgr = SessionManager::open(&sess_path).unwrap();

        mgr.append_payload(SessionPayload::BashExecution {
            command: "echo visible".to_string(),
            output: "visible\n".to_string(),
            exit_code: Some(0),
            cancelled: false,
            truncated: false,
            full_output_path: None,
            exclude_from_context: false,
        })
        .unwrap();

        mgr.append_payload(SessionPayload::BashExecution {
            command: "echo secret_cmd".to_string(),
            output: "hidden\n".to_string(),
            exit_code: Some(0),
            cancelled: false,
            truncated: false,
            full_output_path: None,
            exclude_from_context: true,
        })
        .unwrap();

        let built = mgr.build_context(&PiSettings::default());
        assert_eq!(built.display_entries.len(), 2);
        assert!(matches!(
            built.display_entries[0],
            DisplayEntry::BashExecution {
                exclude_from_context: false,
                ..
            }
        ));
        assert!(matches!(
            built.display_entries[1],
            DisplayEntry::BashExecution {
                exclude_from_context: true,
                ..
            }
        ));
        // Only the non-excluded `!` run reaches llm_messages
        assert_eq!(built.llm_messages.len(), 1);

        let html_path = dir.join("export.html");
        export_session_to_html(&mgr, &html_path).unwrap();
        let html = std::fs::read_to_string(&html_path).unwrap();
        assert!(html.contains("! echo visible"));
        assert!(html.contains("!! echo secret_cmd"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_split_turn_compaction_plan_and_previous_details() {
        use crate::config::models::ApiProtocol;
        use crate::llm::{AssistantContentPart, ToolResultContentPart};
        use crate::session::compaction::compute_compaction_plan;
        use crate::session::schema::{CompactionDetails, SessionLine, SessionPayload};

        let mk_msg = |id: &str, msg: AgentMessage| SessionLine {
            id: id.to_string(),
            parent_id: None,
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            payload: SessionPayload::Message { message: msg },
            raw_payload: None,
        };

        let path = vec![
            SessionLine {
                id: "c0".to_string(),
                parent_id: None,
                timestamp: "2026-01-01T00:00:00Z".to_string(),
                payload: SessionPayload::Compaction {
                    summary: "Prior work".to_string(),
                    first_kept_entry_id: "u1".to_string(),
                    tokens_before: 1000,
                    details: Some(CompactionDetails {
                        read_files: vec!["legacy.rs".to_string()],
                        modified_files: vec!["old_edit.rs".to_string()],
                    }),
                },
                raw_payload: None,
            },
            mk_msg(
                "u1",
                AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "Do big task".to_string(),
                    }],
                    timestamp: 1,
                },
            ),
            mk_msg(
                "a1",
                AgentMessage::Assistant {
                    content: vec![AssistantContentPart::ToolCall {
                        id: "tc1".to_string(),
                        name: "read".to_string(),
                        arguments: serde_json::json!({"path": "a.rs"}),
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "p".to_string(),
                    model: "m".to_string(),
                    usage: None,
                    stop_reason: None,
                    error_message: None,
                    timestamp: 2,
                },
            ),
            mk_msg(
                "tr1",
                AgentMessage::ToolResult {
                    tool_call_id: "tc1".to_string(),
                    tool_name: "read".to_string(),
                    content: vec![ToolResultContentPart::Text {
                        text: "x".repeat(800),
                    }],
                    is_error: false,
                    details: None,
                    timestamp: 3,
                },
            ),
            mk_msg(
                "a2",
                AgentMessage::Assistant {
                    content: vec![AssistantContentPart::Text {
                        text: "y".repeat(600),
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "p".to_string(),
                    model: "m".to_string(),
                    usage: None,
                    stop_reason: None,
                    error_message: None,
                    timestamp: 4,
                },
            ),
        ];

        // keep_recent_tokens = 120 (480 chars) lands in a2 -> split inside turn starting at u1!
        let plan = compute_compaction_plan(&path, 120).unwrap();
        assert!(plan.is_split_turn);
        assert_eq!(plan.first_kept_entry_id, "a2");
        assert_eq!(plan.prev_summary.as_deref(), Some("Prior work"));
        assert_eq!(plan.prev_details.read_files, vec!["legacy.rs".to_string()]);
        assert_eq!(plan.turn_prefix_entries.len(), 3); // u1, a1, tr1
        assert!(plan.history_entries.is_empty());
    }

    #[test]
    fn test_prompt_prefix_stability_cache_breakpoints_and_usage_normalization() {
        use crate::agent::system_prompt::build_system_prompt;
        use crate::config::models::{ApiProtocol, ResolvedModel};
        use crate::config::settings::ThinkingBudgets;
        use crate::llm::anthropic::build_anthropic_body;
        use crate::llm::openai_chat::build_openai_chat_body;
        use crate::llm::openai_responses::build_responses_body;
        use crate::llm::{
            apply_inclusive_prompt_usage, is_context_overflow_error, LlmRequest, TokenUsage,
            ToolDefinition,
        };
        use std::collections::HashMap;

        // build_system_prompt -> PiPaths::resolve() reads PRAGENT_AGENT_DIR; serialise with the
        // test that mutates it.
        let _guard = TEST_ENV_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("pragent_sys_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let p1 = build_system_prompt(&dir, None);
        std::thread::sleep(std::time::Duration::from_millis(25));
        let p2 = build_system_prompt(&dir, None);
        assert_eq!(
            p1, p2,
            "System prompt must remain byte-identical across turns"
        );
        let _ = std::fs::remove_dir_all(&dir);

        // Inclusive prompt usage normalization (OpenAI / DeepSeek / Gemini)
        let mut usage = TokenUsage::default();
        apply_inclusive_prompt_usage(&mut usage, 10_000, 500, 8_000, Some(10_500));
        assert_eq!(usage.input, 2_000);
        assert_eq!(usage.cache_read, 8_000);
        assert_eq!(usage.output, 500);
        assert_eq!(usage.input + usage.cache_read, 10_000);

        let tool_defs = vec![ToolDefinition {
            name: "read".to_string(),
            description: "Read file".to_string(),
            parameters: serde_json::json!({"type": "object"}),
        }];

        // Anthropic places cache_control on tools.last, system[0], and up to 2 message checkpoints
        let anth_model = ResolvedModel {
            id: "claude-sonnet-4-5".to_string(),
            name: "Claude".to_string(),
            provider: "anthropic".to_string(),
            api: ApiProtocol::AnthropicMessages,
            base_url: "https://api.anthropic.com".to_string(),
            reasoning: false,
            reasoning_levels: Vec::new(),
            supports_image: true,
            desktop_profile: Default::default(),
            context_window: 200_000,
            max_tokens: 8192,
            compaction_keep_recent_tokens: None,
            headers: HashMap::new(),
            auth_header: None,
            cost: None,
            compat: None,
        };
        let req = LlmRequest {
            model: anth_model,
            api_key: Some("k".to_string()),
            system_prompt: p1,
            messages: vec![
                AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "1".to_string(),
                    }],
                    timestamp: 1,
                },
                AgentMessage::Assistant {
                    content: vec![crate::llm::AssistantContentPart::Text {
                        text: "ok".to_string(),
                    }],
                    api: ApiProtocol::AnthropicMessages,
                    provider: "anthropic".to_string(),
                    model: "claude-sonnet-4-5".to_string(),
                    usage: None,
                    stop_reason: None,
                    error_message: None,
                    timestamp: 2,
                },
                AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "2".to_string(),
                    }],
                    timestamp: 3,
                },
            ],
            tools: tool_defs.clone(),
            thinking_level: ThinkingLevel::Off,
            thinking_budgets: ThinkingBudgets::default(),
            desktop_task: false,
            max_tokens_override: None,
            extra_headers: HashMap::new(),
            session_id: Some("sess-cache-123".to_string()),
        };

        let anth = build_anthropic_body(&req);
        assert_eq!(anth["system"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(anth["tools"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(
            anth["messages"][0]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert_eq!(
            anth["messages"][2]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );

        // OpenAI Responses & OpenAI Chat include prompt_cache_key for session affinity
        let resp_body = build_responses_body(&req);
        assert_eq!(resp_body["prompt_cache_key"], "sess-cache-123");

        let mut oai_req = req;
        oai_req.model.provider = "openai".to_string();
        oai_req.model.base_url = "https://api.openai.com/v1".to_string();
        let oai_body = build_openai_chat_body(&oai_req);
        assert_eq!(oai_body["prompt_cache_key"], "sess-cache-123");

        assert!(is_context_overflow_error(
            "This model's maximum context length is 128000 tokens"
        ));
        assert!(is_context_overflow_error(
            "prompt is too long: 210000 tokens > 200000 maximum"
        ));
        assert!(!is_context_overflow_error("rate limit exceeded"));
    }

    #[test]
    fn test_plan_mode_persistence_prompt_injection_and_tool_definition() {
        use crate::agent::system_prompt::{apply_plan_mode_guidance, build_system_prompt};
        use crate::session::manager::SessionManager;
        use crate::session::schema::{SessionHeader, SessionPayload};
        use crate::tools::exit_plan_mode_tool_definition;

        // build_system_prompt -> PiPaths::resolve() reads PRAGENT_AGENT_DIR.
        let _guard = TEST_ENV_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("pragent_plan_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let sess_path = dir.join("sess.jsonl");
        let hdr = SessionHeader {
            worktree: None,
            record_type: "session".to_string(),
            version: 3,
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            cwd: dir.to_string_lossy().to_string(),
            parent_session: None,
            origin: None,
            delegation_depth: None,
        };
        std::fs::write(
            &sess_path,
            format!("{}\n", serde_json::to_string(&hdr).unwrap()),
        )
        .unwrap();

        let mut mgr = SessionManager::open(&sess_path).unwrap();
        assert!(!mgr.build_context(&PiSettings::default()).plan_mode);

        mgr.append_payload(SessionPayload::PlanModeChange { plan_mode: true })
            .unwrap();
        let reopened = SessionManager::open(&sess_path).unwrap();
        assert!(reopened.build_context(&PiSettings::default()).plan_mode);
        assert!(
            reopened
                .to_loaded_state(&PiSettings::default(), 128_000)
                .plan_mode
        );

        let mut mgr2 = reopened;
        mgr2.append_payload(SessionPayload::PlanModeChange { plan_mode: false })
            .unwrap();
        assert!(!mgr2.build_context(&PiSettings::default()).plan_mode);
        assert!(mgr2
            .get_tree_nodes()
            .iter()
            .any(|n| n.entry_type == "plan_mode"));

        let base = build_system_prompt(&dir, None);
        let normal = apply_plan_mode_guidance(&base, false);
        assert_eq!(normal, base);
        let guided = apply_plan_mode_guidance(&base, true);
        assert!(guided.starts_with(&base));
        assert!(guided.contains("exit_plan_mode"));

        let tool_def = exit_plan_mode_tool_definition();
        assert_eq!(tool_def.name, "exit_plan_mode");
        assert_eq!(tool_def.parameters["required"][0], "plan");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_goal_mode_cas_persistence_and_round_limits() {
        use crate::session::goal::{
            advance_continuation_round, agent_create_goal, agent_update_goal, human_goal_action,
            AgentUpdateGoalArgs, GoalPhase,
        };
        use crate::session::manager::SessionManager;
        use crate::session::schema::{SessionHeader, SessionPayload};

        let g = agent_create_goal(None, "Fix all bugs and verify", Some(2), 256).unwrap();
        assert_eq!(g.phase, GoalPhase::Active);
        assert_eq!(g.revision, 1);
        assert_eq!(g.max_goal_rounds, 2);

        // Cannot create a second unfinished goal
        assert!(agent_create_goal(Some(&g), "Another", None, 256).is_err());

        // Advance rounds until cap hit
        let (g1, cont1) = advance_continuation_round(&g);
        assert!(cont1);
        assert_eq!(g1.rounds_used, 1);
        let (g2, cont2) = advance_continuation_round(&g1);
        assert!(cont2);
        assert_eq!(g2.rounds_used, 2);
        let (g3, cont3) = advance_continuation_round(&g2);
        assert!(!cont3);
        assert_eq!(g3.phase, GoalPhase::Blocked);
        assert_eq!(g3.blocked_code.as_deref(), Some("round-limit"));

        // Raising max_goal_rounds via edit clears round-limit block automatically
        let g4 = agent_update_goal(
            Some(&g3),
            AgentUpdateGoalArgs {
                goal_id: g3.goal_id.clone(),
                revision: g3.revision,
                action: "edit".to_string(),
                objective: None,
                max_goal_rounds: Some(10),
                blocked_reason: None,
                summary: None,
            },
        )
        .unwrap();
        assert_eq!(g4.phase, GoalPhase::Active);
        assert!(g4.blocked_code.is_none());

        // Stale revision rejected cleanly
        assert!(agent_update_goal(
            Some(&g4),
            AgentUpdateGoalArgs {
                goal_id: g4.goal_id.clone(),
                revision: g4.revision - 1,
                action: "pause".to_string(),
                objective: None,
                max_goal_rounds: None,
                blocked_reason: None,
                summary: None,
            },
        )
        .is_err());

        // Complete tolerates echoed unchanged objective/max_goal_rounds
        let done = agent_update_goal(
            Some(&g4),
            AgentUpdateGoalArgs {
                goal_id: g4.goal_id.clone(),
                revision: g4.revision,
                action: "complete".to_string(),
                objective: Some(g4.objective.clone()),
                max_goal_rounds: Some(10),
                blocked_reason: None,
                summary: Some("Verified cleanly".to_string()),
            },
        )
        .unwrap();
        assert_eq!(done.phase, GoalPhase::Complete);

        // Session JSONL persistence + clear
        let dir = std::env::temp_dir().join(format!("pragent_goal_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let sess_path = dir.join("sess.jsonl");
        let hdr = SessionHeader {
            worktree: None,
            record_type: "session".to_string(),
            version: 3,
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: "2026-01-01T00:00:00Z".to_string(),
            cwd: dir.to_string_lossy().to_string(),
            parent_session: None,
            origin: None,
            delegation_depth: None,
        };
        std::fs::write(
            &sess_path,
            format!("{}\n", serde_json::to_string(&hdr).unwrap()),
        )
        .unwrap();
        let mut mgr = SessionManager::open(&sess_path).unwrap();
        mgr.append_payload(SessionPayload::GoalUpdate {
            goal: Some(g4.clone()),
        })
        .unwrap();
        let reopened = SessionManager::open(&sess_path).unwrap();
        assert_eq!(
            reopened
                .build_context(&PiSettings::default())
                .goal_state
                .unwrap()
                .goal_id,
            g4.goal_id
        );
        let cleared = human_goal_action(Some(&g4), "clear", None, None, 256).unwrap();
        assert!(cleared.is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_unknown_session_payload_preserved_on_fork() {
        use crate::session::manager::SessionManager;
        use crate::session::schema::SessionPayload;

        let dir = std::env::temp_dir().join(format!("pragent_unknown_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        let header = serde_json::json!({
            "type": "session",
            "version": 3,
            "id": "s1",
            "timestamp": "2026-01-01T00:00:00Z",
            "cwd": dir.to_string_lossy()
        });
        let user = serde_json::json!({
            "id": "u1",
            "parentId": null,
            "timestamp": "2026-01-01T00:00:00Z",
            "type": "message",
            "message": {
                "role": "user",
                "content": [{ "type": "text", "text": "hello" }],
                "timestamp": 1
            }
        });
        let custom = serde_json::json!({
            "id": "x1",
            "parentId": "u1",
            "timestamp": "2026-01-01T00:00:00Z",
            "type": "extension_foo",
            "foo": "bar",
            "nested": { "x": 1 }
        });
        std::fs::write(
            &path,
            format!(
                "{}\n{}\n{}\n",
                serde_json::to_string(&header).unwrap(),
                serde_json::to_string(&user).unwrap(),
                serde_json::to_string(&custom).unwrap()
            ),
        )
        .unwrap();

        let mut mgr = SessionManager::open(&path).unwrap();
        assert!(matches!(mgr.entries[1].payload, SessionPayload::Unknown));
        mgr.persist = false;
        let forked = mgr.fork_from("x1").unwrap();
        let raw = forked.entries[1].raw_payload.as_ref().unwrap();
        assert_eq!(raw.get("foo").and_then(|v| v.as_str()), Some("bar"));
        assert_eq!(raw.pointer("/nested/x").and_then(|v| v.as_u64()), Some(1));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn test_auth_dpapi_and_openai_compat_flags() {
        use crate::config::auth::{AuthCredential, AuthStore};
        use crate::config::models::{
            build_resolved_providers, ApiProtocol, ModelDefinition, ModelsConfig, OpenAiCompat,
            ProviderConfig,
        };
        use crate::llm::openai_chat::build_openai_chat_body;
        use crate::llm::{AgentMessage, LlmRequest, UserContentPart};
        use std::collections::HashMap;

        let dir = std::env::temp_dir().join(format!("pragent_auth_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let auth_path = dir.join("auth.json");
        let mut store = AuthStore::default();
        store.entries.insert(
            "acme".to_string(),
            AuthCredential::ApiKey {
                key: "sk-super-secret-value-123".to_string(),
            },
        );
        store.save(&auth_path).unwrap();

        let raw_disk = std::fs::read_to_string(&auth_path).unwrap();
        assert!(!raw_disk.contains("sk-super-secret-value-123"));
        assert!(raw_disk.contains(if cfg!(windows) {
            "dpapi:v1:"
        } else {
            "keyring:v1:"
        }));

        let reloaded = AuthStore::load(&auth_path).unwrap();
        let (resolved_key, src) = reloaded
            .resolve_api_key("acme", &ModelsConfig::default())
            .unwrap();
        assert_eq!(resolved_key, "sk-super-secret-value-123");
        assert_eq!(src, "auth.json");

        let mut cfg = ModelsConfig::default();
        cfg.providers.insert(
            "acme".to_string(),
            ProviderConfig {
                base_url: "https://example.invalid/v1".to_string(),
                api: Some(ApiProtocol::OpenaiCompletions),
                auth_header: Some(false),
                compat: Some(OpenAiCompat {
                    supports_developer_role: Some(true),
                    max_tokens_field: Some("max_completion_tokens".to_string()),
                    supports_usage_in_streaming: Some(false),
                    supports_store: Some(false),
                    ..Default::default()
                }),
                models: vec![ModelDefinition {
                    id: "o3-mock".to_string(),
                    api_key_id: None,
                    name: None,
                    api: None,
                    reasoning: true,
                    reasoning_levels: vec![],
                    input: None,
                    context_window: None,
                    max_tokens: Some(4096),
                    compaction_keep_recent_tokens: None,
                    cost: None,
                    headers: None,
                    compat: None,
                    extra: HashMap::new(),
                }],
                ..Default::default()
            },
        );
        let resolved_providers = build_resolved_providers(&cfg);
        let model = resolved_providers[0].models[0].clone();
        assert_eq!(model.auth_header, Some(false));
        let body = build_openai_chat_body(&LlmRequest {
            model,
            api_key: None,
            system_prompt: "SYS".to_string(),
            messages: vec![AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "hi".to_string(),
                }],
                timestamp: 1,
            }],
            tools: vec![],
            thinking_level: ThinkingLevel::Medium,
            thinking_budgets: crate::config::settings::ThinkingBudgets::default(),
            desktop_task: false,
            max_tokens_override: None,
            extra_headers: HashMap::new(),
            session_id: None,
        });
        assert_eq!(body["messages"][0]["role"], "developer");
        assert_eq!(body["max_completion_tokens"], 4096);
        assert!(body.get("max_tokens").is_none());
        assert!(body.get("stream_options").is_none());
        assert_eq!(body["store"], false);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_sandbox_paths_and_untrusted_project_isolation() {
        use crate::config::settings::{merge_settings, PiSettings};
        use crate::resources::agents_md::load_system_override;
        use crate::resources::prompts::expand_prompt_template;
        use crate::tools::{resolve_workspace_read_path, resolve_workspace_write_path};
        use crate::workspace::ensure_write_path_within_workspace;
        use std::collections::HashMap;

        // load_system_override -> PiPaths::resolve() reads PRAGENT_AGENT_DIR.
        let _guard = TEST_ENV_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("pragent_sec_{}", uuid::Uuid::new_v4()));
        let ws = dir.join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        // 1. Write/read traversal attempts outside workspace must be rejected
        let ctx = ToolContext {
            cwd: ws.clone(),
            ..Default::default()
        };
        assert!(resolve_workspace_read_path(&ctx, "../outside_secret.txt").is_err());
        assert!(resolve_workspace_write_path(&ctx, "../outside_write.txt").is_err());
        assert!(ensure_write_path_within_workspace(&ws, &ws.join("../escape.txt")).is_err());
        assert!(resolve_workspace_write_path(&ctx, "nested/new_file.txt").is_ok());

        // Full Access permission lifts the boundary for every built-in tool, matching `bash`:
        // an existing outside file becomes readable, and an outside write target resolves.
        let full_ctx = ToolContext {
            allow_outside_workspace: true,
            ..ctx.clone()
        };
        let outside_file = dir.join("outside_secret.txt");
        std::fs::write(&outside_file, "secret").unwrap();
        assert!(resolve_workspace_read_path(&full_ctx, outside_file.to_str().unwrap()).is_ok());
        assert!(resolve_workspace_read_path(&full_ctx, "missing/nope.txt").is_err());
        assert!(resolve_workspace_write_path(&full_ctx, "../outside_write.txt").is_ok());

        // 2. Untrusted project settings cannot override shell_path, default_tools,
        //    subagent limits, or the goal round cap
        let global = PiSettings {
            shell_path: Some("/bin/bash".to_string()),
            default_tools: Some(vec!["read".to_string(), "ls".to_string()]),
            hide_thinking_block: Some(false),
            project_doc_max_bytes: Some(16384),
            project_doc_fallback_filenames: Some(vec!["CLAUDE.md".to_string()]),
            enable_codex_global_guidance: Some(false),
            default_max_goal_rounds: Some(12),
            unknown_fields: HashMap::from([(
                "permissionMode".into(),
                serde_json::json!("confirm"),
            )]),
            ..Default::default()
        };
        let mut unknown = HashMap::new();
        unknown.insert("customFlag".to_string(), serde_json::json!(true));
        unknown.insert("permissionMode".to_string(), serde_json::json!("full"));
        let untrusted_project = PiSettings {
            shell_path: Some("cmd.exe".to_string()),
            default_tools: Some(vec!["bash".to_string()]),
            hide_thinking_block: Some(true),
            default_model: Some("custom-model".to_string()),
            project_doc_max_bytes: Some(999999),
            project_doc_fallback_filenames: Some(vec!["SECRET.md".to_string()]),
            enable_codex_global_guidance: Some(true),
            default_max_goal_rounds: Some(1000),
            unknown_fields: unknown,
            ..Default::default()
        };
        let merged = merge_settings(&global, Some(&untrusted_project));
        // Legacy global permissionMode is retained as an unknown field, never as runtime policy.
        assert_eq!(
            merged.unknown_fields["permissionMode"],
            serde_json::json!("confirm")
        );
        assert_eq!(merged.shell_path.as_deref(), Some("/bin/bash"));
        assert_eq!(
            merged.default_tools,
            Some(vec!["read".to_string(), "ls".to_string()])
        );
        assert_eq!(merged.default_max_goal_rounds, Some(12));
        assert_eq!(merged.project_doc_max_bytes, Some(16384));
        assert_eq!(
            merged.project_doc_fallback_filenames,
            Some(vec!["CLAUDE.md".to_string()])
        );
        assert_eq!(merged.enable_codex_global_guidance, Some(false));
        // Non-privileged UI/model preferences can still merge
        assert_eq!(merged.hide_thinking_block, Some(true));
        assert_eq!(merged.default_model.as_deref(), Some("custom-model"));

        // 3. Project .pragent/SYSTEM.md and APPEND_SYSTEM.md must not be loaded by load_system_override
        let pragent_ws = ws.join(".pragent");
        std::fs::create_dir_all(&pragent_ws).unwrap();
        let sentinel_sys = "__UNTRUSTED_PROJECT_SYSTEM_OVERRIDE__";
        let sentinel_app = "__UNTRUSTED_PROJECT_APPEND_OVERRIDE__";
        std::fs::write(pragent_ws.join("SYSTEM.md"), sentinel_sys).unwrap();
        std::fs::write(pragent_ws.join("APPEND_SYSTEM.md"), sentinel_app).unwrap();
        let (sys_ov, app_ov) = load_system_override(&ws);
        assert!(sys_ov.as_deref() != Some(sentinel_sys));
        assert!(app_ov.as_deref() != Some(sentinel_app));

        // 4. Single-pass prompt expansion prevents double-expansion injection
        let expanded = expand_prompt_template("First=$1 All=$ARGUMENTS Slice=${@:2}", "$2 tail");
        assert_eq!(expanded, "First=$2 All=$2 tail Slice=tail");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_compaction_metadata_gap_and_failed_tool_exclusion() {
        use crate::config::models::ApiProtocol;
        use crate::config::settings::ThinkingLevel;
        use crate::llm::{
            AgentMessage, AssistantContentPart, StopReason, ToolResultContentPart, UserContentPart,
        };
        use crate::session::compaction::prepare_compaction_job;
        use crate::session::manager::SessionManager;
        use crate::session::schema::SessionPayload;

        let dir = std::env::temp_dir().join(format!("pragent_cmp_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut mgr =
            SessionManager::create_in_memory(&dir, "mock", "m1", ThinkingLevel::Off, None).unwrap();

        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "Turn 1 inspect and edit files".to_string(),
                }],
                timestamp: 1,
            },
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::Assistant {
                content: vec![
                    AssistantContentPart::ToolCall {
                        id: "tc_read_ok".to_string(),
                        name: "read".to_string(),
                        arguments: serde_json::json!({ "path": "good_read.rs" }),
                    },
                    AssistantContentPart::ToolCall {
                        id: "tc_write_fail".to_string(),
                        name: "write".to_string(),
                        arguments: serde_json::json!({ "path": "failed_write.rs", "content": "x" }),
                    },
                ],
                api: ApiProtocol::OpenaiCompletions,
                provider: "mock".to_string(),
                model: "m1".to_string(),
                usage: None,
                stop_reason: Some(StopReason::ToolUse),
                error_message: None,
                timestamp: 2,
            },
        })
        .unwrap();
        // Metadata gap between Assistant ToolCall and ToolResult
        mgr.append_payload(SessionPayload::ThinkingLevelChange {
            thinking_level: ThinkingLevel::High,
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::ToolResult {
                tool_call_id: "tc_read_ok".to_string(),
                tool_name: "read".to_string(),
                content: vec![ToolResultContentPart::Text {
                    text: "fn main() {}".to_string(),
                }],
                is_error: false,
                details: None,
                timestamp: 3,
            },
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::ToolResult {
                tool_call_id: "tc_write_fail".to_string(),
                tool_name: "write".to_string(),
                content: vec![ToolResultContentPart::Text {
                    text: "permission denied".to_string(),
                }],
                is_error: true,
                details: None,
                timestamp: 4,
            },
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "Turn 2 final question with enough characters to exceed the keep threshold cleanly".to_string(),
                }],
                timestamp: 5,
            },
        })
        .unwrap();
        mgr.append_payload(SessionPayload::Message {
            message: AgentMessage::Assistant {
                content: vec![AssistantContentPart::Text {
                    text: "Final answer detailing all verified outcomes and ensuring cut lands inside turn 2.".to_string(),
                }],
                api: ApiProtocol::OpenaiCompletions,
                provider: "mock".to_string(),
                model: "m1".to_string(),
                usage: None,
                stop_reason: Some(StopReason::Stop),
                error_message: None,
                timestamp: 6,
            },
        })
        .unwrap();

        let job = prepare_compaction_job(&mgr, 35).unwrap();
        assert!(
            job.details.read_files.contains(&"good_read.rs".to_string()),
            "successful read tool should be recorded in read_files: {:?}",
            job.details.read_files
        );
        assert!(
            !job.details
                .modified_files
                .contains(&"failed_write.rs".to_string()),
            "errored write tool must not be recorded in modified_files: {:?}",
            job.details.modified_files
        );

        // Also force a mid-tool cut across the metadata entry by keeping enough tokens to reach ToolResult(tc_write_fail)
        let boundary_job = prepare_compaction_job(&mgr, 55).unwrap();
        let path = mgr.active_path_entries();
        let kept_pos = path
            .iter()
            .position(|e| e.id == boundary_job.plan.first_kept_entry_id)
            .unwrap();
        assert!(
            matches!(
                &path[kept_pos].payload,
                SessionPayload::Message {
                    message: AgentMessage::Assistant { content, .. }
                } if content.iter().any(|p| matches!(p, AssistantContentPart::ToolCall { id, .. } if id == "tc_read_ok"))
            ),
            "cut boundary across ThinkingLevelChange metadata must back up to Assistant ToolCall (kept_pos={kept_pos})"
        );
        assert!(
            !matches!(
                path[kept_pos].payload,
                SessionPayload::Message {
                    message: AgentMessage::ToolResult { .. }
                }
            ),
            "compaction keep boundary must not start directly on an orphaned ToolResult"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_subagent_names_paths_and_sibling_reservations() {
        use crate::subagent::names::{
            agent_address, is_valid_agent_name, join_agent_path, parent_agent_path,
            SiblingNameReservations,
        };
        use std::collections::HashSet;

        assert!(is_valid_agent_name("worker-1"));
        assert!(is_valid_agent_name("a"));
        assert!(!is_valid_agent_name("lead"));
        assert!(!is_valid_agent_name("Lead"));
        assert!(!is_valid_agent_name("1worker"));
        assert!(!is_valid_agent_name("-worker"));
        assert!(!is_valid_agent_name("a_b"));
        assert!(!is_valid_agent_name(&"x".repeat(33)));

        assert_eq!(join_agent_path(None, Some("alpha")), None);
        assert_eq!(
            join_agent_path(Some(""), Some("alpha")),
            Some("alpha".into())
        );
        assert_eq!(
            join_agent_path(Some("alpha"), Some("beta")),
            Some("alpha/beta".into())
        );
        assert_eq!(agent_address(Some(""), "root-id"), "lead");
        assert_eq!(agent_address(Some("alpha/beta"), "id"), "alpha/beta");
        assert_eq!(parent_agent_path("alpha/beta"), "alpha");
        assert_eq!(parent_agent_path("alpha"), "");

        let res = SiblingNameReservations::new();
        let mut committed = HashSet::new();
        committed.insert("agent-1".to_string());

        let g1 = res.reserve("p1", &committed, None).unwrap();
        assert_eq!(g1.name(), "agent-2");
        let g2 = res.reserve("p1", &committed, Some("reviewer")).unwrap();
        assert_eq!(g2.name(), "reviewer");
        let dup = res.reserve("p1", &committed, Some("reviewer")).unwrap_err();
        assert!(dup.contains("DUPLICATE_AGENT_NAME"));

        drop(g2);
        let g2_reacquired = res.reserve("p1", &committed, Some("reviewer")).unwrap();
        assert_eq!(g2_reacquired.name(), "reviewer");
    }

    #[test]
    fn test_subagent_session_prefix_fork_history_exclusion_and_compaction() {
        use crate::config::models::ApiProtocol;
        use crate::config::settings::{PiSettings, ThinkingLevel};
        use crate::llm::{AssistantContentPart, StopReason, UserContentPart};
        use crate::session::manager::SessionManager;
        use crate::session::path::list_sessions_in_root;
        use crate::session::schema::{MessageSource, SessionPayload};

        let dir = std::env::temp_dir().join(format!("pragent_sub_sess_{}", uuid::Uuid::new_v4()));
        let ws = dir.join("ws");
        let sess_dir = dir.join("sessions");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&sess_dir).unwrap();

        let mut parent = SessionManager::create_with_options(
            &ws,
            Some(&sess_dir),
            true,
            "mock",
            "m1",
            ThinkingLevel::Off,
            None,
        )
        .unwrap();

        // Turn 1: complete balanced turn
        parent
            .append_payload(SessionPayload::Message {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "Turn 1 user".to_string(),
                    }],
                    timestamp: 1,
                },
            })
            .unwrap();
        parent
            .append_payload(SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::Text {
                        text: "Turn 1 assistant".to_string(),
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "mock".to_string(),
                    model: "m1".to_string(),
                    usage: None,
                    stop_reason: Some(StopReason::Stop),
                    error_message: None,
                    timestamp: 2,
                },
            })
            .unwrap();
        parent
            .append_payload(SessionPayload::SubagentCatalog {
                child_id: "older-child".to_string(),
                name: "old".to_string(),
                label: "old child".to_string(),
                mode: "spawn".to_string(),
                provider: "mock".to_string(),
                model_id: "m1".to_string(),
                created_at: 3,
            })
            .unwrap();

        // Turn 2: in-flight tool call without toolResult yet (must be excluded from fork prefix!)
        parent
            .append_payload(SessionPayload::Message {
                message: AgentMessage::Assistant {
                    content: vec![AssistantContentPart::ToolCall {
                        id: "tc_inflight_fork".to_string(),
                        name: "subagent_fork".to_string(),
                        arguments: serde_json::json!({ "description": "d", "prompt": "p" }),
                    }],
                    api: ApiProtocol::OpenaiCompletions,
                    provider: "mock".to_string(),
                    model: "m1".to_string(),
                    usage: None,
                    stop_reason: Some(StopReason::ToolUse),
                    error_message: None,
                    timestamp: 4,
                },
            })
            .unwrap();

        let prefix = parent.completed_turn_prefix();
        assert_eq!(prefix.len(), 4);
        assert!(
            !prefix.iter().any(|e| matches!(
                &e.payload,
                SessionPayload::Message {
                    message: AgentMessage::Assistant { content, .. }
                } if content.iter().any(|p| matches!(p, AssistantContentPart::ToolCall { id, .. } if id == "tc_inflight_fork"))
            )),
            "completed_turn_prefix must exclude parent's unfinished tool-calling turn"
        );

        let mut child = SessionManager::create_subagent_child(
            &ws,
            true,
            parent.file_path.parent(),
            &parent.header.id,
            1,
            "mock",
            "m1",
            ThinkingLevel::Off,
            &prefix,
            SessionPayload::SubagentDescriptor {
                mode: "fork".to_string(),
                label: "fork child".to_string(),
                agent_provider: "mock".to_string(),
                agent_model: "m1".to_string(),
                thinking_level: ThinkingLevel::Off,
                inherited_entry_count: prefix.len(),
                permission_mode: Some("readOnly".to_string()),
            },
            None,
        )
        .unwrap();
        assert_eq!(child.header.origin.as_deref(), Some("subagent"));
        assert_eq!(child.header.delegation_depth, Some(1));
        assert!(child.own_subagent_catalog().is_empty());

        child
            .append_payload(SessionPayload::SubagentMessage {
                message: AgentMessage::User {
                    content: vec![UserContentPart::Text {
                        text: "Delegated task".to_string(),
                    }],
                    timestamp: 5,
                },
                source: MessageSource::AgentMessage {
                    sender_session_id: parent.header.id.clone(),
                    sender_name: "lead".to_string(),
                },
            })
            .unwrap();

        let ctx = child.build_context(&PiSettings::default());
        assert_eq!(ctx.llm_messages.len(), 3);
        assert!(matches!(
            ctx.display_entries.last(),
            Some(crate::session::schema::DisplayEntry::Message {
                source: Some(src),
                ..
            }) if matches!(&**src, MessageSource::AgentMessage { .. })
        ));

        // Settlement records: latest wins, invisible to the LLM context, durable across reopen.
        assert!(child.own_subagent_settlement().is_none());
        for (status, started, finished) in [("error", 10, 20), ("completed", 30, 45)] {
            child
                .append_payload(SessionPayload::SubagentSettled {
                    status: status.to_string(),
                    started_at: started,
                    finished_at: finished,
                })
                .unwrap();
        }
        let expected = crate::session::manager::SubagentSettlementRecord {
            status: "completed".to_string(),
            started_at: 30,
            finished_at: 45,
        };
        assert_eq!(child.own_subagent_settlement(), Some(expected.clone()));
        assert_eq!(
            child
                .build_context(&PiSettings::default())
                .llm_messages
                .len(),
            3
        );
        let reopened = SessionManager::open(&child.file_path).unwrap();
        assert_eq!(reopened.own_subagent_settlement(), Some(expected));

        // User history listing must exclude child subagent files while showing parent session
        let all = list_sessions_in_root(&sess_dir, true, 50).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].session_id, parent.header.id);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_subagent_messages_and_settings_isolation() {
        use crate::config::settings::{merge_settings, PiSettings, SubagentSettings};
        use crate::subagent::messages::{
            build_delegation_guidance_section, build_depth_limit_notice, build_identity_context,
            create_settlement_notice, format_agent_message_text,
        };

        let global = PiSettings {
            subagent: Some(SubagentSettings {
                enabled: Some(true),
                max_depth: Some(1),
                max_active_subagents: Some(4),
                model_selection: Some(false),
                ..Default::default()
            }),
            ..Default::default()
        };
        let untrusted_project = PiSettings {
            subagent: Some(SubagentSettings {
                enabled: Some(true),
                max_depth: Some(99),
                max_active_subagents: Some(999),
                model_selection: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        };
        let merged = merge_settings(&global, Some(&untrusted_project));
        let eff = merged.subagent.unwrap();
        assert_eq!(eff.effective_max_depth(), 1);
        assert_eq!(eff.effective_max_active(), 4);
        assert!(!eff.allows_model_selection());

        let guidance = build_delegation_guidance_section(&["subagent", "subagent_fork"], 4);
        assert!(guidance.contains("(limit: 4)"));
        assert!(build_depth_limit_notice("subagent", 1, 1).contains("remaining levels 0"));
        let id_ctx = build_identity_context("alpha/beta", Some("alpha"), true, true);
        assert!(id_ctx.contains("Your name is \"alpha/beta\""));
        assert!(id_ctx.contains("list_agents"));
        assert_eq!(
            format_agent_message_text("lead", "check"),
            "Agent lead sent a message: check"
        );

        let (text_with_ans, _src1) = create_settlement_notice(
            "c1",
            "worker",
            "completed",
            Some("Final finding"),
            None,
            true,
            false,
        );
        assert!(text_with_ans.contains("Final finding"));
        let (text_omitted, _src2) = create_settlement_notice(
            "c1",
            "worker",
            "completed",
            Some("Final finding"),
            None,
            true,
            true,
        );
        assert!(!text_omitted.contains("Final finding"));
        assert!(text_omitted.contains("closing message is omitted"));
    }

    #[test]
    fn test_updater_error_normalization_and_ui_prefs_auto_check() {
        use crate::commands::updater_cmd::normalize_updater_error_message;
        use crate::config::ui_prefs::UiPreferences;

        assert!(UiPreferences::default().auto_check_updates);
        assert!(normalize_updater_error_message("HTTP 404 Not Found").contains("latest.json"));
        assert!(
            normalize_updater_error_message("invalid signature mismatch").contains("签名或公钥")
        );
        assert!(
            normalize_updater_error_message("request timed out").contains("连接 GitHub 更新服务器")
        );
    }

    #[test]
    fn test_cache_ttl_prompt_retention_and_transient_mode_reminder() {
        use crate::agent::system_prompt::{build_system_prompt, build_transient_mode_reminder};
        use crate::config::models::{ApiProtocol, OpenAiCompat, ResolvedModel};
        use crate::config::settings::{ThinkingBudgets, ThinkingLevel};
        use crate::llm::anthropic::build_anthropic_body;
        use crate::llm::openai_responses::build_responses_body;
        use crate::llm::{AgentMessage, LlmRequest, UserContentPart};
        use std::collections::HashMap;

        // build_system_prompt -> PiPaths::resolve() reads PRAGENT_AGENT_DIR.
        let _guard = TEST_ENV_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("pragent_cache_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let base_prompt = build_system_prompt(&dir, None);

        // Transient reminder sits outside static system prompt when Plan Mode is enabled
        assert!(build_transient_mode_reminder(false, None).is_none());
        let plan_rem = build_transient_mode_reminder(true, None).expect("plan reminder");
        assert!(plan_rem.contains("<system-reminder>"));
        assert!(plan_rem.contains("DO NOT mention"));
        assert!(plan_rem.contains("exit_plan_mode"));
        assert!(!base_prompt.contains("Plan Mode (Active)"));

        // Mid-loop tool steps skip repeating unchanged timeline plan snapshots
        let sample_view = crate::session::timeline::TimelineView {
            active_tree_id: Some("t1".to_string()),
            trees: vec![crate::session::timeline::TimelineTree {
                id: "t1".to_string(),
                title: "Review".to_string(),
                description: String::new(),
                tasks: Vec::new(),
                created_at: 1,
                last_task_update: None,
            }],
            annotations: Vec::new(),
            reports: Vec::new(),
            error: None,
        };
        assert!(
            crate::agent::timeline_exec::build_timeline_turn_reminder(&sample_view, 1, 24, false)
                .is_none(),
            "intermediate tool steps without open discussions or stale checkpoints should stay silent"
        );
        let start_tl =
            crate::agent::timeline_exec::build_timeline_turn_reminder(&sample_view, 1, 24, true)
                .expect("turn-start snapshot");
        assert!(start_tl.contains("<timeline_state>"));
        assert!(!start_tl.contains("not a new request"));

        // Anthropic 1h cache TTL opt-in
        let req_1h = LlmRequest {
            model: ResolvedModel {
                id: "claude-sonnet-4-5".to_string(),
                name: "Claude Sonnet 4.5".to_string(),
                provider: "anthropic".to_string(),
                api: ApiProtocol::AnthropicMessages,
                base_url: "https://api.anthropic.com".to_string(),
                reasoning: false,
                reasoning_levels: vec![],
                supports_image: true,
                desktop_profile: Default::default(),
                context_window: 200_000,
                max_tokens: 8192,
                compaction_keep_recent_tokens: None,
                headers: HashMap::new(),
                auth_header: None,
                cost: None,
                compat: Some(OpenAiCompat {
                    cache_ttl: Some("1h".to_string()),
                    ..Default::default()
                }),
            },
            api_key: Some("k".to_string()),
            system_prompt: base_prompt,
            messages: vec![AgentMessage::User {
                content: vec![UserContentPart::Text {
                    text: "hi".to_string(),
                }],
                timestamp: 1,
            }],
            tools: vec![],
            thinking_level: ThinkingLevel::Off,
            thinking_budgets: ThinkingBudgets::default(),
            desktop_task: false,
            max_tokens_override: None,
            extra_headers: HashMap::new(),
            session_id: Some("sess-1h".to_string()),
        };
        let body_1h = build_anthropic_body(&req_1h);
        assert_eq!(body_1h["system"][0]["cache_control"]["ttl"], "1h");

        // OpenAI Responses sends 24h retention automatically on supported OpenAI models
        let mut req_resp = req_1h;
        req_resp.model.provider = "openai".to_string();
        req_resp.model.id = "gpt-5".to_string();
        req_resp.model.base_url = "https://api.openai.com/v1".to_string();
        req_resp.model.api = ApiProtocol::OpenaiResponses;
        req_resp.model.compat = None;
        let resp_body = build_responses_body(&req_resp);
        assert_eq!(resp_body["prompt_cache_retention"], "24h");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_bash_overflow_log_whitelist_and_upgraded_read_edit_grep() {
        use crate::tools::bash::bash_logs_dir;
        use crate::tools::grep::GrepTool;
        use crate::tools::resolve_workspace_read_path;

        // bash_logs_dir() is %TEMP%/pragent-bash-logs (no env), but the read whitelist in
        // resolve_workspace_read_path calls PiPaths::resolve() for the global skills dir.
        // Only section 1 touches env; release the lock before the awaited tool calls below.
        let dir = std::env::temp_dir().join(format!("pragent_tools_{}", uuid::Uuid::new_v4()));
        let ws = dir.join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        // 1. bash_logs_dir files are readable by `read` while unrelated external files stay blocked
        {
            let _guard = TEST_ENV_LOCK.lock().unwrap();
            let logs_dir = bash_logs_dir();
            std::fs::create_dir_all(&logs_dir).unwrap();
            let bash_log = logs_dir.join(format!("pi-bash-{}.log", uuid::Uuid::new_v4()));
            std::fs::write(&bash_log, "ok-line-1\nok-line-2\n").unwrap();
            let outside = dir.join("secret.txt");
            std::fs::write(&outside, "secret").unwrap();

            let ctx = ToolContext {
                cwd: ws.clone(),
                ..Default::default()
            };
            assert!(resolve_workspace_read_path(&ctx, bash_log.to_str().unwrap()).is_ok());
            assert!(resolve_workspace_read_path(&ctx, outside.to_str().unwrap()).is_err());
            let _ = std::fs::remove_file(&bash_log);
        }

        // MSYS drive path translation check on Windows
        #[cfg(windows)]
        {
            use crate::tools::resolve_tool_path;

            let translated = resolve_tool_path(&ws, "/e/PRAgent/Cargo.toml");
            assert_eq!(
                translated,
                std::path::PathBuf::from(r"E:\PRAgent\Cargo.toml")
            );
            let non_drive = resolve_tool_path(&ws, "/Users/me/app");
            let non_drive_norm = non_drive.to_string_lossy().replace('\\', "/");
            assert!(!non_drive_norm.starts_with("U:"));
            assert!(non_drive_norm.ends_with("/Users/me/app"));
        }

        // 2. Read adds 1-indexed line prefixes; Edit handles replaceAll & diagnostic errors
        let src = ws.join("code.rs");
        std::fs::write(&src, "let foo = 1;\nlet bar = foo + 1;\nlet baz = foo;\n").unwrap();
        let ctx = ToolContext {
            cwd: ws.clone(),
            supports_image: false,
            shell_path_override: None,
            output_tx: None,
            allow_outside_workspace: false,
            strict_workspace_reads: false,
            file_rewind: None,
            edit_snapshots: None,
            jobs: None,
            web_search: None,
            ..Default::default()
        };

        let read_out = ReadTool
            .execute(
                serde_json::json!({ "path": "code.rs" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let crate::llm::ToolResultContentPart::Text { text: read_txt } = &read_out.content[0]
        else {
            panic!("expected read text");
        };
        assert!(read_txt.contains("1| let foo = 1;"));
        assert!(read_txt.contains("3| let baz = foo;"));

        // Multi-match without replaceAll reports line numbers
        let dup_err = EditTool
            .execute(
                serde_json::json!({ "path": "code.rs", "oldText": "foo", "newText": "qux" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(dup_err.is_error);
        let crate::llm::ToolResultContentPart::Text { text: dup_msg } = &dup_err.content[0] else {
            panic!("expected error text");
        };
        assert!(dup_msg.contains("line 1") && dup_msg.contains("line 2"));

        // Line-number prefix mistake triggers tailored hint
        let prefix_err = EditTool
            .execute(
                serde_json::json!({ "path": "code.rs", "oldText": "1| let foo = 1;", "newText": "let foo = 2;" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(prefix_err.is_error);
        let crate::llm::ToolResultContentPart::Text { text: prefix_msg } = &prefix_err.content[0]
        else {
            panic!("expected error text");
        };
        assert!(prefix_msg.contains("prefixes from `read`"));

        // replaceAll updates every match cleanly
        let ok_all = EditTool
            .execute(
                serde_json::json!({ "path": "code.rs", "oldText": "foo", "newText": "qux", "replaceAll": true }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!ok_all.is_error);
        assert_eq!(ok_all.details.as_ref().unwrap()["replacements"], 3);
        let updated = std::fs::read_to_string(&src).unwrap();
        assert_eq!(
            updated,
            "let qux = 1;\nlet bar = qux + 1;\nlet baz = qux;\n"
        );

        // 3. Grep streaming `files` & `count` modes
        let grep_files = GrepTool
            .execute(
                serde_json::json!({ "pattern": "qux", "mode": "files" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(!grep_files.is_error);
        let crate::llm::ToolResultContentPart::Text { text: gf_txt } = &grep_files.content[0]
        else {
            panic!("expected text");
        };
        assert_eq!(gf_txt.trim(), "code.rs");

        let grep_count = GrepTool
            .execute(
                serde_json::json!({ "pattern": "qux", "mode": "count" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let crate::llm::ToolResultContentPart::Text { text: gc_txt } = &grep_count.content[0]
        else {
            panic!("expected text");
        };
        assert_eq!(gc_txt.trim(), "code.rs: 3");

        // 4. Write protects GBK/UTF-16LE from silent transcoding; Read exact line count, encoding notice & long-line fold; Grep binary & limit validation
        let gbk_bytes: [u8; 6] = [0xD6, 0xD0, 0xCE, 0xC4, 0x0D, 0x0A]; // "中文\r\n" in GB18030
        std::fs::write(ws.join("gbk.txt"), gbk_bytes).unwrap();
        let write_gbk = crate::tools::write::WriteTool
            .execute(
                serde_json::json!({ "path": "gbk.txt", "content": "new utf8" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(write_gbk.is_error, "write must refuse silent GBK overwrite");
        assert_eq!(std::fs::read(ws.join("gbk.txt")).unwrap(), gbk_bytes);

        let read_gbk = ReadTool
            .execute(
                serde_json::json!({ "path": "gbk.txt" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let crate::llm::ToolResultContentPart::Text { text: gbk_txt } = &read_gbk.content[0] else {
            panic!("expected read text");
        };
        assert!(gbk_txt.contains("1| 中文"), "{gbk_txt}");
        assert!(gbk_txt.contains("[Decoded as gb18030.]"), "{gbk_txt}");
        assert_eq!(read_gbk.details.as_ref().unwrap()["totalLines"], 1);

        let oob_gbk = ReadTool
            .execute(
                serde_json::json!({ "path": "gbk.txt", "offset": 2 }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(oob_gbk.is_error);

        let long_line = "x".repeat(3500);
        std::fs::write(ws.join("long.txt"), format!("{long_line}\n")).unwrap();
        let read_long = ReadTool
            .execute(
                serde_json::json!({ "path": "long.txt" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let crate::llm::ToolResultContentPart::Text { text: long_txt } = &read_long.content[0]
        else {
            panic!("expected read text");
        };
        assert!(long_txt.contains("chars folded"), "{long_txt}");

        let ctrl_bin: Vec<u8> = (0..128)
            .map(|i| if i % 4 == 0 { 0x01 } else { b'a' })
            .collect();
        std::fs::write(ws.join("rand_ctrl.bin"), ctrl_bin).unwrap();
        let grep_bin = GrepTool
            .execute(
                serde_json::json!({ "pattern": "a", "path": "rand_ctrl.bin" }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let crate::llm::ToolResultContentPart::Text { text: gb_txt } = &grep_bin.content[0] else {
            panic!("expected grep text");
        };
        assert_eq!(gb_txt, "No matches found.");

        let grep_zero = GrepTool
            .execute(
                serde_json::json!({ "pattern": "a", "limit": 0 }),
                &ctx,
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(grep_zero.is_error);

        // 5. Subagent depth limit omits delegation tools while preserving messaging + active model route
        let child_defs =
            crate::tools::tool_definitions_for_run_with_delegation(None, false, true, true, false);
        assert!(!child_defs.iter().any(|d| d.name == "subagent"));
        assert!(!child_defs.iter().any(|d| d.name == "subagent_fork"));
        assert!(!child_defs.iter().any(|d| d.name == "list_subagent_models"));
        assert!(child_defs.iter().any(|d| d.name == "send_message"));
        assert!(child_defs.iter().any(|d| d.name == "list_agents"));

        let child_prompt = crate::agent::system_prompt::apply_subagent_turn_guidance(
            "base",
            &crate::agent::system_prompt::SubagentTurnGuidance {
                delegation_enabled: true,
                delegation_tools: &[],
                concurrency_limit: 4,
                is_child: true,
                self_name: "worker",
                parent_name: Some("lead"),
                can_send: true,
                can_list: true,
                current_depth: 1,
                max_depth: 1,
                active_model_route: Some("zhipu/glm-5.3-flash"),
            },
        );
        assert!(child_prompt.contains("Active model: zhipu/glm-5.3-flash."));
        assert!(child_prompt.contains("<subagent_depth_limit>"));
        assert!(!child_prompt.contains("# Subagent Delegation"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_skills_management_crud_enable_disable_and_import() {
        let root =
            std::env::temp_dir().join(format!("pragent_skills_test_{}", uuid::Uuid::new_v4()));
        let agent_dir = root.join("agent_home");
        let work_dir = root.join("workspace");
        let ext_dir = root.join("external_claude").join("my-review-skill");
        std::fs::create_dir_all(&agent_dir).unwrap();
        std::fs::create_dir_all(&work_dir).unwrap();
        std::fs::create_dir_all(&ext_dir).unwrap();

        std::fs::write(
            ext_dir.join("SKILL.md"),
            "---\nname: claude-reviewer\ndescription: Review diffs from Claude Code\n---\n\nAlways inspect edge cases.\n",
        )
        .unwrap();
        std::fs::create_dir_all(ext_dir.join("scripts")).unwrap();
        std::fs::write(ext_dir.join("scripts").join("check.sh"), "echo ok\n").unwrap();

        let paths = crate::config::paths::PiPaths::resolve_with_dir(Some(&agent_dir));

        // 1. Create a global skill
        let created = crate::commands::skills_cmd::save_skill_with_paths(
            &paths,
            crate::commands::skills_cmd::SaveSkillParams {
                name: "git-helper".to_string(),
                description: "Generate concise git commits".to_string(),
                body: "Inspect staged diff first.".to_string(),
                scope: "global".to_string(),
                cwd: Some(work_dir.to_string_lossy().to_string()),
                original_location: None,
            },
        )
        .unwrap();
        assert_eq!(created.name, "git-helper");
        assert!(PathBuf::from(&created.location).exists());

        // 2. Import from external directory (including companion scripts/)
        let import_res = crate::commands::skills_cmd::import_skills_with_paths(
            &paths,
            crate::commands::skills_cmd::ImportSkillsParams {
                sources: vec![ext_dir.to_string_lossy().to_string()],
                scope: "global".to_string(),
                cwd: Some(work_dir.to_string_lossy().to_string()),
                overwrite: false,
            },
        )
        .unwrap();
        assert_eq!(import_res.imported, vec!["claude-reviewer".to_string()]);
        assert!(agent_dir
            .join("skills")
            .join("claude-reviewer")
            .join("scripts")
            .join("check.sh")
            .exists());

        // 3. Disable one skill and verify active discovery excludes it while overview keeps it
        let overview = crate::commands::skills_cmd::set_skill_enabled_with_paths(
            &paths,
            "git-helper",
            false,
            Some(&work_dir.to_string_lossy()),
        )
        .unwrap();
        assert_eq!(overview.skills.len(), 2);
        assert!(overview
            .skills
            .iter()
            .any(|s| s.name == "git-helper" && !s.enabled));
        let active_skills = crate::resources::skills::discover_skills_with_paths(&paths, &work_dir);
        assert_eq!(active_skills.len(), 1);
        assert_eq!(active_skills[0].name, "claude-reviewer");

        // 4. Reject deleting arbitrary files outside managed skill directories
        let outside = work_dir.join("SKILL.md");
        std::fs::write(&outside, "---\nname: bad\ndescription: x\n---\n").unwrap();
        assert!(crate::commands::skills_cmd::delete_skill_with_paths(
            &paths,
            &outside.to_string_lossy(),
            Some(&work_dir.to_string_lossy())
        )
        .is_err());

        // 5. Delete managed skill cleanly & clear disabled list
        crate::commands::skills_cmd::delete_skill_with_paths(
            &paths,
            &created.location,
            Some(&work_dir.to_string_lossy()),
        )
        .unwrap();
        assert!(!PathBuf::from(&created.location).exists());

        let _ = std::fs::remove_dir_all(&root);
    }
}
