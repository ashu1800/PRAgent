//! 包结构、授权变化与替换事务。另用真实 CLI 检查 Node/Rust 格式互通。

use super::*;
use serde_json::json;
use std::fs;

fn package(manifest: &Value, bundle: &[u8], ui: Option<&[u8]>) -> Vec<u8> {
    let manifest = serde_json::to_vec(manifest).unwrap();
    let digest = store::compute_files_digest_with_ui(&manifest, bundle, ui);
    let mut bytes = b"PRAGENT-PLUGIN\0\x01".to_vec();
    let parts = [manifest.as_slice(), bundle, ui.unwrap_or_default()];
    for part in parts {
        bytes.extend((part.len() as u32).to_be_bytes());
    }
    for part in parts {
        bytes.extend(part);
    }
    bytes.extend(digest.as_bytes());
    bytes
}

fn demo(version: &str) -> Value {
    json!({"apiVersion":1, "id":"demo", "name":"示例", "version":version, "permissions":[]})
}

#[test]
fn package_rejects_invalid_structure_and_content_before_installing() {
    let root = TempRoot::new("package-invalid");
    let manager = PluginManager::new(root.0.join("plugins"));
    let path = root.0.join("test.pragent-plugin");
    let file = path.to_str().unwrap();
    let valid = package(&demo("1.0.0"), b"export {};", None);
    write_file(&path, &valid);
    let digest = manager.inspect(file).unwrap().digest.unwrap();
    let mut invalid = valid.clone();
    invalid[15] = 2;
    let mut oversized = valid.clone();
    oversized[20..24].copy_from_slice(&u32::MAX.to_be_bytes());
    let mut corrupt = valid.clone();
    corrupt[valid.len() - 65] ^= 1;
    let mut extra = valid.clone();
    extra.push(0);
    let mut builtin = demo("1.0.0");
    builtin["id"] = json!(BUILTIN_PROGRESS_RULES_PLUGIN_ID);
    for bad in [
        invalid,
        oversized,
        corrupt,
        extra,
        valid[..valid.len() - 1].to_vec(),
        package(&demo("1"), b"", None),
        package(&builtin, b"", None),
        package(&demo("1.0.0"), b"", Some(b"undeclared")),
    ] {
        write_file(&path, &bad);
        assert!(manager.inspect(file).is_err());
        assert!(manager.install(file, &digest).is_err());
    }
    write_file(&path, &package(&demo("1.0.0"), b"changed", None));
    assert!(manager.install(file, &digest).is_err());
    assert!(manager.list().unwrap().is_empty());
}

#[test]
fn package_upgrade_checks_both_digests_version_and_enabled_state() {
    let root = TempRoot::new("package-upgrade");
    let manager = PluginManager::new(root.0.join("plugins"));
    let dir = write_source(&root.0, "demo", false);
    let old_digest = install(&manager, &dir).digest.unwrap();
    let package_path = root.0.join("new.pragent-plugin");
    let source = package_path.to_str().unwrap();
    for version in ["0.9.9", "1.0.0"] {
        write_file(&package_path, &package(&demo(version), b"export {};", None));
        assert!(manager.inspect(source).is_err());
    }
    write_file(&package_path, &package(&demo("1.0.1"), b"export {};", None));
    let digest = manager.inspect(source).unwrap().digest.unwrap();
    assert!(manager.install(source, &digest).is_err());
    assert!(manager
        .update(source, &old_digest, &old_digest, false)
        .is_err());
    assert!(manager.update(source, &digest, &digest, false).is_err());
    manager.set_enabled("demo", true).unwrap();
    assert!(manager.update(source, &digest, &old_digest, false).is_err());
    assert_eq!(manager.list().unwrap()[0].version, "1.0.0");
    manager.set_enabled("demo", false).unwrap();
    assert!(
        !manager
            .update(source, &digest, &old_digest, false)
            .unwrap()
            .enabled
    );
    write_file(&manager.root.join("demo/bundle.mjs"), b"changed");
    write_file(&package_path, &package(&demo("1.0.2"), b"", None));
    assert!(manager.inspect(source).is_err());
    manager.uninstall("demo").unwrap();
    manager
        .link_development(dir.to_str().unwrap(), &old_digest)
        .unwrap();
    assert!(manager.inspect(source).is_err());
}

#[test]
fn package_upgrade_requires_consent_for_legacy_and_added_permissions() {
    let root = TempRoot::new("package-permissions");
    let manager = PluginManager::new(root.0.join("plugins"));
    let path = root.0.join("demo.pragent-plugin");
    let source = path.to_str().unwrap();
    write_file(&path, &package(&demo("1.0.0"), b"", None));
    let mut installed = install(&manager, &path);
    for (version, permissions, legacy) in [
        ("1.0.1", Some(json!(["settings/get"])), false),
        ("1.0.2", None, true),
    ] {
        manager.set_enabled("demo", true).unwrap();
        let mut next = demo(version);
        next["runtime"] = json!("service");
        if let Some(permissions) = permissions {
            next["permissions"] = permissions;
        } else {
            next.as_object_mut().unwrap().remove("permissions");
        }
        write_file(&path, &package(&next, b"", None));
        let preview = manager.inspect(source).unwrap();
        let upgrade = &serde_json::to_value(&preview).unwrap()["upgrade"];
        assert_eq!(upgrade["installedVersion"], installed.version);
        assert_eq!(upgrade["installedEnabled"], true);
        assert_eq!(
            upgrade["installedDigest"],
            installed.digest.as_deref().unwrap()
        );
        assert_eq!(upgrade["legacyPermissions"], legacy);
        assert_eq!(upgrade["requiresReenable"], true);
        if !legacy {
            assert_eq!(upgrade["addedPermissions"], json!(["settings/get"]));
        }
        installed = manager
            .update(
                source,
                &preview.digest.unwrap(),
                &installed.digest.unwrap(),
                true,
            )
            .unwrap();
        assert!(!installed.enabled);
        assert!(!PluginManager::new(manager.root.clone()).is_enabled("demo"));
    }
}

