//! Shared JSON observation batches. Only a database writer retires a batch,
//! after the atomic lino replacement. Readers never take the writer lock.
use super::{ExecutionRecord, ExecutionStatus, ExecutionStore, LockManager, LOCK_TIMEOUT_MS};
use crate::execution_pause::{cleared_pause_options, paused_options};
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    path::PathBuf,
};

pub(super) fn identity(r: &ExecutionRecord) -> Value {
    json!([
        r.uuid,
        r.start_time,
        r.attempt.as_ref().map(|a| a.number),
        r.options.get("sessionName"),
        r.options.get("resumeCount")
    ])
}
impl ExecutionRecord {
    pub(crate) fn same_attempt(&self, other: &Self) -> bool {
        identity(self) == identity(other)
    }
}
// An exit observed while the launcher waits must survive the final save.
pub(super) fn merge_launch(current: &ExecutionRecord, record: &ExecutionRecord) -> ExecutionRecord {
    if record.options.get("launchPending") != Some(&Value::Bool(false))
        || record.status.is_terminal()
        || !current.status.is_terminal()
        || identity(current) != identity(record)
    {
        let mut merged = record.clone();
        if let Some(at) = current.options.get("stopRequestedAt") {
            if identity(current) == identity(record) {
                merged
                    .options
                    .entry("stopRequestedAt".to_string())
                    .or_insert_with(|| at.clone());
            }
        }
        return merged;
    }
    let mut merged = current.clone();
    for (key, value) in &record.options {
        if key == "containerId" || key == "launchPending" || !merged.options.contains_key(key) {
            merged.options.insert(key.clone(), value.clone());
        }
    }
    if let (Some(stored), Some(launch)) = (&mut merged.attempt, &record.attempt) {
        if launch.launch_accepted_at.is_some() {
            stored.launch_accepted_at = launch.launch_accepted_at.clone();
        }
    }
    merged
}
fn pause_time(r: &ExecutionRecord) -> Option<&Value> {
    r.options
        .get("pausedAt")
        .or_else(|| r.options.get("unpausedAt"))
}
fn pending(r: &ExecutionRecord) -> bool {
    r.options.get("launchPending") == Some(&Value::Bool(true))
}
fn exit(r: &ExecutionRecord) -> Value {
    json!({"exitCode":r.exit_code,"endTime":r.end_time,"endTimeSource":r.end_time_source,"observedAt":r.observed_at,"containerId":r.options.get("containerId"),"containerStartedAt":r.container_started_at})
}
// The writer repeats this comparison under executions.lock on overlay.
fn reservation(r: &ExecutionRecord) -> Value {
    let owner = r.options.get("launchOwner");
    json!([
        r.attempt.as_ref().map(|a| &a.started_at),
        owner.map(|v| &v["hostname"]),
        owner.map(|v| &v["pid"]),
        r.options.get("containerId")
    ])
}
fn observation(stored: &ExecutionRecord, r: &ExecutionRecord) -> Option<Value> {
    let mut change = json!({"key":identity(stored)});
    if stored.status.is_terminal()
        && stored.container_state.is_none()
        && r.container_state.as_deref() == Some("removed")
    {
        change["removed"] = json!(r.container_removed_observed_at);
    }
    let paused =
        |record: &ExecutionRecord| record.options.get("paused") == Some(&Value::Bool(true));
    if r.docker_state.is_some() && paused(r) != paused(stored) {
        change["pause"] =
            json!({"paused":paused(r),"at":pause_time(r),"previous":pause_time(stored)});
    }
    if pending(stored) && !pending(r) && r.status == ExecutionStatus::Executed {
        change["exit"] = exit(r);
        change["exit"]["reservation"] = reservation(stored);
    }
    (change.as_object()?.len() > 1).then_some(change)
}
fn apply(r: &mut ExecutionRecord, change: &Value) {
    if identity(r) != change["key"] {
        return;
    }
    let text = |v: &Value| v.as_str().map(str::to_owned);
    let stop = &change["stop"];
    if stop.is_object() && json!(r.options.get("stopRequestedAt")) == stop["previous"] {
        if stop["at"].is_null() {
            r.options.remove("stopRequestedAt");
        } else {
            r.options
                .insert("stopRequestedAt".into(), stop["at"].clone());
        }
    }
    let e = &change["exit"];
    if e.is_object()
        && pending(r)
        && !r.status.is_terminal()
        && (e["stopped"] == true
            || (!crate::launch_owner::has_active_launch(r) && e["reservation"] == reservation(r)))
    {
        r.status = ExecutionStatus::Executed;
        r.exit_code = e["exitCode"].as_i64().and_then(|v| v.try_into().ok());
        r.end_time = text(&e["endTime"]);
        r.end_time_source = text(&e["endTimeSource"]);
        r.observed_at = text(&e["observedAt"]);
        r.options.insert("launchPending".into(), json!(false));
        if let Some(started) = text(&e["containerStartedAt"]) {
            r.container_started_at = Some(started);
        }
        if e["containerId"].is_string() {
            r.options
                .insert("containerId".into(), e["containerId"].clone());
        }
    }
    if r.status.is_terminal() && r.container_state.is_none() && change["removed"].is_string() {
        r.container_state = Some("removed".into());
        r.container_removed_observed_at = text(&change["removed"]);
    }
    let p = &change["pause"];
    if let Some(paused) = p["paused"].as_bool() {
        if json!(pause_time(r)) == p["previous"]
            && (r.options.get("paused") == Some(&Value::Bool(true))) != paused
        {
            let at = p["at"].as_str();
            r.options = if paused {
                paused_options(&r.options, None, None, at)
            } else {
                cleared_pause_options(&r.options, p["endedBy"].as_str().unwrap_or("reconcile"), at)
            };
        }
    }
}

