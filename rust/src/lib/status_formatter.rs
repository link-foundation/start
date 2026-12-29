//! Status formatter module for execution records
//!
//! Provides formatting functions for execution status output in various formats:
//! - Links Notation (links-notation): Structured link doublet format with nested options
//! - JSON: Standard JSON output
//! - Text: Human-readable text format

use crate::docker_inspect_batch::with_docker_inspect_batch;
use crate::execution_attempt::{read_attempt_activity, read_attempt_log_tail};
use crate::execution_store::{ExecutionRecord, ExecutionStatus, ExecutionStore};
use crate::exit_reason::{
    attach_record_memory_exhaustion, describe_exit_code, is_quoted_exit_evidence,
    resolve_record_exit_reason, CGROUP_OOM_EXIT_REASON,
};
use crate::isolation::isolation_log::FATAL_MARKER_TAIL_BYTES;
use crate::output_blocks::{escape_for_links_notation, format_value_for_links_notation};
use crate::status_footer::read_footer_from_log;
use crate::status_probe::{pending_docker, resolve_detached_status};
use chrono::Utc;
use serde_json::Value;

fn collect_process_ids(record: &ExecutionRecord) -> Option<Value> {
    if pending_docker(record) {
        None
    } else {
        crate::execution_control::collect_process_ids(record)
    }
}

// Inspect against the published CID even if the launcher died before saving it.
// Retain the original reservation for the writer's comparison.
fn enrich_stored(store: &ExecutionStore, record: &ExecutionRecord) -> ExecutionRecord {
    if pending_docker(record)
        && !record.options.contains_key("containerId")
        && !crate::launch_owner::has_active_launch(record)
    {
        if let Some(id) = crate::docker_setup::reserved_id(store, record) {
            let mut pinned = record.clone();
            pinned
                .options
                .insert("containerId".into(), Value::String(id));
            return enrich_detached_status(&pinned);
        }
    }
    enrich_detached_status(record)
}

/// Read the terminal exit code from the anchored footer at the end of a log.
///
/// Thin wrapper kept for compatibility: the footer itself is parsed by
/// `status_footer`, which also returns the `Finished:` timestamp callers need
/// for `end_time` (issue #170.2).
pub fn read_exit_code_from_log(log_path: &str) -> Option<i32> {
    read_footer_from_log(log_path).exit_code
}

/// Enrich execution record with live session status and an exit reason hint.
///
/// The hint explains an otherwise opaque exit code (`139` with `oomKilled
/// false` is the motivating case from issue #162) and is derived from the same
/// log tail the footer scan already reads. It is purely additive: `status`,
/// `exitCode` and `oomKilled` are never changed by it. The same tail also
/// yields the `memoryExhausted` observation for consumers that key off
/// `oomKilled` (issue #165).
pub fn enrich_detached_status(record: &ExecutionRecord) -> ExecutionRecord {
    // `dockerState`/`paused`/`pausedAt` follow Docker, not the record (#263).
    let mut enriched = resolve_detached_status(record);
    if !pending_docker(&enriched) {
        enriched = crate::execution_pause::attach_pause_state(
            crate::container_removal::attach_container_removal(enriched),
        );
    }
    if let Some(state) = crate::cpu_penalty_monitor::read_state(record) {
        enriched.cpu_penalty = Some(state);
    }
    read_attempt_activity(&mut enriched);
    enriched.attempt_history = enrich_attempt_history(record);
    let tail = read_attempt_log_tail(&enriched, FATAL_MARKER_TAIL_BYTES);
    attach_exit_diagnostics(enriched, tail)
}

