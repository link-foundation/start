//! Per-attempt Docker setup, interoperable with the JavaScript launcher.
use crate::{
    execution_store::{ExecutionRecord, ExecutionStore},
    launch_owner::has_active_launch,
    status_probe::inspect_owned_docker,
};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, ErrorKind},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

#[derive(Debug, Clone)]
pub struct Setup {
    pub dir: PathBuf,
    seconds: u64,
    start: Instant,
}

fn directory(store: &ExecutionStore, token: &str) -> io::Result<PathBuf> {
    if uuid::Uuid::parse_str(token).is_err() {
        return Err(io::Error::other("Invalid Docker setup"));
    }
    std::path::absolute(store.app_folder().join("docker-setup").join(token))
}

#[cfg(unix)]
fn permissions(path: &Path, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}
#[cfg(not(unix))]
fn permissions(_: &Path, _: u32) -> io::Result<()> {
    Ok(())
}

pub fn prepare(
    store: Option<&ExecutionStore>,
    record: &mut ExecutionRecord,
    seconds: u64,
    attempt: u64,
) -> io::Result<Setup> {
    let token = uuid::Uuid::new_v4().to_string();
    let dir = directory(
        store.ok_or_else(|| io::Error::other("Docker setup requires execution tracking"))?,
        &token,
    )?;
    fs::create_dir_all(&dir)?;
    permissions(&dir, 0o700)?;
    for (child, mode) in [("events", 0o777), ("control", 0o755)] {
        fs::create_dir(dir.join(child))?;
        permissions(&dir.join(child), mode)?;
    }
    for action in ["release", "abort"] {
        fs::write(dir.join(action), format!("{action}\n"))?;
        permissions(&dir.join(action), 0o644)?;
    }
    record.options.insert(
        "dockerSetup".into(),
        json!({ "token": token, "seconds": seconds, "attempt": attempt }),
    );
    Ok(Setup {
        dir,
        seconds,
        start: Instant::now(),
    })
}

