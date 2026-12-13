//! Failure handler for start-command
//!
//! Handles command failures - detects repository, uploads logs, creates issues

use std::env;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::LazyLock;

use crate::isolation::get_timestamp;
use crate::log_sanitizer::sanitize_text;

/// Configuration for the failure handler
#[derive(Debug, Default)]
pub struct Config {
    /// Disable automatic issue creation
    pub disable_auto_issue: bool,
    /// Disable log upload
    pub disable_log_upload: bool,
    /// Verbose mode
    pub verbose: bool,
}

/// Repository information
#[derive(Debug, Clone)]
pub struct RepoInfo {
    /// Repository owner
    pub owner: String,
    /// Repository name
    pub repo: String,
    /// Full URL
    pub url: String,
}

/// Handle command failure - detect repository, upload log, create issue
pub fn handle_failure(
    config: &Config,
    cmd_name: &str,
    full_command: &str,
    exit_code: i32,
    log_path: &str,
) {
    println!();

    // Check if auto-issue is disabled
    if config.disable_auto_issue {
        if config.verbose {
            println!("Auto-issue creation disabled via START_DISABLE_AUTO_ISSUE");
        }
        return;
    }

    // Try to detect repository for the command
    let repo_info = match detect_repository(cmd_name) {
        Some(info) => info,
        None => {
            println!("Repository not detected - automatic issue creation skipped");
            return;
        }
    };

    println!("Detected repository: {}", repo_info.url);

    // Check if gh CLI is available and authenticated
    if !is_gh_authenticated() {
        println!("GitHub CLI not authenticated - automatic issue creation skipped");
        println!("Run \"gh auth login\" to enable automatic issue creation");
        return;
    }

    // Try to upload log
    let mut log_url = None;
    if config.disable_log_upload {
        if config.verbose {
            println!("Log upload disabled via START_DISABLE_LOG_UPLOAD");
        }
    } else {
        log_url = upload_log_with_options(log_path, config.verbose);
        if let Some(ref url) = log_url {
            println!("Log uploaded: {}", url);
        }
    }

    // Check if we can create issues in this repository
    if !can_create_issue(&repo_info.owner, &repo_info.repo) {
        println!("Cannot create issue in repository - skipping issue creation");
        return;
    }

    // Create issue
    if let Some(issue_url) = create_issue(&repo_info, full_command, exit_code, log_url.as_deref()) {
        println!("Issue created: {}", issue_url);
    }
}

fn tool_output(command: &str, args: &[&str]) -> Option<String> {
    let output = Command::new(command).args(args).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn package_path_match(value: &str) -> Option<regex::Match<'_>> {
    static PACKAGE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r#"(?:^|[/\\'"\s])node_modules[/\\]((?:@[^/\\'"\s]+[/\\])?[^@/\\'"\s]+)"#)
            .expect("valid package path pattern")
    });
    PACKAGE.captures_iter(value).last()?.get(1)
}

fn installed_repository(package_dir: &Path) -> Option<RepoInfo> {
    let bytes = fs::read(package_dir.join("package.json")).ok()?;
    let manifest: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    ["repository", "bugs"].into_iter().find_map(|field| {
        let value = manifest.get(field)?;
        let url = value.get("url").unwrap_or(value).as_str()?;
        parse_git_url(url)
    })
}

fn registry_repository(package_name: &str) -> Option<RepoInfo> {
    for (manager, command) in [("bun", "info"), ("npm", "view")] {
        for field in ["repository.url", "bugs.url"] {
            let mut args = vec![command, package_name, field];
            if manager == "bun" {
                args.push("--json");
            }
            let Some(output) = tool_output(manager, &args) else {
                continue;
            };
            let url = if manager == "bun" {
                let Ok(url) = serde_json::from_str::<String>(&output) else {
                    continue;
                };
                url
            } else {
                output
            };
            if let Some(repo) = parse_git_url(&url) {
                return Some(repo);
            }
        }
    }
    None
}