/// Recover a missed exit-time delta on the displayed attempt only. Read the
/// actual log before record_tail appends the stored evidence marker.
fn reconcile_exit_evidence(record: &mut ExecutionRecord, tail: Option<&str>) {
    let Some(sample) = record.cgroup_memory else {
        return;
    };
    let stored = record.options.get("exitEvidence");
    if record.exit_code != Some(137)
        || record.oom_killed != Some(true)
        || sample.oom_kills.unwrap_or_default() == 0
        || stored.is_some_and(|e| e["daemonRestart"] == true || e["mainOom"] == true)
    {
        return;
    }
    let restart = crate::exit_evidence::from_log(tail).1;
    let stopped = record
        .options
        .get("stopRequestedAt")
        .and_then(Value::as_str)
        .is_some_and(|at| !at.is_empty());
    let below_limit = matches!((sample.limit_bytes, sample.peak_bytes),
        (Some(limit), Some(peak)) if peak > 0 && peak < limit);
    if !restart && (stopped || below_limit) {
        return;
    }
    let mut evidence = stored
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    evidence.insert("mainOom".into(), Value::Bool(!restart));
    evidence.insert("daemonRestart".into(), Value::Bool(restart));
    if let Some(source) = crate::exit_evidence::daemon_restart_source(tail) {
        evidence.insert("daemonRestartSource".into(), source.into());
    }
    record
        .options
        .insert("exitEvidence".into(), Value::Object(evidence));
}

fn attach_exit_diagnostics(mut enriched: ExecutionRecord, tail: Option<String>) -> ExecutionRecord {
    if !enriched.status.is_terminal() {
        return enriched;
    }
    reconcile_exit_evidence(&mut enriched, tail.as_deref());
    let tail = crate::exit_evidence::record_tail(&enriched, tail);
    let tail = tail.as_deref();
    // A record finalized before #180 may carry the cgroup OOM reason for an
    // ordinary exit (the sticky flag was blamed for exit 0/1): re-derive it.
    if let Some(reason) = resolve_record_exit_reason(&enriched, tail) {
        enriched.exit_reason = Some(reason);
    } else if enriched.exit_reason.as_deref() == Some(CGROUP_OOM_EXIT_REASON)
        || is_quoted_exit_evidence(enriched.exit_reason.as_deref(), tail)
    {
        enriched.exit_reason = None;
    }
    attach_record_memory_exhaustion(&mut enriched, tail);
    enriched
}

fn enrich_attempt_history(record: &ExecutionRecord) -> Vec<Value> {
    let mut base = record.clone();
    base.attempt_history.clear();
    record
        .attempt_history
        .iter()
        .enumerate()
        .map(|(index, attempt)| {
            let mut historical = base.clone();
            historical.status = match attempt.get("status").and_then(Value::as_str) {
                Some("executed") => ExecutionStatus::Executed,
                Some("timed_out") => ExecutionStatus::TimedOut,
                _ => ExecutionStatus::Executing,
            };
            historical.exit_code = attempt
                .get("exitCode")
                .and_then(Value::as_i64)
                .and_then(|n| i32::try_from(n).ok());
            historical.oom_killed = attempt.get("oomKilled").and_then(Value::as_bool);
            historical.cgroup_memory = attempt
                .get("cgroupMemory")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            historical.exit_reason = attempt
                .get("exitReason")
                .and_then(Value::as_str)
                .map(str::to_string);
            historical.memory_exhausted = attempt.get("memoryExhausted").and_then(Value::as_bool);
            historical.memory_exhausted_reason = attempt
                .get("memoryExhaustedReason")
                .and_then(Value::as_str)
                .map(str::to_string);
            historical.options.remove("exitEvidence");
            historical.options.remove("stopRequestedAt");
            historical.end_time = attempt
                .get("endTime")
                .and_then(Value::as_str)
                .map(str::to_string);
            historical.end_time_source = attempt
                .get("endTimeSource")
                .and_then(Value::as_str)
                .map(str::to_string);
            if let Some(requested) = attempt.get("stopRequestedAt") {
                historical
                    .options
                    .insert("stopRequestedAt".into(), requested.clone());
            }
            if let Some(evidence) = attempt.get("exitEvidence") {
                historical
                    .options
                    .insert("exitEvidence".into(), evidence.clone());
            }
            let end = if let Some(next) = record.attempt_history.get(index + 1) {
                next.get("logOffset").and_then(Value::as_u64)
            } else {
                record.attempt.as_ref().and_then(|a| a.log_offset)
            };
            let tail = attempt
                .get("logOffset")
                .and_then(Value::as_u64)
                .zip(end)
                .filter(|(start, end)| end >= start)
                .and_then(|(start, end)| {
                    crate::isolation::isolation_log::read_log_tail_range(
                        &record.log_path,
                        FATAL_MARKER_TAIL_BYTES,
                        start,
                        end,
                    )
                });
            let enriched = attach_exit_diagnostics(historical, tail).to_json();
            let mut output = attempt.clone();
            if let Some(evidence) = enriched["options"].get("exitEvidence") {
                output["exitEvidence"] = evidence.clone();
            }
            for key in ["exitReason", "memoryExhausted", "memoryExhaustedReason"] {
                if let Some(object) = output.as_object_mut() {
                    object.remove(key);
                }
                if let Some(value) = enriched.get(key) {
                    output[key] = value.clone();
                }
            }
            output
        })
        .collect()
}

