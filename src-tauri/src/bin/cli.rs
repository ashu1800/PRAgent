fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let parsed = match pragent_lib::cli::parse_cli_args(&args) {
        Ok(p) => p,
        Err(msg) => {
            eprintln!("Error: {msg}");
            std::process::exit(2);
        }
    };
    if parsed.verbose && std::env::var_os("RUST_LOG").is_none() {
        std::env::set_var("RUST_LOG", "debug");
    }
    if parsed.uses_file_logging() {
        pragent_lib::config::logging::init_logging();
    }

    match pragent_lib::cli::run_cli(parsed) {
        Ok(code) => std::process::exit(code),
        Err(e) => {
            eprintln!("Error: {e}");
            std::process::exit(1);
        }
    }
}