fn bun_shim_target(command_path: &Path) -> Option<PathBuf> {
    if !command_path.extension()?.eq_ignore_ascii_case("exe") {
        return None;
    }

    // Bun's Windows bin linker limits its sidecar to 32,768 UTF-16 units.
    let mut data = Vec::new();
    fs::File::open(command_path.with_extension("bunx"))
        .ok()?
        .take(65537)
        .read_to_end(&mut data)
        .ok()?;
    if data.len() < 8 || data.len() % 2 != 0 {
        return None;
    }

    // Bun's BinLinkingShim v5 stores the quoted UTF-16 path before the
    // optional shebang data, followed by its format and path flags.
    let flags = u16::from_le_bytes(data[data.len() - 2..].try_into().ok()?);
    if flags >> 4 != 2739 {
        return None;
    }
    let length = if flags & 4 != 0 {
        if data.len() < 18 {
            return None;
        }
        u32::from_le_bytes(data[data.len() - 10..data.len() - 6].try_into().ok()?) as usize
    } else {
        data.len() - 6
    };
    if length < 2
        || length % 2 != 0
        || length > data.len() - 6
        || data[length..length + 4] != [b'"', 0, 0, 0]
    {
        return None;
    }
    let units: Vec<_> = data[..length]
        .as_chunks::<2>()
        .0
        .iter()
        .copied()
        .map(u16::from_le_bytes)
        .collect();
    let target = PathBuf::from(String::from_utf16(&units).ok()?);
    let absolute = flags & 8 != 0;
    if target.is_absolute() != absolute {
        return None;
    }
    if absolute {
        Some(target)
    } else {
        Some(command_path.parent()?.parent()?.join(target))
    }
}

/// Detect the repository of an installed JavaScript command.
pub fn detect_repository(cmd_name: &str) -> Option<RepoInfo> {
    let tool = if cfg!(windows) { "where" } else { "which" };
    let resolved = tool_output(tool, &[cmd_name])?;
    let cmd_path = Path::new(resolved.lines().next()?.trim());
    let target = bun_shim_target(cmd_path);
    let real_path = fs::canonicalize(target.as_deref().unwrap_or(cmd_path)).ok()?;
    let real_path = real_path.to_string_lossy();
    if let Some(installed) = package_path_match(&real_path) {
        let package_dir = Path::new(&real_path[..installed.end()]);
        return installed_repository(package_dir)
            .or_else(|| registry_repository(&installed.as_str().replace('\\', "/")));
    }

    let shim = fs::read_to_string(cmd_path).ok()?;
    if let Some(package) = package_path_match(&shim) {
        return registry_repository(&package.as_str().replace('\\', "/"));
    }
    if shim.starts_with("#!/usr/bin/env node") {
        return registry_repository(cmd_name);
    }
    let npm_root = tool_output("npm", &["root", "-g"])?;
    let npm_bin = Path::new(&npm_root).parent()?.join("bin");
    if cmd_path.parent()? == npm_bin {
        return registry_repository(cmd_name);
    }
    None
}

/// Parse a git URL to extract owner, repo, and normalized URL
pub fn parse_git_url(url: &str) -> Option<RepoInfo> {
    static GITHUB: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)^(?:(?:git\+)?(?:https?|ssh|git)://(?:git@)?|git@)?(?:www\.)?github\.com[/:]([a-z0-9-]+)/([a-z0-9._-]+)(?:[/?#]|$)",
        )
        .expect("valid GitHub repository URL pattern")
    });
    let caps = GITHUB.captures(url.trim())?;
    let owner = caps.get(1)?.as_str();
    let repo = caps.get(2)?.as_str();
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    if matches!(repo, "" | "." | "..") {
        return None;
    }

    Some(RepoInfo {
        owner: owner.to_string(),
        repo: repo.to_string(),
        url: format!("https://github.com/{}/{}", owner, repo),
    })
}