/// Compute a `currentTime` value for a record if its status is `executing`.
/// Returns `None` for completed records. Wrapping this in a helper makes it
/// easy to attach the same timestamp to all output formats and to test the
/// behavior deterministically.
pub fn attach_current_time(record: &ExecutionRecord) -> Option<String> {
    if record.status == ExecutionStatus::Executing {
        Some(Utc::now().to_rfc3339())
    } else {
        None
    }
}

/// Format execution record as Links Notation (indented style)
/// Uses nested Links notation for object values (like options) instead of JSON
///
/// Output format:
/// ```text
/// <uuid>
///   <key> <value>
///   options
///     <nested_key> <nested_value>
///   ...
/// ```
pub fn format_record_as_links_notation(record: &ExecutionRecord) -> String {
    format_record_as_links_notation_with_current_time(record, None)
}

/// Same as [`format_record_as_links_notation`] but injects a `currentTime`
/// field (right after `startTime`) when a value is supplied.
pub fn format_record_as_links_notation_with_current_time(
    record: &ExecutionRecord,
    current_time: Option<&str>,
) -> String {
    format_record_as_links_notation_with_enrichments(record, current_time, None, &[])
}

fn append_links_array(lines: &mut Vec<String>, values: &[Value], indent: usize) {
    let prefix = " ".repeat(indent);
    if values.is_empty() {
        lines.push(format!("{}()", prefix));
        return;
    }

    lines.push(format!("{}(", prefix));
    for value in values {
        match value {
            Value::Array(nested) => append_links_array(lines, nested, indent + 2),
            Value::Object(map) => {
                for (child_key, child_value) in map {
                    if !child_value.is_null() {
                        append_links_value(lines, child_key, child_value, indent + 2);
                    }
                }
            }
            _ => lines.push(format!(
                "{}{}",
                " ".repeat(indent + 2),
                format_value_for_links_notation(value)
            )),
        }
    }
    lines.push(format!("{})", prefix));
}

fn append_links_value(lines: &mut Vec<String>, key: &str, value: &Value, indent: usize) {
    let prefix = " ".repeat(indent);
    match value {
        Value::Object(map) => {
            if map.is_empty() {
                return;
            }
            lines.push(format!("{}{}", prefix, key));
            for (child_key, child_value) in map {
                if !child_value.is_null() {
                    append_links_value(lines, child_key, child_value, indent + 4);
                }
            }
        }
        Value::Array(values) => {
            lines.push(format!("{}{}", prefix, key));
            append_links_array(lines, values, indent + 2);
        }
        _ => lines.push(format!(
            "{}{} {}",
            prefix,
            key,
            format_value_for_links_notation(value)
        )),
    }
}