fn read(file: &PathBuf) -> Option<Vec<Value>> {
    serde_json::from_slice(&fs::read(file).ok()?).ok()
}

impl ExecutionStore {
    fn publish(&self, changes: Vec<Value>, suffix: &str) -> std::io::Result<()> {
        let batch = format!(
            "{}-{}",
            chrono::Utc::now().timestamp_millis(),
            uuid::Uuid::new_v4()
        );
        self.publish_batch(changes, suffix, &batch)
    }

    fn publish_batch(&self, changes: Vec<Value>, suffix: &str, batch: &str) -> std::io::Result<()> {
        if changes.is_empty() {
            return Ok(());
        }
        let dir = self.app_folder.join("observations");
        fs::create_dir_all(&dir)?;
        let file = dir.join(format!("{batch}.{suffix}"));
        crate::atomic_write::atomic_write(&file, &serde_json::to_vec(&changes)?)
    }
    // The undo sorts after the intent even within one clock tick. Compare
    // markers on replay so a late rejection cannot undo a later stop.
    pub(crate) fn request_stop(
        &self,
        record: &ExecutionRecord,
    ) -> Result<impl FnOnce() + '_, String> {
        let key = identity(record);
        let previous = json!(record.options.get("stopRequestedAt"));
        let mut now = chrono::Utc::now();
        if let Some(last) = previous
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        {
            if last.timestamp_millis() >= now.timestamp_millis() {
                now = last.with_timezone(&chrono::Utc) + chrono::Duration::milliseconds(1);
            }
        }
        let at = json!(now.to_rfc3339());
        let batch = format!("{}-{}", now.timestamp_millis(), uuid::Uuid::new_v4());
        let change = json!({"key":key, "stop":{"previous":previous, "at":at}});
        self.publish_batch(vec![change], "json", &batch)
            .map_err(|e| e.to_string())?;
        self.log(&format!("Queued stop intent for {}", record.uuid));
        let uuid = record.uuid.clone();
        let owns_intent = move |key: &Value, at: &Value| {
            self.get(&uuid).is_some_and(|r| {
                identity(&r) == *key && r.options.get("stopRequestedAt") == Some(at)
            })
        };
        if !owns_intent(&key, &at) {
            return Err("Execution or stop intent changed before dispatch".into());
        }
        Ok(move || {
            if !owns_intent(&key, &at) {
                return;
            }
            let undo = json!({"key":key, "stop":{"previous":at, "at":previous}});
            if let Err(e) = self.publish_batch(vec![undo], "undo.json", &batch) {
                self.log(&format!("Could not restore stop intent: {e}"));
            }
        })
    }

    pub(crate) fn queue_pause_end(&self, record: &ExecutionRecord, action: &str) {
        let pause = json!({"paused":false, "previous":pause_time(record), "at":chrono::Utc::now().to_rfc3339(), "endedBy":action});
        if let Err(e) = self.publish(vec![json!({"key":identity(record), "pause":pause})], "json") {
            self.log(&format!("Could not record end of pause: {e}"));
        }
    }

    pub fn queue_observations(&self, stored: &[ExecutionRecord], reported: &[ExecutionRecord]) {
        let changes = stored
            .iter()
            .zip(reported)
            .filter_map(|(old, new)| observation(old, new))
            .collect();
        if let Err(e) = self.publish(changes, "json") {
            self.log(&format!("Could not queue status observations: {e}"));
        }
    }
    pub fn save_stopped_launch(&self, r: &ExecutionRecord) {
        let mut stopped = r.clone();
        stopped.end_time_source = Some("observed-at".into());
        stopped.observed_at = stopped.end_time.clone();
        if self.save_reserved(&stopped, None, true).is_err() {
            let mut facts = exit(&stopped);
            facts["stopped"] = json!(true);
            if let Err(e) =
                self.publish(vec![json!({"key":identity(&stopped),"exit":facts})], "json")
            {
                eprintln!("Could not journal stopped launch {}: {e}", r.uuid);
            }
        }
    }
    fn batches(&self, suffix: &str) -> Vec<PathBuf> {
        let mut files: Vec<_> = fs::read_dir(self.app_folder.join("observations"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|ext| ext == suffix))
            .collect();
        files.sort();
        files
    }
    pub(super) fn overlay(&self, records: &mut [ExecutionRecord]) -> Vec<PathBuf> {
        let files = self.batches("json");
        if files.is_empty() {
            return files;
        }
        let mut by_id: HashMap<_, _> = records.iter_mut().map(|r| (r.uuid.clone(), r)).collect();
        files
            .into_iter()
            .filter(|file| {
                let Some(changes) = read(file) else {
                    return false;
                };
                for change in changes {
                    if let Some(r) = change["key"][0].as_str().and_then(|id| by_id.get_mut(id)) {
                        apply(r, &change);
                    }
                }
                true
            })
            .collect()
    }
    pub(super) fn retire(&self, files: Vec<PathBuf>) {
        for file in files {
            if self.use_links {
                let _ = fs::rename(&file, file.with_extension("json.links"));
            } else {
                let _ = fs::remove_file(file);
            }
        }
    }
    pub(super) fn links_lock(&self) -> LockManager {
        LockManager::new(self.app_folder.join("executions.links.lock"))
    }
    pub(super) fn mirror(&self, lock: Option<LockManager>, ids: &[&str], launch: bool) -> bool {
        drop(lock);
        if !self.use_links {
            return true;
        }
        let mut links = self.links_lock();
        if !links.acquire(if launch { 1 } else { LOCK_TIMEOUT_MS }) {
            let _ = self.publish(ids.iter().map(|id| json!({"key":[id]})).collect(), "links");
            return false;
        }
        let files = if launch {
            Vec::new()
        } else {
            self.batches("links")
        };
        let mut pending: BTreeSet<_> = ids.iter().map(|s| s.to_string()).collect();
        let uncommitted = if ids.is_empty() {
            self.batches("json")
        } else {
            Vec::new()
        };
        for file in files.iter().chain(&uncommitted) {
            for change in read(file).unwrap_or_default() {
                if let Some(id) = change["key"][0].as_str() {
                    pending.insert(id.to_string());
                }
            }
        }
        let current: HashMap<_, _> = self
            .read_lino_records()
            .into_iter()
            .map(|r| (r.uuid.clone(), r))
            .collect();
        let mut ok = true;
        for id in pending {
            ok &= match current.get(&id) {
                Some(r) => self.write_links_record(r, false),
                None => self.delete_links_record(&id),
            };
        }
        if ok {
            for file in files {
                let _ = fs::remove_file(file);
            }
        }
        ok
    }
    pub(super) fn clear_links(&self) -> Result<(), String> {
        if self.use_links {
            let mut links = self.links_lock();
            if !links.acquire(LOCK_TIMEOUT_MS) {
                return Err("Failed to acquire links lock".into());
            }
            let _ = fs::remove_file(&self.links_db_path);
            for r in self.read_lino_records() {
                self.write_links_record(&r, true);
            }
        }
        Ok(())
    }
}
