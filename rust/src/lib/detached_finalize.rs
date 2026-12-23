//! Detached completion finalizer (issue #170).
//!
//! A detached Docker session outlives the CLI process that started it: the
//! foreground `start` invocation returns as soon as the container is up, so
//! nobody is left to write the terminal state back into the execution store.
//! The record therefore stayed `executing` forever, with `exitCode: null` and
//! `endTime: null`, and every `--status` query had to re-derive the outcome from
//! scratch — fabricating `endTime` with the current time in the process.
//!
//! The detached completion watcher (see `docker_cleanup`) now re-invokes the
//! `start` binary with a hidden flag once the container is gone, handing over
//! the facts it already read out of a single `docker inspect`. The finalizer is
//! deliberately silent and infallible: it is a short-lived child process on a
//! host whose CLI invocation is long gone, so a bookkeeping failure must never
//! surface as an error in a log the user is reading for the command's output.

use std::path::PathBuf;

use chrono::Utc;
use serde_json::Value;

use crate::cgroup_memory::{cgroup_shell_vars, parse_cgroup_memory_sample};
use crate::container_removal::{
    mark_container_removed, CONTAINER_REMOVED_ENV, CONTAINER_STATE_REMOVED,
};
use crate::docker_post_mortem::{normalize_docker_timestamp, shell_vars};
use crate::execution_attempt::{append_lifecycle, read_attempt_activity, read_attempt_log_tail};
use crate::execution_store::{
    ExecutionRecord, ExecutionStatus, ExecutionStore, ExecutionStoreOptions,
};
use crate::exit_reason::{
    attach_record_memory_exhaustion, describe_exit_code_str, is_quoted_exit_evidence,
    resolve_record_exit_reason, CGROUP_OOM_EXIT_REASON,
};
use crate::isolation::isolation_log::{shell_quote, FATAL_MARKER_TAIL_BYTES};

/// Hidden argument the detached watcher re-invokes this binary with.
/// Not part of the public CLI surface: it is an implementation detail of the
/// watcher, and `--help` stays free of it.
pub const INTERNAL_FINALIZE_FLAG: &str = "--internal-finalize-detached-docker";
pub const INTERNAL_KEPT_REASON: &str = "--internal-docker-kept-reason";

/// `end_time` came from `docker inspect .State.FinishedAt` — the container's
/// own clock, the only real finish time available.
pub const END_TIME_SOURCE_DOCKER_FINISHED_AT: &str = "docker-finished-at";
/// `end_time` came from the anchored `Finished:` line `start` itself wrote.
pub const END_TIME_SOURCE_LOG_FOOTER: &str = "log-footer";
/// No real finish time exists: this is when the end was *observed*.
pub const END_TIME_SOURCE_OBSERVED_AT: &str = "observed-at";

/// `exit_reason` of a record whose container exit the watcher never observed:
/// docker had no `FinishedAt` for it, so neither the exit code nor the end time
/// is a fact (issue #174).
pub const WATCHER_LOST_CONTAINER: &str = "watcher-lost-container";

/// The docker facts the watcher hands over.
#[derive(Debug, Clone, Default)]
pub struct DetachedFinalizeFacts {
    pub exit_code: String,
    pub oom_killed: String,
    pub started_at: String,
    pub finished_at: String,
    pub container_error: String,
    /// `.State.Running`: `true` means the container has not exited (issue #174).
    pub running: String,
    /// Last cgroup v2 sample of the watcher,
    /// `<memory.max> <memory.peak> <oom> <oom_kill>` (issue #182).
    pub cgroup_memory: String,
}

/// Outcome of a finalization attempt. `updated` is false when there was
/// nothing to correct (or nothing to correct it on).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinalizeOutcome {
    pub updated: bool,
    pub reason: String,
}

