//! `start --version`: the version of start and of the isolation tools it
//! can use. Moved out of the binary to keep it under the file-size limit.

use std::process::Command;

/// Print version information
pub fn print_version(verbose: bool) {
    let version = env!("CARGO_PKG_VERSION");
    println!("start-command version: {} (Rust)", version);
    println!();

    println!("OS: {}", std::env::consts::OS);
    let version = platform_version();
    println!(
        "OS Version: {}",
        version.as_deref().unwrap_or("unavailable")
    );
    println!("Architecture: {}", std::env::consts::ARCH);
    println!();

    // Check for installed isolation tools
    println!("Isolation tools:");

    if verbose {
        println!("[verbose] Checking isolation tools...");
    }

    // Check screen
    if let Some(version) = get_tool_version("screen", "-v", verbose) {
        println!("  screen: {}", version);
    } else {
        println!("  screen: not installed");
    }

    // Check tmux
    if let Some(version) = get_tool_version("tmux", "-V", verbose) {
        println!("  tmux: {}", version);
    } else {
        println!("  tmux: not installed");
    }

    // Check docker
    if let Some(version) = get_tool_version("docker", "--version", verbose) {
        println!("  docker: {}", version);
    } else {
        println!("  docker: not installed");
    }
}

fn version_output(program: &str, args: &[&str]) -> Option<String> {
    let output = Command::new(program).args(args).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let version = String::from_utf8_lossy(&output.stdout);
    let version = version.trim();
    (!version.is_empty()).then(|| version.to_owned())
}

fn platform_version() -> Option<String> {
    if cfg!(windows) {
        let output = version_output("cmd", &["/d", "/c", "ver"])?;
        // Match the system major, minor and build fields reported by os.release().
        return regex::Regex::new(r"[0-9]+\.[0-9]+\.[0-9]+")
            .expect("valid Windows version pattern")
            .find(&output)
            .map(|version| version.as_str().to_owned());
    }
    if cfg!(target_os = "macos") {
        if let Some(version) = version_output("sw_vers", &["-productVersion"]) {
            return Some(version);
        }
    }
    version_output("uname", &["-r"])
}

/// Get version of an installed tool
fn get_tool_version(tool_name: &str, version_flag: &str, verbose: bool) -> Option<String> {
    let started = std::time::Instant::now();
    let output = match Command::new(tool_name).arg(version_flag).output() {
        Ok(output) => output,
        Err(error) => {
            if verbose {
                let reason = if error.kind() == std::io::ErrorKind::NotFound {
                    "not found in PATH".to_string()
                } else {
                    error.to_string()
                };
                println!("[verbose] {tool_name}: {reason} ({:?})", started.elapsed());
            }
            return None;
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined = format!("{}{}", stdout, stderr).trim().to_string();

    if verbose {
        println!(
            "[verbose] {} {}: exit={}, elapsed={:?}, output=\"{}\"",
            tool_name,
            version_flag,
            output.status.code().unwrap_or(-1),
            started.elapsed(),
            combined.chars().take(100).collect::<String>()
        );
    }

    if combined.is_empty() {
        return None;
    }

    combined.lines().next().map(String::from)
}