fn format_record_as_links_notation_with_enrichments(
    record: &ExecutionRecord,
    current_time: Option<&str>,
    process_ids: Option<&Value>,
    identity: &[(String, Value)],
) -> String {
    let json = record.to_json();
    let mut lines = vec![record.uuid.clone()];

    if let Value::Object(map) = json {
        for (key, value) in map {
            if !value.is_null() {
                if key == "options" {
                    // Nested option values (launchOwner, exitEvidence,
                    // resolvedLimits…) are rendered as nested Links notation
                    // instead of quoted JSON (issue #226).
                    if let Value::Object(opts) = &value {
                        if !opts.is_empty() {
                            lines.push("  options".to_string());
                            for (opt_key, opt_value) in opts {
                                if !opt_value.is_null() {
                                    append_links_value(&mut lines, opt_key, opt_value, 4);
                                }
                            }
                        }
                    }
                } else if value.is_object() || value.is_array() {
                    // Nested records such as `cgroupMemory` (issue #182), in
                    // the same layout as the JavaScript formatter.
                    append_links_value(&mut lines, &key, &value, 2);
                } else {
                    let formatted_value = match &value {
                        Value::String(s) => escape_for_links_notation(s),
                        Value::Bool(b) => b.to_string(),
                        Value::Number(n) => n.to_string(),
                        Value::Null => "null".to_string(),
                        Value::Object(_) | Value::Array(_) => {
                            // For other complex types, use nested format
                            format_value_for_links_notation(&value)
                        }
                    };
                    lines.push(format!("  {} {}", key, formatted_value));
                }
            }

            // Names and the continuation chain follow the UUID (issue #231).
            if key == "uuid" {
                for (field, value) in identity {
                    append_links_value(&mut lines, field, value, 2);
                }
            }

            // Insert processIds right after pid so status output groups process
            // identity with the wrapper PID already present in older output.
            if key == "pid" {
                if let Some(process_ids) = process_ids {
                    append_links_value(&mut lines, "processIds", process_ids, 2);
                }
            }

            // Insert currentTime right after startTime for readability
            if key == "startTime" {
                if let Some(ct) = current_time {
                    lines.push(format!("  currentTime {}", escape_for_links_notation(ct)));
                }
            }
        }
    }

    lines.join("\n")
}

/// Format execution record as human-readable text
pub fn format_record_as_text(record: &ExecutionRecord) -> String {
    format_record_as_text_with_current_time(record, None)
}

/// Same as [`format_record_as_text`] but adds a `Current Time:` line right
/// after `Start Time:` when a value is supplied.
pub fn format_record_as_text_with_current_time(
    record: &ExecutionRecord,
    current_time: Option<&str>,
) -> String {
    format_record_as_text_with_enrichments(record, current_time, None, &[])
}

fn append_text_process_ids(lines: &mut Vec<String>, process_ids: &Value) {
    let Value::Object(map) = process_ids else {
        return;
    };
    if map.is_empty() {
        return;
    }

    lines.push("Process IDs:".to_string());
    for (key, value) in map {
        let value_str = match value {
            Value::String(s) => s.clone(),
            Value::Bool(b) => b.to_string(),
            Value::Number(n) => n.to_string(),
            Value::Null => "null".to_string(),
            other => serde_json::to_string(other).unwrap_or_default(),
        };
        lines.push(format!("  {}: {}", key, value_str));
    }
}

