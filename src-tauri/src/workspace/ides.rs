use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::Serialize;

use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct InstalledIde {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone)]
struct DetectedIde {
    id: String,
    name: String,
    program: PathBuf,
    prefix_args: Vec<OsString>,
}

impl DetectedIde {
    fn program(id: &str, name: &str, program: PathBuf) -> Self {
        Self {
            id: id.to_string(),
            name: name.to_string(),
            program,
            prefix_args: Vec::new(),
        }
    }

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    fn with_prefix(id: &str, name: &str, program: PathBuf, prefix_args: Vec<OsString>) -> Self {
        Self {
            id: id.to_string(),
            name: name.to_string(),
            program,
            prefix_args,
        }
    }
}

pub fn list_installed() -> Vec<InstalledIde> {
    detect_installed_ides()
        .into_iter()
        .map(|ide| InstalledIde {
            id: ide.id,
            name: ide.name,
        })
        .collect()
}

/// Opens a workspace directory in one of the IDEs detected on this machine.
/// Callers only pass an IDE id from [`list_installed`]; executable paths never come from the frontend.
pub fn open_in_ide(path: &Path, ide_id: &str) -> AppResult<()> {
    if !path.is_dir() {
        return Err(AppError::InvalidArg(format!(
            "Not a directory: {}",
            path.display()
        )));
    }
    let ide = detect_installed_ides()
        .into_iter()
        .find(|ide| ide.id.as_str() == ide_id)
        .ok_or_else(|| AppError::InvalidArg(format!("IDE not available: {ide_id}")))?;

    #[cfg(windows)]
    let mut command = if ide.program == Path::new("cmd.exe") && ide.prefix_args.len() == 2 {
        use std::os::windows::process::CommandExt;
        let mut command = Command::new(&ide.program);
        let script = ide.prefix_args[1].to_string_lossy();
        let dir = path.to_string_lossy();
        command
            .arg("/C")
            .raw_arg(format!("\"\"{script}\" \"{dir}\"\""));
        command
    } else {
        let mut command = Command::new(&ide.program);
        command.args(&ide.prefix_args).arg(path);
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = Command::new(&ide.program);
        command.args(&ide.prefix_args).arg(path);
        command
    };
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let child = command
        .spawn()
        .map_err(|err| AppError::Tool(format!("failed to launch {}: {err}", ide.name)))?;
    #[cfg(unix)]
    {
        let mut child = child;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
    #[cfg(not(unix))]
    drop(child);
    Ok(())
}

fn env_dir(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn child(root: &Option<PathBuf>, rel: &str) -> Option<PathBuf> {
    root.as_ref().map(|root| root.join(rel))
}

fn push_ide(apps: &mut Vec<DetectedIde>, ide: DetectedIde) {
    if !apps.iter().any(|existing| existing.id == ide.id) {
        apps.push(ide);
    }
}

fn find_in_path(names: &[&str]) -> Option<PathBuf> {
    let path_value = std::env::var_os("PATH")?;
    for directory in std::env::split_paths(&path_value) {
        for name in names {
            let candidate = directory.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(not(target_os = "macos"))]
fn first_file(paths: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    paths.into_iter().find(|path| path.is_file())
}

#[cfg(target_os = "windows")]
fn windows_script_prefix(script: PathBuf) -> (PathBuf, Vec<OsString>) {
    (
        PathBuf::from("cmd.exe"),
        vec![OsString::from("/C"), script.into_os_string()],
    )
}

#[cfg(target_os = "windows")]
fn find_visual_studio(root: &Option<PathBuf>) -> Option<PathBuf> {
    let base = root.as_ref()?.join("Microsoft Visual Studio");
    let mut years: Vec<PathBuf> = std::fs::read_dir(base)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    years.sort_by(|a, b| b.cmp(a));
    for year in years {
        let Ok(editions) = std::fs::read_dir(year) else {
            continue;
        };
        let mut editions: Vec<PathBuf> = editions
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect();
        editions.sort_by(|a, b| b.cmp(a));
        for edition in editions {
            let program = edition.join("Common7").join("IDE").join("devenv.exe");
            if program.is_file() {
                return Some(program);
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn add_windows_ide(
    apps: &mut Vec<DetectedIde>,
    id: &str,
    name: &str,
    standard_paths: &[Option<PathBuf>],
    exe_names: &[&str],
    script_names: &[&str],
) {
    if let Some(program) = first_file(standard_paths.iter().flatten().cloned()) {
        push_ide(apps, DetectedIde::program(id, name, program));
        return;
    }
    if let Some(program) = find_in_path(exe_names) {
        push_ide(apps, DetectedIde::program(id, name, program));
        return;
    }
    if let Some(script) = find_in_path(script_names) {
        let (program, prefix_args) = windows_script_prefix(script);
        push_ide(
            apps,
            DetectedIde::with_prefix(id, name, program, prefix_args),
        );
    }
}

#[cfg(target_os = "windows")]
fn detect_installed_ides() -> Vec<DetectedIde> {
    const JETBRAINS_WINDOWS: &[(&str, &str, &str, &str)] = &[
        ("intellij idea", "idea", "IntelliJ IDEA", "idea64.exe"),
        ("pycharm", "pycharm", "PyCharm", "pycharm64.exe"),
        ("webstorm", "webstorm", "WebStorm", "webstorm64.exe"),
        ("goland", "goland", "GoLand", "goland64.exe"),
        ("clion", "clion", "CLion", "clion64.exe"),
        ("rider", "rider", "Rider", "rider64.exe"),
        ("datagrip", "datagrip", "DataGrip", "datagrip64.exe"),
        ("phpstorm", "phpstorm", "PhpStorm", "phpstorm64.exe"),
        ("rubymine", "rubymine", "RubyMine", "rubymine64.exe"),
    ];
    const TOOLBOX_SCRIPTS: &[(&str, &str, &str)] = &[
        ("idea.cmd", "idea", "IntelliJ IDEA"),
        ("pycharm.cmd", "pycharm", "PyCharm"),
        ("webstorm.cmd", "webstorm", "WebStorm"),
        ("goland.cmd", "goland", "GoLand"),
        ("clion.cmd", "clion", "CLion"),
        ("rider.cmd", "rider", "Rider"),
        ("datagrip.cmd", "datagrip", "DataGrip"),
        ("phpstorm.cmd", "phpstorm", "PhpStorm"),
        ("rubymine.cmd", "rubymine", "RubyMine"),
    ];

    let local = env_dir("LOCALAPPDATA");
    let program_files = env_dir("ProgramFiles");
    let program_files_x86 = env_dir("ProgramFiles(x86)");
    let programs = child(&local, "Programs");
    let mut apps = Vec::new();

    add_windows_ide(
        &mut apps,
        "vscode",
        "VS Code",
        &[
            child(&programs, r"Microsoft VS Code\Code.exe"),
            child(&program_files, r"Microsoft VS Code\Code.exe"),
            child(&program_files_x86, r"Microsoft VS Code\Code.exe"),
        ],
        &["code.exe"],
        &["code.cmd", "code.bat"],
    );
    add_windows_ide(
        &mut apps,
        "vscode-insiders",
        "VS Code Insiders",
        &[
            child(&programs, r"Microsoft VS Code Insiders\Code - Insiders.exe"),
            child(
                &program_files,
                r"Microsoft VS Code Insiders\Code - Insiders.exe",
            ),
        ],
        &["code-insiders.exe"],
        &["code-insiders.cmd", "code-insiders.bat"],
    );
    if let Some(program) =
        find_visual_studio(&program_files).or_else(|| find_visual_studio(&program_files_x86))
    {
        push_ide(
            &mut apps,
            DetectedIde::program("visual-studio", "Visual Studio", program),
        );
    }
    add_windows_ide(
        &mut apps,
        "cursor",
        "Cursor",
        &[
            child(&programs, r"Cursor\Cursor.exe"),
            child(&program_files, r"Cursor\Cursor.exe"),
        ],
        &["cursor.exe"],
        &["cursor.cmd", "cursor.bat"],
    );
    add_windows_ide(
        &mut apps,
        "windsurf",
        "Windsurf",
        &[
            child(&programs, r"Windsurf\Windsurf.exe"),
            child(&program_files, r"Windsurf\Windsurf.exe"),
        ],
        &["windsurf.exe"],
        &[],
    );
    add_windows_ide(
        &mut apps,
        "trae",
        "Trae",
        &[
            child(&programs, r"Trae\Trae.exe"),
            child(&program_files, r"Trae\Trae.exe"),
        ],
        &["trae.exe"],
        &[],
    );
    add_windows_ide(
        &mut apps,
        "zed",
        "Zed",
        &[
            child(&programs, r"Zed\Zed.exe"),
            child(&program_files, r"Zed\Zed.exe"),
        ],
        &["zed.exe"],
        &[],
    );
    add_windows_ide(
        &mut apps,
        "sublime",
        "Sublime Text",
        &[
            child(&program_files, r"Sublime Text\sublime_text.exe"),
            child(&program_files_x86, r"Sublime Text\sublime_text.exe"),
            child(&program_files, r"Sublime Text 3\sublime_text.exe"),
            child(&programs, r"Sublime Text\sublime_text.exe"),
        ],
        &["sublime_text.exe"],
        &[],
    );
    add_windows_ide(
        &mut apps,
        "android-studio",
        "Android Studio",
        &[
            child(&programs, r"Android Studio\bin\studio64.exe"),
            child(&program_files, r"Android\Android Studio\bin\studio64.exe"),
        ],
        &[],
        &["studio64.cmd"],
    );

    if let Some(scripts) = child(&local, r"JetBrains\Toolbox\scripts") {
        for &(filename, id, name) in TOOLBOX_SCRIPTS {
            let script = scripts.join(filename);
            if script.is_file() {
                let (program, prefix_args) = windows_script_prefix(script);
                push_ide(
                    &mut apps,
                    DetectedIde::with_prefix(id, name, program, prefix_args),
                );
            }
        }
    }

    let mut jetbrains_roots = Vec::new();
    if let Some(root) = &program_files {
        jetbrains_roots.push(root.join("JetBrains"));
    }
    if let Some(root) = &program_files_x86 {
        jetbrains_roots.push(root.join("JetBrains"));
    }
    if let Some(root) = &programs {
        jetbrains_roots.push(root.clone());
    }
    for root in jetbrains_roots {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        let mut directories: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect();
        directories.sort_by(|a, b| b.cmp(a));
        for directory in directories {
            let Some(folder_name) = directory
                .file_name()
                .and_then(|name| name.to_str())
                .map(|name| name.to_ascii_lowercase())
            else {
                continue;
            };
            for &(prefix, id, name, executable) in JETBRAINS_WINDOWS {
                if !folder_name.starts_with(prefix) || apps.iter().any(|app| app.id == id) {
                    continue;
                }
                let program = directory.join("bin").join(executable);
                if program.is_file() {
                    push_ide(&mut apps, DetectedIde::program(id, name, program));
                }
            }
        }
    }

    apps
}

#[cfg(target_os = "macos")]
fn detect_installed_ides() -> Vec<DetectedIde> {
    const MAC_APPS: &[(&str, &str, &[&str])] = &[
        ("vscode", "VS Code", &["Visual Studio Code.app"]),
        (
            "vscode-insiders",
            "VS Code Insiders",
            &["Visual Studio Code - Insiders.app"],
        ),
        ("cursor", "Cursor", &["Cursor.app"]),
        ("windsurf", "Windsurf", &["Windsurf.app"]),
        ("trae", "Trae", &["Trae.app"]),
        ("zed", "Zed", &["Zed.app"]),
        ("sublime", "Sublime Text", &["Sublime Text.app"]),
        (
            "idea",
            "IntelliJ IDEA",
            &[
                "IntelliJ IDEA.app",
                "IntelliJ IDEA CE.app",
                "IntelliJ IDEA Ultimate.app",
                "IntelliJ IDEA Community Edition.app",
            ],
        ),
        (
            "pycharm",
            "PyCharm",
            &["PyCharm.app", "PyCharm CE.app", "PyCharm Professional.app"],
        ),
        ("webstorm", "WebStorm", &["WebStorm.app"]),
        ("goland", "GoLand", &["GoLand.app"]),
        ("clion", "CLion", &["CLion.app"]),
        ("rider", "Rider", &["Rider.app"]),
        ("datagrip", "DataGrip", &["DataGrip.app"]),
        ("phpstorm", "PhpStorm", &["PhpStorm.app"]),
        ("rubymine", "RubyMine", &["RubyMine.app"]),
        ("android-studio", "Android Studio", &["Android Studio.app"]),
    ];
    const CLI_FALLBACKS: &[(&str, &str, &[&str])] = &[
        ("vscode", "VS Code", &["code"]),
        ("vscode-insiders", "VS Code Insiders", &["code-insiders"]),
        ("cursor", "Cursor", &["cursor"]),
        ("zed", "Zed", &["zed"]),
        ("sublime", "Sublime Text", &["sublime_text"]),
    ];

    let home = env_dir("HOME");
    let mut roots = vec![PathBuf::from("/Applications")];
    if let Some(applications) = child(&home, "Applications") {
        roots.push(applications);
    }
    let mut apps = Vec::new();
    for &(id, name, bundles) in MAC_APPS {
        let mut candidates = Vec::new();
        for root in &roots {
            for bundle in bundles {
                candidates.push(root.join(bundle));
            }
        }
        let Some(bundle) = candidates.into_iter().find(|path| path.is_dir()) else {
            continue;
        };
        push_ide(
            &mut apps,
            DetectedIde::with_prefix(
                id,
                name,
                PathBuf::from("open"),
                vec![OsString::from("-a"), bundle.into_os_string()],
            ),
        );
    }
    for &(id, name, commands) in CLI_FALLBACKS {
        if apps.iter().any(|app| app.id == id) {
            continue;
        }
        if let Some(program) = find_in_path(commands) {
            push_ide(&mut apps, DetectedIde::program(id, name, program));
        }
    }
    apps
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn detect_installed_ides() -> Vec<DetectedIde> {
    const PATH_APPS: &[(&str, &str, &[&str])] = &[
        ("vscode", "VS Code", &["code"]),
        ("vscode-insiders", "VS Code Insiders", &["code-insiders"]),
        ("cursor", "Cursor", &["cursor"]),
        ("windsurf", "Windsurf", &["windsurf"]),
        ("trae", "Trae", &["trae"]),
        ("zed", "Zed", &["zed"]),
        ("sublime", "Sublime Text", &["sublime_text"]),
        ("idea", "IntelliJ IDEA", &["idea"]),
        ("pycharm", "PyCharm", &["pycharm"]),
        ("webstorm", "WebStorm", &["webstorm"]),
        ("goland", "GoLand", &["goland"]),
        ("clion", "CLion", &["clion"]),
        ("rider", "Rider", &["rider"]),
        ("datagrip", "DataGrip", &["datagrip"]),
        ("phpstorm", "PhpStorm", &["phpstorm"]),
        ("rubymine", "RubyMine", &["rubymine"]),
    ];
    const TOOLBOX_SCRIPTS: &[(&str, &str, &str)] = &[
        ("idea", "idea", "IntelliJ IDEA"),
        ("pycharm", "pycharm", "PyCharm"),
        ("webstorm", "webstorm", "WebStorm"),
        ("goland", "goland", "GoLand"),
        ("clion", "clion", "CLion"),
        ("rider", "rider", "Rider"),
        ("datagrip", "datagrip", "DataGrip"),
        ("phpstorm", "phpstorm", "PhpStorm"),
        ("rubymine", "rubymine", "RubyMine"),
    ];

    let home = env_dir("HOME");
    let mut apps = Vec::new();

    if let Some(scripts) = child(&home, ".local/share/JetBrains/Toolbox/scripts") {
        for &(filename, id, name) in TOOLBOX_SCRIPTS {
            let script = scripts.join(filename);
            if script.is_file() {
                push_ide(&mut apps, DetectedIde::program(id, name, script));
            }
        }
    }
    for &(id, name, commands) in PATH_APPS {
        if apps.iter().any(|app| app.id == id) {
            continue;
        }
        if let Some(program) = commands
            .iter()
            .find_map(|command| find_in_path(&[*command]))
        {
            push_ide(&mut apps, DetectedIde::program(id, name, program));
        }
    }

    let mut android_candidates = vec![
        PathBuf::from("/opt/android-studio/bin/studio.sh"),
        PathBuf::from("/usr/local/android-studio/bin/studio.sh"),
        PathBuf::from("/snap/bin/android-studio"),
    ];
    if let Some(path) = child(&home, "android-studio/bin/studio.sh") {
        android_candidates.push(path);
    }
    if let Some(path) = child(&home, ".local/share/JetBrains/Toolbox/scripts/studio") {
        android_candidates.push(path);
    }
    if let Some(program) = first_file(android_candidates) {
        push_ide(
            &mut apps,
            DetectedIde::program("android-studio", "Android Studio", program),
        );
    }

    apps
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn installed_ides_have_unique_ids_and_names() {
        let mut ids = HashSet::new();
        for ide in list_installed() {
            assert!(!ide.id.is_empty());
            assert!(!ide.name.is_empty());
            assert!(ids.insert(ide.id.clone()), "duplicate IDE id: {}", ide.id);
        }
    }

    #[test]
    fn push_ide_deduplicates_by_id() {
        let mut apps = Vec::new();
        push_ide(
            &mut apps,
            DetectedIde::program("test", "First", PathBuf::from("a")),
        );
        push_ide(
            &mut apps,
            DetectedIde::program("test", "Second", PathBuf::from("b")),
        );
        assert_eq!(apps.len(), 1);
        assert_eq!(apps[0].name, "First");
    }

    #[test]
    fn open_in_ide_rejects_non_directory_paths() {
        let missing = std::env::temp_dir().join("pragent-ide-missing-path-for-test");
        assert!(open_in_ide(&missing, "vscode").is_err());
    }
}