/// Check if GitHub CLI is authenticated
pub fn is_gh_authenticated() -> bool {
    Command::new("gh")
        .args(["auth", "status"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Check if gh-upload-log is available
pub fn is_gh_upload_log_available() -> bool {
    is_command_available("gh-upload-log")
}

fn is_command_available(command: &str) -> bool {
    let which_cmd = if cfg!(windows) { "where" } else { "which" };
    Command::new(which_cmd)
        .arg(command)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Install gh-upload-log with an available JavaScript package manager.
pub fn ensure_gh_upload_log_available() -> Result<(), String> {
    if is_gh_upload_log_available() {
        return Ok(());
    }

    let installers: [(&str, &[&str]); 2] = [
        ("bun", &["install", "-g", "gh-upload-log"]),
        ("npm", &["install", "-g", "gh-upload-log"]),
    ];

    for (command, args) in installers {
        if !is_command_available(command) {
            continue;
        }

        println!(
            "gh-upload-log not found; installing with: {} {}",
            command,
            args.join(" ")
        );
        let installed = Command::new(command)
            .args(args)
            .status()
            .map(|status| status.success())
            .unwrap_or(false);

        if installed && is_gh_upload_log_available() {
            return Ok(());
        }
    }

    Err(
        "gh-upload-log is not installed and automatic installation did not make it available on PATH."
            .to_string(),
    )
}

/// Upload a stored log to a private repository and report its URL.
pub fn upload_log_interactive(log_path: &str) -> Result<i32, String> {
    upload_log_interactive_with_options(log_path, false, false)
}

/// Publish through the same bounded path used by the stored-execution query.
pub fn upload_log_interactive_with_options(
    log_path: &str,
    no_sanitize: bool,
    verbose: bool,
) -> Result<i32, String> {
    crate::log_uploader::upload_log_path(log_path, no_sanitize, verbose)
}

/// Publish the failure log through the same verified stream as --upload-log.
pub fn upload_log(log_path: &str) -> Option<String> {
    upload_log_with_options(log_path, false)
}

pub fn upload_log_with_options(log_path: &str, verbose: bool) -> Option<String> {
    match crate::log_uploader::publish_log_path(log_path, false, verbose) {
        Ok(url) => url,
        Err(message) => {
            println!("Warning: {message}");
            None
        }
    }
}

/// Check if we can create an issue in a repository
pub fn can_create_issue(owner: &str, repo: &str) -> bool {
    Command::new("gh")
        .args([
            "repo",
            "view",
            &format!("{}/{}", owner, repo),
            "--json",
            "name",
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Create an issue in the repository
pub fn create_issue(
    repo_info: &RepoInfo,
    full_command: &str,
    exit_code: i32,
    log_url: Option<&str>,
) -> Option<String> {
    let safe_command = match sanitize_text(full_command) {
        Ok(text) => text,
        Err(message) => {
            println!("Warning: Issue creation failed - {}", message);
            return None;
        }
    };
    let full_command = safe_command.as_str();
    let title = format!(
        "Command failed with exit code {}: {}{}",
        exit_code,
        full_command.chars().take(50).collect::<String>(),
        if full_command.len() > 50 { "..." } else { "" }
    );

    let runtime = "Rust";
    let runtime_version = env!("CARGO_PKG_VERSION");

    let mut body = String::from("## Command Execution Failure Report\n\n");
    body.push_str(&format!("**Command:** `{}`\n\n", full_command));
    body.push_str(&format!("**Exit Code:** {}\n\n", exit_code));
    body.push_str(&format!("**Timestamp:** {}\n\n", get_timestamp()));
    body.push_str("### System Information\n\n");
    body.push_str(&format!("- **Platform:** {}\n", std::env::consts::OS));
    body.push_str(&format!("- **{} Version:** {}\n", runtime, runtime_version));
    body.push_str(&format!(
        "- **Architecture:** {}\n\n",
        std::env::consts::ARCH
    ));

    if let Some(url) = log_url {
        body.push_str("### Log File\n\n");
        body.push_str(&format!("Full log available at: {}\n\n", url));
    }

    body.push_str("---\n");
    body.push_str("*This issue was automatically created by [start-command](https://github.com/link-foundation/start)*\n");

    // No shell is involved: `Command` passes each argument through verbatim, so
    // escaping quotes here would only put backslashes into the issue text and
    // flatten its newlines into the two characters "\n" (issue #168).
    let output = Command::new("gh")
        .args([
            "issue",
            "create",
            "--repo",
            &format!("{}/{}", repo_info.owner, repo_info.repo),
            "--title",
            &title,
            "--body",
            &body,
        ])
        .output()
        .ok()?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        println!("Warning: Issue creation failed - {}", stderr);
        return None;
    }

    let result = String::from_utf8_lossy(&output.stdout);
    let url_re = regex::Regex::new(r"https://github\.com/[^\s]+").ok()?;
    url_re.find(&result).map(|m| m.as_str().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_git_url_https() {
        let info = parse_git_url("https://github.com/owner/repo").unwrap();
        assert_eq!(info.owner, "owner");
        assert_eq!(info.repo, "repo");
        assert_eq!(info.url, "https://github.com/owner/repo");
    }

    #[test]
    fn test_parse_git_url_ssh() {
        let info = parse_git_url("git@github.com:owner/repo.git").unwrap();
        assert_eq!(info.owner, "owner");
        assert_eq!(info.repo, "repo");
    }

    #[test]
    fn test_parse_git_url_with_git_suffix() {
        let info = parse_git_url("https://github.com/owner/repo.git").unwrap();
        assert_eq!(info.repo, "repo");
    }

    #[test]
    fn test_parse_git_url_invalid() {
        assert!(parse_git_url("").is_none());
        assert!(parse_git_url("not a url").is_none());
    }
}