fn format_record_as_text_with_enrichments(
    record: &ExecutionRecord,
    current_time: Option<&str>,
    process_ids: Option<&Value>,
    identity: &[(String, Value)],
) -> String {
    let exit_code_str = record
        .exit_code
        // Decoded through the same helper the completion watcher generates its
        // `case` table from, so `137` reads as `137 (SIGKILL - 128+9)` here and
        // in the log post-mortem alike (issue #171.4).
        .map(|c| describe_exit_code(Some(c)).text)
        .unwrap_or_else(|| "N/A".to_string());
    let pid_str = record
        .pid
        .map(|p| p.to_string())
        .unwrap_or_else(|| "N/A".to_string());
    let end_time_str = record.end_time.as_deref().unwrap_or("N/A");

    let mut lines = vec![
        "Execution Status".to_string(),
        "=".repeat(50),
        format!("UUID:              {}", record.uuid),
        format!("Status:            {}", record.status),
        format!("Command:           {}", record.command),
    ];
    lines.extend(crate::execution_chain::identity_text_lines(
        record, identity,
    ));
    lines.push(format!("Exit Code:         {}", exit_code_str));
    if let Some(oom_killed) = record.oom_killed {
        lines.push(format!("OOM Killed:        {}", oom_killed));
    }
    if let Some(ref exit_reason) = record.exit_reason {
        lines.push(format!("Exit Reason:       {}", exit_reason));
    }
    if let Some(memory_exhausted) = record.memory_exhausted {
        lines.push(format!("Memory Exhausted:  {}", memory_exhausted));
    }
    if let Some(ref reason) = record.memory_exhausted_reason {
        lines.push(format!("Memory Evidence:   {}", reason));
    }
    // cgroup v2 counters the detached watcher sampled (issue #182).
    if let Some(ref memory) = record.cgroup_memory {
        lines.push(format!(
            "Cgroup Memory:     {}",
            crate::cgroup_memory::format_cgroup_memory(memory)
        ));
    }
    if let Some(ref state) = record.cpu_penalty {
        lines.push(format!("CPU Penalty:       {}", state));
    }
    lines.push(format!("PID:               {}", pid_str));
    if let Some(process_ids) = process_ids {
        append_text_process_ids(&mut lines, process_ids);
    }
    lines.extend([
        format!("Working Directory: {}", record.working_directory),
        format!("Shell:             {}", record.shell),
        format!("Platform:          {}", record.platform),
        format!("Start Time:        {}", record.start_time),
    ]);
    if let Some(ct) = current_time {
        lines.push(format!("Current Time:      {}", ct));
    }
    lines.push(format!("End Time:          {}", end_time_str));
    if let Some(ref source) = record.end_time_source {
        // Where `End Time` came from: a real finish time, or merely when
        // `start` noticed the execution was over (issue #170.2).
        lines.push(format!("End Time Source:   {}", source));
    }
    if let Some(ref started) = record.container_started_at {
        lines.push(format!("Container Started: {}", started));
    }
    if let Some(ref detected) = record.stale_detected_at {
        lines.push(format!("Stale Detected At: {}", detected));
    }
    lines.extend(crate::execution_pause::pause_text_lines(record));
    if let Some(ref state) = record.container_state {
        // The container no longer exists; `containerId` is history (issue #225).
        lines.push(format!("Container State:   {}", state));
        lines.push(format!(
            "Container Removed: {}",
            record
                .container_removed_observed_at
                .as_deref()
                .unwrap_or("N/A")
        ));
    }
    lines.push(format!("Log Path:          {}", record.log_path));
    if let Some(attempt) = &record.attempt {
        lines.extend([
            format!("Attempt:           {}", attempt.number),
            format!("Attempt Started:   {}", attempt.started_at),
            format!(
                "Attempt Log Offset: {}",
                attempt
                    .log_offset
                    .map(|offset| offset.to_string())
                    .unwrap_or_else(|| "N/A".into())
            ),
            format!(
                "Launch Accepted:   {}",
                attempt.launch_accepted_at.as_deref().unwrap_or("N/A")
            ),
            format!(
                "Watcher Attached:  {}",
                attempt.watcher_attached_at.as_deref().unwrap_or("N/A")
            ),
            format!(
                "Last Output:       {}",
                attempt.last_output_at.as_deref().unwrap_or("N/A")
            ),
        ]);
    }

    // Format options as nested list instead of JSON
    if !record.options.is_empty() {
        lines.push("Options:".to_string());
        // Sorted, like the links-notation and JSON output, so the text format
        // is deterministic too.
        let mut options: Vec<_> = record.options.iter().collect();
        options.sort_by(|a, b| a.0.cmp(b.0));
        for (key, value) in options {
            let value_str = match value {
                Value::String(s) => s.clone(),
                Value::Bool(b) => b.to_string(),
                Value::Number(n) => n.to_string(),
                Value::Null => "null".to_string(),
                other => serde_json::to_string(other).unwrap_or_default(),
            };
            lines.push(format!("  {}: {}", key, value_str));
        }
    }

    lines.join("\n")
}