#[test]
fn package_failed_state_write_restores_old_directory_and_record() {
    let root = TempRoot::new("package-rollback");
    let manager = PluginManager::new(root.0.join("plugins"));
    let dir = write_source(&root.0, "demo", false);
    let old = install(&manager, &dir).digest.unwrap();
    manager.set_enabled("demo", true).unwrap();
    let path = root.0.join("new.pragent-plugin");
    let source = path.to_str().unwrap();
    write_file(&path, &package(&demo("2.0.0"), b"new", None));
    let digest = manager.inspect(source).unwrap().digest.unwrap();
    // 用同名目录使状态文件的最终替换失败，覆盖新目录已就位的回滚分支。
    let state_path = manager.root.join(store::STATE_FILE_NAME);
    let saved = root.0.join("saved.json");
    fs::rename(&state_path, &saved).unwrap();
    fs::create_dir(&state_path).unwrap();
    let err = manager.update(source, &digest, &old, true).unwrap_err();
    assert!(err.to_string().contains("persist plugin state"), "{err}");
    fs::remove_dir(&state_path).unwrap();
    fs::rename(&saved, &state_path).unwrap();
    assert_eq!(manager.load_enabled_meta("demo").unwrap().digest, old);
    assert_eq!(
        PluginManager::new(manager.root.clone())
            .load_enabled_meta("demo")
            .unwrap()
            .digest,
        old
    );
    assert_eq!(fs::read_dir(&manager.root).unwrap().count(), 2);
}

#[tokio::test]
async fn package_sdk_cli_upgrades_live_service_and_preserves_settings() {
    let Ok(node) = runtime::resolve_node_until(Instant::now() + Duration::from_secs(5)).await
    else {
        return;
    };
    let root = TempRoot::new("package-cli");
    let manager = Arc::new(PluginManager::new(root.0.join("plugins")));
    let cli = Path::new(env!("CARGO_MANIFEST_DIR")).join("../packages/extension-sdk/src/cli.js");
    let dist = root.0.join("dist");
    let pack = |version: &str| {
        let manifest = json!({
            "apiVersion":1, "id":"demo", "name":"示例", "version":version, "runtime":"service",
            "permissions":["settings/get", "settings/set"],
            "panels":[{"id":"p", "title":"面板", "ui":"ui.html"}],
            "configuration":[{"key":"count", "type":"number", "title":"数量", "default":1}]
        });
        let service = r#"await runService({async uiCall({host, method}) {
            if (method === 'save') await host.settings.set({saved:true});
            return {version: VERSION, count: (await host.config.get()).count, private: (await host.settings.get()).settings.saved};
        }});"#;
        write_file(&dist.join("plugin.json"), manifest.to_string().as_bytes());
        write_file(
            &dist.join("bundle.mjs"),
            format!("{SDK_SOURCE}\nconst VERSION = '{version}';\n{service}").as_bytes(),
        );
        write_file(&dist.join("ui.html"), version.as_bytes());
        let out = std::process::Command::new(&node)
            .current_dir(&root.0)
            .arg(&cli)
            .args(["pack", "dist", "--host-version", env!("CARGO_PKG_VERSION")])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        root.0.join(format!("demo-{version}.pragent-plugin"))
    };
    let old = install(&manager, &pack("1.9.0"));
    assert!(!old.enabled);
    manager.set_enabled("demo", true).unwrap();
    manager
        .plugin_config("demo".into(), Some(json!({"patch":{"count":3}})))
        .await
        .unwrap();
    let call = |method| manager.ui_call("demo", "", method, Value::Null);
    assert_eq!(call("save").await.unwrap()["version"], "1.9.0");
    let next = pack("1.10.0");
    let source = next.to_str().unwrap();
    let digest = manager.inspect(source).unwrap().digest.unwrap();
    assert_eq!(digest, store::load_plugin_meta(&dist).unwrap().digest);
    let updated = manager
        .update(source, &digest, &old.digest.unwrap(), true)
        .unwrap();
    assert!(updated.enabled);
    assert!(lock(&manager.services).is_empty());
    assert_eq!(manager.load_enabled_ui("demo").unwrap(), "1.10.0");
    assert_eq!(
        call("read").await.unwrap(),
        json!({"version":"1.10.0","count":3,"private":true})
    );
    manager.shutdown().await;
}
