#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
fn attach_parent_console_if_available() {
    extern "system" {
        fn AttachConsole(dw_process_id: u32) -> i32;
    }
    const ATTACH_PARENT_PROCESS: u32 = 0xFFFF_FFFF;
    unsafe {
        let _ = AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

fn main() {
    if pragent_lib::workspace::remote::is_ssh_askpass_helper() {
        std::process::exit(pragent_lib::workspace::remote::run_ssh_askpass_helper());
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        pragent_lib::run();
        return;
    }

    match pragent_lib::cli::parse_cli_args(&args) {
        Ok(parsed) => {
            if parsed.should_run_headless(false) {
                #[cfg(windows)]
                attach_parent_console_if_available();
                match pragent_lib::cli::run_cli(parsed) {
                    Ok(code) => std::process::exit(code),
                    Err(e) => {
                        eprintln!("Error: {e}");
                        std::process::exit(1);
                    }
                }
            } else {
                pragent_lib::run_with_startup(Some(parsed.to_startup_options()));
            }
        }
        Err(msg) => {
            #[cfg(windows)]
            attach_parent_console_if_available();
            eprintln!("Error: {msg}");
            std::process::exit(2);
        }
    }
}