impl Setup {
    pub fn args(&self) -> (Vec<String>, Vec<String>) {
        let dir = self.dir.display();
        let flags = vec![
            "--cidfile".into(),
            self.dir.join("cid").display().to_string(),
            "--mount".into(),
            format!("type=bind,src={dir}/control,dst=/run/start-control,readonly"),
            "--mount".into(),
            format!("type=bind,src={dir}/events,dst=/run/start-events"),
            "--entrypoint".into(),
            "/bin/sh".into(),
        ];
        let prefix = vec![
            "-c".into(),
            include_str!("../../docker-setup.sh").into(),
            "start-setup".into(),
            "/run/start-control".into(),
            "/run/start-events".into(),
            self.seconds.to_string(),
        ];
        (flags, prefix)
    }
    pub fn finish(&self, success: bool) -> io::Result<()> {
        if !success {
            decide(&self.dir, "abort")?;
        }
        fs::write(
            self.dir.join(if success { "accepted" } else { "failed" }),
            self.start.elapsed().as_millis().to_string(),
        )
    }
    pub fn container_id(&self) -> Option<String> {
        container_id(&self.dir)
    }
}
fn container_id(dir: &Path) -> Option<String> {
    let id = fs::read_to_string(dir.join("cid")).ok()?.trim().to_owned();
    (id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
    .then_some(id)
}
fn decision(dir: &Path) -> io::Result<Option<String>> {
    match fs::read_to_string(dir.join("control/decision")) {
        Ok(s) => Ok(Some(s.trim().to_string())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}
fn decide(dir: &Path, action: &str) -> io::Result<bool> {
    if let Err(e) = fs::hard_link(dir.join(action), dir.join("control/decision")) {
        if e.kind() != ErrorKind::AlreadyExists {
            return Err(e);
        }
    }
    Ok(decision(dir)?.as_deref() == Some(action))
}
pub fn cancel(store: &ExecutionStore, record: &ExecutionRecord) -> bool {
    if let Some(token) = record
        .options
        .get("dockerSetup")
        .and_then(|v| v["token"].as_str())
    {
        if let Ok(dir) = directory(store, token) {
            let _ = decide(&dir, "abort");
            return container_id(&dir).is_some();
        }
    }
    false
}

pub(crate) fn reserved_id(store: &ExecutionStore, record: &ExecutionRecord) -> Option<String> {
    let token = record.options.get("dockerSetup")?["token"].as_str()?;
    container_id(&directory(store, token).ok()?)
}

// Parse event names only. Never follow symlinks or open container-created files.
fn receipts(dir: &Path, seconds: u64) -> io::Result<(Value, Option<u64>)> {
    let mut times = std::collections::BTreeMap::new();
    let mut deadline = None;
    for file in fs::read_dir(dir.join("events"))? {
        let name = file?.file_name();
        let Some(name) = name.to_str() else { continue };
        let mut fields = name.split('-');
        let Some(stage @ ("ready" | "started" | "released" | "expired" | "cancelled" | "aborted")) =
            fields.next()
        else {
            continue;
        };
        let Some(time) = fields
            .next()
            .filter(|v| v.len() <= 15)
            .and_then(|v| v.parse::<i64>().ok())
        else {
            continue;
        };
        if stage == "ready" {
            deadline = fields
                .next()
                .filter(|v| v.len() <= 11)
                .and_then(|v| v.parse::<u64>().ok())
                .map(|epoch| (epoch + seconds) * 1000);
        }
        times.insert(stage.to_owned(), time);
    }
    let mut elapsed = json!({});
    if let Some(start) = times.get("ready") {
        for (stage, at) in &times {
            elapsed[stage] = json!(at - start);
        }
    }
    Ok((elapsed, deadline))
}

fn current(
    store: &ExecutionStore,
    identifier: &str,
) -> io::Result<(ExecutionRecord, PathBuf, Value)> {
    let error = || io::Error::other("No current Docker setup");
    let record = store.get(identifier).ok_or_else(error)?;
    let setup = record.options.get("dockerSetup").ok_or_else(error)?.clone();
    if setup["attempt"] != crate::execution_attempt::current_attempt_number(&record) {
        return Err(error());
    }
    let dir = directory(store, setup["token"].as_str().ok_or_else(error)?)?;
    Ok((record, dir, setup))
}

pub fn status(store: &ExecutionStore, identifier: &str) -> io::Result<Value> {
    let (record, dir, setup) = current(store, identifier)?;
    let id = container_id(&dir);
    let state = id
        .as_ref()
        .and_then(|expected| inspect_owned_docker(&record).filter(|(actual, _)| actual == expected))
        .map(|(_, v)| v)
        .unwrap_or(Value::Null);
    let verified = state.is_object();
    let choice = decision(&dir)?;
    let (times, deadline) = receipts(&dir, setup["seconds"].as_u64().unwrap_or_default())?;
    let started = times["started"].is_number();
    let stopped =
        state["Running"] == false && matches!(state["Status"].as_str(), Some("exited" | "dead"));
    let failed = dir.join("failed").exists();
    let elapsed = fs::read_to_string(dir.join(if failed { "failed" } else { "accepted" }))
        .ok()
        .and_then(|s| s.parse::<u64>().ok());
    let launcher_error = if failed {
        Some("launch-failed")
    } else if elapsed.is_none() && !has_active_launch(&record) {
        Some("launcher-lost")
    } else {
        None
    };
    let setup_error = ["expired", "cancelled", "aborted"]
        .into_iter()
        .find(|key| times[key].is_number())
        .or((!started && stopped).then_some("interrupted"));
    let stage = if started {
        if stopped {
            "finished"
        } else {
            "started"
        }
    } else if let Some(error) = setup_error {
        error
    } else if launcher_error.is_some() {
        "failed"
    } else if let Some(action) = &choice {
        if action == "abort" {
            "aborting"
        } else {
            "releasing"
        }
    } else if verified && state["Running"] == true && state["Paused"] != true && deadline.is_some()
    {
        "ready-for-setup"
    } else if id.is_some() && !verified {
        "unverified"
    } else {
        "launching"
    };
    let handle = format!(
        "{}:{}:{}",
        record.uuid,
        setup["attempt"],
        id.as_deref()
            .unwrap_or_else(|| setup["token"].as_str().unwrap_or_default())
    );
    Ok(json!({
        "uuid": record.uuid,
        "attempt": setup["attempt"],
        "containerId": id,
        "verified": verified,
        "handle": handle,
        "stage": stage,
        "decision": choice,
        "setupDeadlineUnixMs": deadline,
        "launcherElapsedMs": elapsed,
        "timingsMs": times,
        "commandStarted": started,
        "launcherError": launcher_error,
        "setupError": setup_error,
        "workloadExitCode": (started && stopped).then_some(&state["ExitCode"])
    }))
}

fn action(store: &ExecutionStore, handle: &str, action: &str) -> io::Result<Value> {
    let uuid = handle.split(':').next().unwrap_or_default();
    let state = status(store, uuid)?;
    let (record, dir, setup) = current(store, uuid)?;
    let early_abort = action == "abort"
        && handle
            == format!(
                "{uuid}:{}:{}",
                setup["attempt"],
                setup["token"].as_str().unwrap_or_default()
            );
    if (!early_abort && state["handle"] != handle)
        || record.uuid != uuid
        || state["attempt"] != setup["attempt"]
        || (!early_abort && !state["containerId"].is_null() && state["verified"] != true)
        || (action == "release"
            && state["decision"] != "release"
            && state["stage"] != "ready-for-setup")
    {
        return Err(io::Error::other("Stale or unverified Docker setup"));
    }
    let id = container_id(&dir);
    if (!early_abort && json!(id) != state["containerId"]) || !decide(&dir, action)? {
        return Err(io::Error::other("Conflicting Docker setup decision"));
    }
    status(store, uuid)
}

pub fn query(store: Option<&ExecutionStore>, mode: &str, arg: &str) -> io::Result<Value> {
    let store =
        store.ok_or_else(|| io::Error::other("Docker setup requires execution tracking"))?;
    match mode {
        "--setup-status" => status(store, arg),
        "--setup-wait" => {
            let start = Instant::now();
            while start.elapsed() < Duration::from_secs(60) {
                if store.get(arg).is_some() {
                    let state = status(store, arg)?;
                    if !matches!(state["stage"].as_str(), Some("launching" | "unverified")) {
                        return Ok(state);
                    }
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(io::Error::other("Docker setup wait elapsed"))
        }
        "--setup-release" => action(store, arg, "release"),
        "--setup-abort" => action(store, arg, "abort"),
        _ => Err(io::Error::other("Unknown setup action")),
    }
}