fn record_json_with_enrichments(
    record: &ExecutionRecord,
    current_time: Option<&str>,
    process_ids: Option<&Value>,
    identity: &[(String, Value)],
) -> Value {
    let mut json = record.to_json();
    if let Value::Object(map) = &mut json {
        map.extend(identity.iter().cloned());
        if let Some(process_ids) = process_ids {
            map.insert("processIds".to_string(), process_ids.clone());
        }
        if let Some(ct) = current_time {
            map.insert("currentTime".to_string(), Value::String(ct.to_string()));
        }
    }
    json
}

/// Format execution record based on format type
pub fn format_record(record: &ExecutionRecord, format: &str) -> Result<String, String> {
    format_record_with_current_time(record, format, None)
}

/// Same as [`format_record`] but the output includes `currentTime` when a
/// value is supplied. Use this from [`query_status`] so all three formats
/// stay in sync.
pub fn format_record_with_current_time(
    record: &ExecutionRecord,
    format: &str,
    current_time: Option<&str>,
) -> Result<String, String> {
    format_record_with_enrichments(record, format, current_time, None, &[])
}

fn format_record_with_enrichments(
    record: &ExecutionRecord,
    format: &str,
    current_time: Option<&str>,
    process_ids: Option<&Value>,
    identity: &[(String, Value)],
) -> Result<String, String> {
    match format {
        "links-notation" => Ok(format_record_as_links_notation_with_enrichments(
            record,
            current_time,
            process_ids,
            identity,
        )),
        "json" => serde_json::to_string_pretty(&record_json_with_enrichments(
            record,
            current_time,
            process_ids,
            identity,
        ))
        .map_err(|e| format!("Failed to serialize to JSON: {}", e)),
        "text" => Ok(format_record_as_text_with_enrichments(
            record,
            current_time,
            process_ids,
            identity,
        )),
        _ => Err(format!("Unknown output format: {}", format)),
    }
}

fn sort_records_by_start_time_desc(records: &mut [ExecutionRecord]) {
    records.sort_by(|a, b| b.start_time.cmp(&a.start_time));
}