pub(crate) fn normalize_bool(value: &str) -> Option<bool> {
    match value.trim() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

pub(crate) fn normalize_container_error(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed == "<no value>" || trimmed == "(none)" {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Persist the terminal state of a detached execution.
///
/// Purely additive with respect to the observation-vs-verdict discipline of
/// issues #148/#151/#162: `oom_killed` and `exit_reason` are recorded as facts
/// next to the exit code, never as a substitute for it.
pub fn finalize_detached_execution(
    store: &ExecutionStore,
    execution_id: &str,
    facts: &DetachedFinalizeFacts,
) -> FinalizeOutcome {
    finalize_detached_execution_with_attempt(store, execution_id, facts, None)
}

pub fn finalize_detached_execution_with_attempt(
    store: &ExecutionStore,
    execution_id: &str,
    facts: &DetachedFinalizeFacts,
    attempt_number: Option<u64>,
) -> FinalizeOutcome {
    finalize_detached_execution_with_removal(store, execution_id, facts, attempt_number, false)
}

/// Same as [`finalize_detached_execution_with_attempt`]; `container_removed`
/// says the watcher's own `docker rm -f` removed the container (issue #225).
pub fn finalize_detached_execution_with_removal(
    store: &ExecutionStore,
    execution_id: &str,
    facts: &DetachedFinalizeFacts,
    attempt_number: Option<u64>,
    container_removed: bool,
) -> FinalizeOutcome {
    finalize_with_deadline(
        store,
        execution_id,
        facts,
        attempt_number,
        container_removed,
        false,
    )
}

fn finalize_with_deadline(
    store: &ExecutionStore,
    execution_id: &str,
    facts: &DetachedFinalizeFacts,
    attempt_number: Option<u64>,
    container_removed: bool,
    timed_out: bool,
) -> FinalizeOutcome {
    if execution_id.is_empty() {
        return FinalizeOutcome {
            updated: false,
            reason: "missing-arguments".to_string(),
        };
    }
    if normalize_bool(&facts.running) == Some(true) {
        // A running container has not finished: its record stays `executing`,
        // and `--status` keeps probing the live container (issue #174).
        return FinalizeOutcome {
            updated: false,
            reason: "still-running".to_string(),
        };
    }
    let mut record = match store.get(execution_id) {
        Some(record) => record,
        None => {
            return FinalizeOutcome {
                updated: false,
                reason: "record-not-found".to_string(),
            }
        }
    };
    if let Some(attempt) = &record.attempt {
        let started = normalize_docker_timestamp(Some(&facts.started_at));
        let older = started
            .as_deref()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .zip(chrono::DateTime::parse_from_rfc3339(&attempt.started_at).ok())
            .is_some_and(|(started, since)| started < since);
        if attempt_number.is_some_and(|number| number != attempt.number)
            || older
            || (attempt_number.is_none() && started.is_none())
        {
            return FinalizeOutcome {
                updated: false,
                reason: "stale-attempt".into(),
            };
        }
    }
    if (record.status == ExecutionStatus::TimedOut || (record.status.is_terminal() && !timed_out))
        && record.end_time.is_some()
    {
        // Already finalized (e.g. a `--status` query got there first, or the
        // watcher ran twice after a resume). Only the removal can still be new.
        if container_removed
            && record.container_state.as_deref() != Some(CONTAINER_STATE_REMOVED)
            && matches!(
                store.mark_container_removed(&record.uuid, &Utc::now().to_rfc3339()),
                Ok(Some(_))
            )
        {
            return FinalizeOutcome {
                updated: true,
                reason: "container-removed".to_string(),
            };
        }
        return FinalizeOutcome {
            updated: false,
            reason: "already-final".to_string(),
        };
    }

    let finished_at = normalize_docker_timestamp(Some(&facts.finished_at));
    let described = describe_exit_code_str(&facts.exit_code);
    // Without a `FinishedAt`, `ExitCode=0` is Docker's zero value for a container
    // that has not finished — never an observed success (issue #174).
    let exit_code = match described.code {
        Some(0) if finished_at.is_none() => None,
        code => code,
    };
    if record.options.contains_key("launchPending") {
        record
            .options
            .insert("launchPending".into(), serde_json::json!(false));
    }
    record.status = if timed_out {
        ExecutionStatus::TimedOut
    } else {
        ExecutionStatus::Executed
    };
    match exit_code {
        Some(code) => record.exit_code = Some(code),
        None => {
            if record.exit_code.is_none() || finished_at.is_none() {
                record.exit_code = Some(-1);
            }
        }
    }
    let lost = finished_at.is_none();

    match finished_at {
        Some(finished_at) => {
            record.end_time = Some(finished_at);
            record.end_time_source = Some(END_TIME_SOURCE_DOCKER_FINISHED_AT.to_string());
        }
        None => {
            // Docker has no finish time for this container (it never started, or
            // it was removed before we could look). Record *when we noticed*,
            // and say so, rather than passing observation time off as a finish
            // time (issue #170.2).
            let now = Utc::now().to_rfc3339();
            record.end_time = Some(now.clone());
            record.end_time_source = Some(END_TIME_SOURCE_OBSERVED_AT.to_string());
            record.observed_at = Some(now);
        }
    }

    if let Some(started_at) = normalize_docker_timestamp(Some(&facts.started_at)) {
        record.container_started_at = Some(started_at);
    }
    if let Some(oom_killed) = normalize_bool(&facts.oom_killed) {
        record.oom_killed = Some(oom_killed);
    }
    // Counted by the kernel for this run only, unlike the sticky `OOMKilled`.
    if let Some(cgroup_memory) = parse_cgroup_memory_sample(&facts.cgroup_memory) {
        record.cgroup_memory = Some(cgroup_memory);
    }
    let tail = read_attempt_log_tail(&record, FATAL_MARKER_TAIL_BYTES);
    record.options.insert(
        "exitEvidence".into(),
        completion_evidence(
            tail.as_deref(),
            record.exit_code,
            record.oom_killed == Some(true),
            &facts.cgroup_memory,
            &facts.finished_at,
        ),
    );
    let tail = crate::exit_evidence::record_tail(&record, tail);
    let reason = resolve_record_exit_reason(&record, tail.as_deref())
        .or_else(|| lost.then(|| WATCHER_LOST_CONTAINER.to_string()));
    if let Some(reason) = reason {
        record.exit_reason = Some(reason);
    } else if record.exit_reason.as_deref() == Some(CGROUP_OOM_EXIT_REASON)
        || is_quoted_exit_evidence(record.exit_reason.as_deref(), tail.as_deref())
    {
        record.exit_reason = None;
    }
    attach_record_memory_exhaustion(&mut record, tail.as_deref());
    if let Some(error) = normalize_container_error(&facts.container_error) {
        record
            .options
            .insert("containerError".to_string(), Value::String(error));
    }
    if container_removed {
        // The cleanup policy removed the container: say so, and keep its id as
        // history (issue #225).
        mark_container_removed(&mut record, None);
    }

    read_attempt_activity(&mut record);
    match store.save(&record) {
        Ok(()) => {
            append_lifecycle(
                &record,
                "terminal",
                serde_json::json!({ "status": record.status, "exitCode": record.exit_code,
                "endTime": record.end_time, "exitReason": record.exit_reason, "oomKilled": record.oom_killed, "cgroupMemory": record.cgroup_memory }),
            );
            FinalizeOutcome {
                updated: true,
                reason: "finalized".to_string(),
            }
        }
        Err(error) => FinalizeOutcome {
            updated: false,
            reason: format!("save-failed: {}", error),
        },
    }
}

fn completion_evidence(
    tail: Option<&str>,
    code: Option<i32>,
    oom_killed: bool,
    sample: &str,
    finished: &str,
) -> Value {
    let (main, daemon) = crate::exit_evidence::from_log(tail);
    let sampled = oom_killed
        && code.is_none_or(|code| code == 137 || code < 0)
        && crate::exit_evidence::recent_oom_delta(sample, finished);
    crate::exit_evidence::evidence_json(tail, !daemon && (main || sampled))
}

pub fn print_kept_reason(args: &[String]) {
    let [id, attempt, log, exit, oom, finished, sample] = args else {
        return;
    };
    let record =
        if !id.is_empty() && std::env::var("START_DISABLE_TRACKING").as_deref() != Ok("true") {
            let store = ExecutionStore::with_options(ExecutionStoreOptions {
                app_folder: std::env::var("START_APP_FOLDER").ok().map(PathBuf::from),
                ..ExecutionStoreOptions::default()
            });
            store.get(id).filter(|record| {
                attempt.is_empty()
                    || record
                        .attempt
                        .as_ref()
                        .is_some_and(|current| attempt.parse() == Ok(current.number))
            })
        } else {
            None
        };
    let mut tail = match record.as_ref() {
        Some(record) => read_attempt_log_tail(record, FATAL_MARKER_TAIL_BYTES),
        None => crate::isolation::isolation_log::read_log_tail(log, FATAL_MARKER_TAIL_BYTES),
    };
    let code = describe_exit_code_str(exit).code;
    let evidence = completion_evidence(tail.as_deref(), code, oom == "true", sample, finished);
    let main = evidence["mainOom"] == true && code.is_none_or(|code| code == 137 || code < 0);
    if main {
        tail.get_or_insert_with(String::new)
            .push_str(&format!("\n{}", crate::exit_evidence::MAIN_OOM));
    }
    let requested = record
        .as_ref()
        .and_then(|record| record.options.get("stopRequestedAt"))
        .and_then(Value::as_str);
    let reason = crate::exit_reason::resolve_exit_reason_with_stop(
        code,
        tail.as_deref(),
        requested,
        Some(finished),
    );
    print!("exitCode={}", exit);
    if let Some(reason) = reason {
        print!(" ({})", reason);
    }
    print!(" oomKilled={}", oom);
    if oom == "true" && !main {
        print!(" ({})", crate::docker_cleanup::STICKY_OOM_NOTE);
    } else if oom != "true"
        && code.is_some_and(|code| crate::docker_cleanup::SELF_ABORT_EXIT_CODES.contains(&code))
    {
        print!(" ({})", crate::docker_cleanup::OOM_FLAG_BLIND_NOTE);
    }
    if let Some(first) = sample
        .split_whitespace()
        .nth(6)
        .and_then(|field| field.parse::<i64>().ok())
        .filter(|seconds| *seconds > 0)
        .and_then(|seconds| chrono::DateTime::from_timestamp(seconds, 0))
    {
        print!(
            "; cgroup OOM kill first observed at {}",
            first.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        );
    }
    println!();
}

/// Reconcile an in-memory record with one the detached watcher already
/// finalized.
///
/// A container that exits almost immediately can be finalized by the watcher
/// before the foreground `start` invocation writes its own last update. Saving
/// the stale in-memory copy would resurrect `status: executing` and throw the
/// terminal facts away, so the stored record wins and only the fields the
/// foreground process learned (its `options`, e.g. `containerId`) are merged in.
pub fn reconcile_finalized_record(
    store: &ExecutionStore,
    record: &ExecutionRecord,
) -> ExecutionRecord {
    let stored = match store.get(&record.uuid) {
        Some(stored) => stored,
        None => return record.clone(),
    };
    if !stored.status.is_terminal()
        || stored.end_time.is_none()
        || stored.attempt.as_ref().map(|attempt| attempt.number)
            != record.attempt.as_ref().map(|attempt| attempt.number)
    {
        return record.clone();
    }
    let mut merged = stored;
    for (key, value) in &record.options {
        merged.options.insert(key.clone(), value.clone());
    }
    if let (Some(stored), Some(launch)) = (merged.attempt.as_mut(), record.attempt.as_ref()) {
        stored.launch_accepted_at = launch.launch_accepted_at.clone();
    }
    merged
}

/// Shell fragment that hands the inspected docker facts to this finalizer.
///
/// Runs the same binary that started the session and is suffixed with
/// `|| true`, so a finalization failure can never abort the watcher's remaining
/// cleanup work.
pub fn build_detached_finalize_snippet(execution_id: &str) -> String {
    build_detached_finalize_snippet_with_attempt(execution_id, None)
}

pub fn build_detached_finalize_snippet_with_attempt(
    execution_id: &str,
    attempt_number: Option<u64>,
) -> String {
    let executable = std::env::current_exe()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_else(|_| "start".to_string());
    format!(
        "{}=\"${}\" START_INTERNAL_TIMED_OUT=\"$start_timed_out\" {} {} {} \"${}\" \"${}\" \"${}\" \"${}\" \"${}\" \"${}\" \"${}\"{} >/dev/null 2>&1 || true",
        CONTAINER_REMOVED_ENV,
        shell_vars::REMOVED,
        shell_quote(&executable),
        INTERNAL_FINALIZE_FLAG,
        shell_quote(execution_id),
        shell_vars::EXIT,
        shell_vars::OOM,
        shell_vars::STARTED,
        shell_vars::FINISHED,
        shell_vars::ERROR,
        shell_vars::RUNNING,
        cgroup_shell_vars::SAMPLE,
        attempt_number.map(|number| format!(" {}", shell_quote(&number.to_string()))).unwrap_or_default(),
    )
}

/// Entry point for `--internal-finalize-detached-docker <uuid> <exit> <oom>
/// <started> <finished> <error> <running> <cgroup> [attempt]`, with
/// `START_INTERNAL_CONTAINER_REMOVED=true` when the watcher removed the
/// container (issue #225). Always succeeds: see the module docs.
pub fn run_internal_finalize(args: &[String]) {
    let execution_id = match args.first() {
        Some(value) if !value.is_empty() => value.clone(),
        _ => return,
    };
    if std::env::var("START_DISABLE_TRACKING").as_deref() == Ok("true") {
        return;
    }
    let field = |index: usize| args.get(index).cloned().unwrap_or_default();
    let store = ExecutionStore::with_options(ExecutionStoreOptions {
        app_folder: std::env::var("START_APP_FOLDER").ok().map(PathBuf::from),
        ..ExecutionStoreOptions::default()
    });
    finalize_with_deadline(
        &store,
        &execution_id,
        &DetachedFinalizeFacts {
            exit_code: field(1),
            oom_killed: field(2),
            started_at: field(3),
            finished_at: field(4),
            container_error: field(5),
            running: field(6),
            cgroup_memory: field(7),
        },
        field(8).parse().ok(),
        std::env::var(CONTAINER_REMOVED_ENV)
            .is_ok_and(|value| normalize_bool(&value) == Some(true)),
        std::env::var("START_INTERNAL_TIMED_OUT").as_deref() == Ok("true"),
    );
}
