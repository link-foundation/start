//! Shared with docker-watcher.js. A PID is a hint, the shell marker proves
//! which execution, attempt, container and log the process is watching.
use crate::atomic_write::atomic_write;
use crate::execution_store::{get_default_app_folder, LockManager};
use sha2::{Digest, Sha256};
use std::fs;
use std::io;
use std::path::Path;
use std::process::{Command, Stdio};

fn digest(value: &str) -> String {
    Sha256::digest(value.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(target_os = "linux")]
fn matches_watcher(pid: u32, marker: &str) -> io::Result<bool> {
    let data = match fs::read(format!("/proc/{pid}/cmdline")) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        other => other?,
    };
    let mut args = data.split(|&b| b == 0);
    Ok(args.nth(1) == Some(b"-c".as_slice()) && args.nth(1) == Some(marker.as_bytes()))
}

#[cfg(not(target_os = "linux"))]
fn matches_watcher(pid: u32, marker: &str) -> io::Result<bool> {
    #[cfg(windows)]
    let output = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-Command",
            &format!("(Get-CimInstance Win32_Process -Filter 'ProcessId={pid}').CommandLine"),
        ])
        .output()?;
    #[cfg(not(windows))]
    let output = Command::new("ps")
        .args(["-ww", "-p", &pid.to_string(), "-o", "args="])
        .output()?;
    if !output.status.success() && output.status.code() != Some(1) {
        return Err(io::Error::other(
            "Cannot inspect the completion watcher process",
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim_end()
        .ends_with(&format!(" {marker}")))
}

/// True for a new spawn, false for a verified surviving watcher.
pub(super) fn ensure_watcher(
    script: &str,
    execution_id: Option<&str>,
    attempt: u64,
    container: &str,
    log: Option<&Path>,
) -> io::Result<bool> {
    let launch = |marker: &str| -> io::Result<u32> {
        let child = Command::new("sh")
            .args(["-c", script, marker])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let pid = child.id();
        crate::execution_deadline::reap_detached(child);
        Ok(pid)
    };
    let Some(uuid) = execution_id else {
        launch("sh")?;
        return Ok(true);
    };
    let dir = get_default_app_folder().join("watchers");
    fs::create_dir_all(&dir)?;
    let file = dir.join(format!("{}.pid", digest(uuid)));
    let identity = serde_json::json!([
        uuid,
        attempt,
        container,
        log.unwrap_or_else(|| Path::new("")).to_string_lossy()
    ]);
    let marker = format!("start-command-watcher-{}", digest(&identity.to_string()));
    let mut lock = LockManager::new(file.with_extension("pid.lock"));
    if !lock.acquire(30000) {
        return Err(io::Error::other(
            "Could not acquire the completion watcher lock",
        ));
    }
    match fs::read_to_string(&file) {
        Ok(text) => {
            if let Ok(pid) = text.parse::<u32>() {
                if pid > 0 && matches_watcher(pid, &marker)? {
                    return Ok(false);
                }
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let pid = launch(&marker)?;
    atomic_write(&file, pid.to_string().as_bytes())?;
    Ok(true)
}