fn indent_block(block: &str, spaces: usize) -> String {
    let prefix = " ".repeat(spaces);
    block
        .lines()
        .map(|line| format!("{}{}", prefix, line))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Format execution records as a Links Notation list.
pub fn format_record_list_as_links_notation(records: &[ExecutionRecord]) -> String {
    let current_times: Vec<Option<String>> = records.iter().map(attach_current_time).collect();
    let process_ids = vec![None; records.len()];
    format_record_list_as_links_notation_with_current_times(records, &current_times, &process_ids)
}

fn format_record_list_as_links_notation_with_current_times(
    records: &[ExecutionRecord],
    current_times: &[Option<String>],
    process_ids: &[Option<Value>],
) -> String {
    let mut lines = vec![
        "executions".to_string(),
        format!("  count {}", records.len()),
    ];

    if records.is_empty() {
        lines.push("  records ()".to_string());
        return lines.join("\n");
    }

    lines.push("  records".to_string());
    for ((record, current_time), process_ids) in records
        .iter()
        .zip(current_times.iter())
        .zip(process_ids.iter())
    {
        let block = format_record_as_links_notation_with_enrichments(
            record,
            current_time.as_deref(),
            process_ids.as_ref(),
            &[],
        );
        lines.push(indent_block(&block, 4));
    }

    lines.join("\n")
}

/// Format execution records as human-readable text.
pub fn format_record_list_as_text(records: &[ExecutionRecord]) -> String {
    let current_times: Vec<Option<String>> = records.iter().map(attach_current_time).collect();
    let process_ids = vec![None; records.len()];
    format_record_list_as_text_with_current_times(records, &current_times, &process_ids)
}

fn format_record_list_as_text_with_current_times(
    records: &[ExecutionRecord],
    current_times: &[Option<String>],
    process_ids: &[Option<Value>],
) -> String {
    let mut lines = vec![
        "Executions".to_string(),
        "=".repeat(50),
        format!("Count: {}", records.len()),
    ];

    for ((record, current_time), process_ids) in records
        .iter()
        .zip(current_times.iter())
        .zip(process_ids.iter())
    {
        lines.push(String::new());
        lines.push(format_record_as_text_with_enrichments(
            record,
            current_time.as_deref(),
            process_ids.as_ref(),
            &[],
        ));
    }

    lines.join("\n")
}

fn record_list_json_with_current_times(
    records: &[ExecutionRecord],
    current_times: &[Option<String>],
    process_ids: &[Option<Value>],
) -> Value {
    let executions: Vec<Value> = records
        .iter()
        .zip(current_times.iter())
        .zip(process_ids.iter())
        .map(|((record, current_time), process_ids)| {
            record_json_with_enrichments(record, current_time.as_deref(), process_ids.as_ref(), &[])
        })
        .collect();

    serde_json::json!({
        "count": records.len(),
        "executions": executions,
    })
}

/// Format execution records based on format type.
pub fn format_record_list(records: &[ExecutionRecord], format: &str) -> Result<String, String> {
    let current_times: Vec<Option<String>> = records.iter().map(attach_current_time).collect();
    let process_ids = vec![None; records.len()];
    format_record_list_with_current_times(records, format, &current_times, &process_ids)
}

fn format_record_list_with_current_times(
    records: &[ExecutionRecord],
    format: &str,
    current_times: &[Option<String>],
    process_ids: &[Option<Value>],
) -> Result<String, String> {
    match format {
        "links-notation" => Ok(format_record_list_as_links_notation_with_current_times(
            records,
            current_times,
            process_ids,
        )),
        "json" => serde_json::to_string_pretty(&record_list_json_with_current_times(
            records,
            current_times,
            process_ids,
        ))
        .map_err(|e| format!("Failed to serialize to JSON: {}", e)),
        "text" => Ok(format_record_list_as_text_with_current_times(
            records,
            current_times,
            process_ids,
        )),
        _ => Err(format!("Unknown output format: {}", format)),
    }
}

/// Query result from status lookup
pub struct StatusQueryResult {
    pub success: bool,
    pub output: Option<String>,
    pub error: Option<String>,
}

/// Handle execution list query and return the result
pub fn list_executions(
    store: Option<&ExecutionStore>,
    output_format: Option<&str>,
) -> StatusQueryResult {
    list_executions_filtered(store, output_format, false)
}

/// Handle execution list query, optionally keeping only running executions.
///
/// `--list --running` reports the reconciled status, not the stored one: a
/// record whose session already died is dropped even if the store still says
/// "executing" (issue #162).
pub fn list_executions_filtered(
    store: Option<&ExecutionStore>,
    output_format: Option<&str>,
    running_only: bool,
) -> StatusQueryResult {
    let store = match store {
        Some(s) => s,
        None => {
            return StatusQueryResult {
                success: false,
                output: None,
                error: Some("Execution tracking is disabled.".to_string()),
            }
        }
    };

    let all = store.get_all();
    // One docker inspect for every listed container (issue #243).
    let (records, current_times, process_ids) = with_docker_inspect_batch(&all, || {
        let mut records: Vec<ExecutionRecord> =
            all.iter().map(|r| enrich_stored(store, r)).collect();
        store.queue_observations(&all, &records);
        if running_only {
            records.retain(|record| record.status == ExecutionStatus::Executing);
        }
        sort_records_by_start_time_desc(&mut records);
        let current_times: Vec<Option<String>> = records.iter().map(attach_current_time).collect();
        let process_ids: Vec<Option<Value>> = records.iter().map(collect_process_ids).collect();
        (records, current_times, process_ids)
    });
    let format = output_format.unwrap_or("links-notation");

    match format_record_list_with_current_times(&records, format, &current_times, &process_ids) {
        Ok(output) => StatusQueryResult {
            success: true,
            output: Some(output),
            error: None,
        },
        Err(e) => StatusQueryResult {
            success: false,
            output: None,
            error: Some(e),
        },
    }
}

/// Handle status query and return the result
pub fn query_status(
    store: Option<&ExecutionStore>,
    identifier: &str,
    output_format: Option<&str>,
) -> StatusQueryResult {
    let store = match store {
        Some(s) => s,
        None => {
            return StatusQueryResult {
                success: false,
                output: None,
                error: Some("Execution tracking is disabled.".to_string()),
            }
        }
    };

    let record = match store.get(identifier) {
        Some(r) => r,
        None => {
            return StatusQueryResult {
                success: false,
                output: None,
                error: Some(format!(
                    "No execution found with UUID or session name: {}",
                    identifier
                )),
            }
        }
    };

    // Enrich detached execution status with live session check; its docker
    // probes are answered by one inspect (issue #243).
    let (enriched, process_ids) = with_docker_inspect_batch(std::slice::from_ref(&record), || {
        let enriched = enrich_stored(store, &record);
        store.queue_observations(
            std::slice::from_ref(&record),
            std::slice::from_ref(&enriched),
        );
        let process_ids = collect_process_ids(&enriched);
        (enriched, process_ids)
    });
    // Attach currentTime so callers can see how long an executing command has been running
    let current_time = attach_current_time(&enriched);
    let identity = crate::execution_chain::status_identity(&enriched, Some(store));

    let format = output_format.unwrap_or("links-notation");
    match format_record_with_enrichments(
        &enriched,
        format,
        current_time.as_deref(),
        process_ids.as_ref(),
        &identity,
    ) {
        Ok(output) => StatusQueryResult {
            success: true,
            output: Some(output),
            error: None,
        },
        Err(e) => StatusQueryResult {
            success: false,
            output: None,
            error: Some(e),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::execution_store::ExecutionRecordOptions;
    use serde_json::json;

    fn executing_record() -> ExecutionRecord {
        ExecutionRecord::with_options(ExecutionRecordOptions {
            command: "sleep 60".to_string(),
            uuid: Some("issue-126-rust".to_string()),
            pid: Some(667105),
            status: Some(ExecutionStatus::Executing),
            log_path: Some("/tmp/issue-126.log".to_string()),
            start_time: Some("2026-04-23T10:00:00Z".to_string()),
            working_directory: Some("/home/user".to_string()),
            shell: Some("/bin/bash".to_string()),
            platform: Some("linux".to_string()),
            ..Default::default()
        })
    }

    #[test]
    fn links_notation_indents_nested_process_id_arrays() {
        let process_ids = json!({
            "wrapperPid": 667105,
            "screenPid": 667120,
            "commandPids": [667121, 667122],
        });
        let output = format_record_with_enrichments(
            &executing_record(),
            "links-notation",
            Some("2026-04-23T10:10:13.042Z"),
            Some(&process_ids),
            &[],
        )
        .expect("links-notation should format");

        assert!(
            output.contains(
                "      commandPids\n        (\n          667121\n          667122\n        )"
            ),
            "processIds should be a nested indented block, output: {}",
            output
        );
        assert!(
            !output.contains("\n(\n"),
            "opening parenthesis must not start at column 1: {}",
            output
        );
    }
}
