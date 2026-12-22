use std::path::PathBuf;

use serde::Serialize;

use crate::error::AppResult;
use crate::tools::code_debug;
use crate::workspace::{navigation, path_program, structure};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodingToolStatus {
    pub node: bool,
    pub go: bool,
    pub rust_analyzer: bool,
    pub typescript_server: bool,
    pub gopls: bool,
    pub pyright_langserver: bool,
    pub ast_grep: bool,
    pub python: bool,
    pub debugpy: bool,
    pub gh: bool,
}

#[tauri::command]
pub fn coding_tools_status(cwd: Option<String>) -> AppResult<CodingToolStatus> {
    let project = cwd.map(PathBuf::from).unwrap_or(std::env::current_dir()?);
    Ok(CodingToolStatus {
        node: path_program("node", &project).is_some(),
        go: path_program("go", &project).is_some(),
        rust_analyzer: navigation::language_server_available(&project, "rust"),
        typescript_server: navigation::language_server_available(&project, "typescript"),
        gopls: navigation::language_server_available(&project, "go"),
        pyright_langserver: navigation::language_server_available(&project, "python"),
        ast_grep: structure::ast_grep_available(&project),
        python: code_debug::python_available(&project),
        debugpy: code_debug::debugpy_available(&project),
        gh: path_program("gh", &project).is_some(),
    })
}
