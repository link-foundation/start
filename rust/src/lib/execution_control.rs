//! Detached execution control helpers.
//!
//! Maps tracked detached execution records back to native isolation backend
//! controls so callers can stop or terminate a running session by UUID or
//! session name.

use crate::docker_cleanup::docker_command;
use crate::execution_store::{ExecutionRecord, ExecutionStore};
use crate::output_blocks::{escape_for_links_notation, format_value_for_links_notation};
use serde_json::{json, Map, Value};
use std::collections::{HashSet, VecDeque};
use std::process::Command;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ControlAction {
    Stop,
    Terminate,
}

impl ControlAction {
    pub fn as_str(self) -> &'static str {
        match self {
            ControlAction::Stop => "stop",
            ControlAction::Terminate => "terminate",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CommandRunOutput {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
    pub status: Option<i32>,
    pub error: Option<String>,
}

pub trait CommandRunner {
    fn run(&self, command: &str, args: &[String]) -> CommandRunOutput;

    /// Run with an upper bound; the process is killed once `timeout` passes.
    /// Runners that cannot time out simply run the command.
    fn run_with_timeout(
        &self,
        command: &str,
        args: &[String],
        timeout: std::time::Duration,
    ) -> CommandRunOutput {
        let _ = timeout;
        self.run(command, args)
    }
}

#[derive(Debug, Default)]
pub struct SystemCommandRunner;

impl CommandRunner for SystemCommandRunner {
    fn run(&self, command: &str, args: &[String]) -> CommandRunOutput {
        match Command::new(command).args(args).output() {
            Ok(output) => CommandRunOutput {
                success: output.status.success(),
                stdout: String::from_utf8_lossy(&output.stdout).to_string(),
                stderr: String::from_utf8_lossy(&output.stderr).to_string(),
                status: output.status.code(),
                error: None,
            },
            Err(err) => CommandRunOutput {
                success: false,
                stdout: String::new(),
                stderr: String::new(),
                status: None,
                error: Some(err.to_string()),
            },
        }
    }

    fn run_with_timeout(
        &self,
        command: &str,
        args: &[String],
        timeout: std::time::Duration,
    ) -> CommandRunOutput {
        use std::io::Read;
        use std::process::Stdio;
        let spawned = Command::new(command)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let mut child = match spawned {
            Ok(child) => child,
            Err(err) => {
                return CommandRunOutput {
                    error: Some(err.to_string()),
                    ..Default::default()
                }
            }
        };
        let drain = |pipe: Option<Box<dyn Read + Send>>| {
            std::thread::spawn(move || {
                let mut text = String::new();
                if let Some(mut pipe) = pipe {
                    let mut bytes = Vec::new();
                    let _ = pipe.read_to_end(&mut bytes);
                    text = String::from_utf8_lossy(&bytes).to_string();
                }
                text
            })
        };
        let stdout = drain(
            child
                .stdout
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
        );
        let stderr = drain(
            child
                .stderr
                .take()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
        );
        let started = std::time::Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) if started.elapsed() >= timeout => {
                    let _ = child.kill();
                    let _ = child.wait();
                    // Descendants may still hold the pipes. Do not let joining
                    // their readers extend the deadline after reaping the client.
                    return CommandRunOutput {
                        error: Some(format!("timed out after {}s", timeout.as_secs_f64())),
                        ..Default::default()
                    };
                }
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(50)),
                Err(err) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(err.to_string());
                }
            }
        };
        let stdout = stdout.join().unwrap_or_default();
        let stderr = stderr.join().unwrap_or_default();
        match status {
            Ok(status) => CommandRunOutput {
                success: status.success(),
                stdout,
                stderr,
                status: status.code(),
                error: None,
            },
            Err(error) => CommandRunOutput {
                stdout,
                stderr,
                error: Some(error),
                ..Default::default()
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlCommand {
    pub command: String,
    pub args: Vec<String>,
    pub method: String,
    pub message: String,
    /// Seconds `docker stop` waits before SIGKILL, for docker stops (#265)
    pub stop_timeout: Option<u64>,
}

/// Caller choices for a control action (issue #265).
#[derive(Default)]
pub struct ControlOptions<'a> {
    /// `--stop-timeout`: the docker stop grace period for this stop
    pub stop_timeout: Option<u64>,
    /// Environment lookup; `None` reads the process environment
    pub env: Option<&'a crate::docker_stop_timeout::EnvLookup>,
}

/// `docker stop` for a detached container, with the grace period before
/// SIGKILL spelled out in the message (issue #265).
fn docker_stop_command(
    record: &ExecutionRecord,
    session_name: &str,
    control_options: &ControlOptions,
) -> Result<ControlCommand, String> {
    let process_env = |name: &str| std::env::var(name).ok();
    let env: &dyn Fn(&str) -> Option<String> = control_options.env.unwrap_or(&process_env);
    let timeout = crate::docker_stop_timeout::resolve_stop_timeout(
        record,
        control_options.stop_timeout,
        env,
    )?;
    let mut args = vec!["stop".to_string()];
    if timeout.explicit {
        args.extend(["-t".to_string(), timeout.seconds.to_string()]);
    }
    args.push(session_name.to_string());
    Ok(ControlCommand {
        command: "docker".to_string(),
        args,
        method: "DOCKER_STOP".to_string(),
        message: format!(
            "Requested graceful stop for detached docker container: {} (SIGTERM, SIGKILL after {}s)",
            session_name, timeout.seconds
        ),
        stop_timeout: Some(timeout.seconds),
    })
}

pub struct ExecutionControlResult {
    pub success: bool,
    pub output: Option<String>,
    pub error: Option<String>,
}

fn parse_pid(value: &str) -> Option<u32> {
    value.trim().parse::<u32>().ok().filter(|pid| *pid > 0)
}

fn parse_pids(output: &str) -> Vec<u32> {
    output.split_whitespace().filter_map(parse_pid).collect()
}

pub fn parse_screen_pid(screen_list_output: &str, session_name: &str) -> Option<u32> {
    for line in screen_list_output.lines() {
        let first_column = line.split_whitespace().next().unwrap_or("");
        let Some((pid, name)) = first_column.split_once('.') else {
            continue;
        };
        if name == session_name {
            return parse_pid(pid);
        }
    }
    None
}

pub fn collect_descendant_pids_with_runner<R: CommandRunner>(
    root_pid: u32,
    runner: &R,
) -> Vec<u32> {
    let mut descendants = Vec::new();
    let mut seen = HashSet::from([root_pid]);
    let mut queue = VecDeque::from([root_pid]);

    while let Some(parent_pid) = queue.pop_front() {
        let args = vec!["-P".to_string(), parent_pid.to_string()];
        let result = runner.run("pgrep", &args);
        if !result.success && result.stdout.is_empty() {
            continue;
        }

        for child_pid in parse_pids(&result.stdout) {
            if seen.insert(child_pid) {
                descendants.push(child_pid);
                queue.push_back(child_pid);
            }
        }
    }

    descendants
}

pub fn collect_descendant_pids(root_pid: u32) -> Vec<u32> {
    collect_descendant_pids_with_runner(root_pid, &SystemCommandRunner)
}

fn insert_if_present(map: &mut Map<String, Value>, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        if !matches!(&value, Value::Array(items) if items.is_empty()) {
            map.insert(key.to_string(), value);
        }
    }
}

fn option_value_as_string(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

pub fn collect_process_ids(record: &ExecutionRecord) -> Option<Value> {
    collect_process_ids_with_runner(record, &SystemCommandRunner)
}

pub fn collect_process_ids_with_runner<R: CommandRunner>(
    record: &ExecutionRecord,
    runner: &R,
) -> Option<Value> {
    let mut process_ids = Map::new();
    insert_if_present(
        &mut process_ids,
        "wrapperPid",
        record.pid.map(|pid| json!(pid)),
    );

    let session_name = record
        .options
        .get("sessionName")
        .and_then(|value| value.as_str());
    let isolated = record
        .options
        .get("isolated")
        .and_then(|value| value.as_str());

    let (Some(session_name), Some(isolated)) = (session_name, isolated) else {
        return (!process_ids.is_empty()).then_some(Value::Object(process_ids));
    };

    match isolated {
        "screen" => {
            let result = runner.run("screen", &["-ls".to_string()]);
            let output = format!("{}{}", result.stdout, result.stderr);
            if let Some(screen_pid) = parse_screen_pid(&output, session_name) {
                insert_if_present(&mut process_ids, "screenPid", Some(json!(screen_pid)));
                insert_if_present(
                    &mut process_ids,
                    "commandPids",
                    Some(json!(collect_descendant_pids_with_runner(
                        screen_pid, runner
                    ))),
                );
            }
        }
        "tmux" => {
            let tmux_pid_args = vec![
                "display-message".to_string(),
                "-p".to_string(),
                "-t".to_string(),
                session_name.to_string(),
                "#{pid}".to_string(),
            ];
            let tmux_pid_result = runner.run("tmux", &tmux_pid_args);
            insert_if_present(
                &mut process_ids,
                "tmuxPid",
                parse_pid(&tmux_pid_result.stdout).map(|pid| json!(pid)),
            );

            let pane_args = vec![
                "list-panes".to_string(),
                "-t".to_string(),
                session_name.to_string(),
                "-F".to_string(),
                "#{pane_pid}".to_string(),
            ];
            let pane_result = runner.run("tmux", &pane_args);
            let pane_pids = parse_pids(&pane_result.stdout);
            insert_if_present(&mut process_ids, "panePids", Some(json!(pane_pids)));

            let mut command_pids = Vec::new();
            let mut seen = HashSet::new();
            for pane_pid in parse_pids(&pane_result.stdout) {
                for command_pid in collect_descendant_pids_with_runner(pane_pid, runner) {
                    if seen.insert(command_pid) {
                        command_pids.push(command_pid);
                    }
                }
            }
            insert_if_present(&mut process_ids, "commandPids", Some(json!(command_pids)));
        }
        "docker" => {
            insert_if_present(
                &mut process_ids,
                "containerId",
                option_value_as_string(record.options.get("containerId")).map(Value::String),
            );
            if record.container_state.as_deref()
                == Some(crate::container_removal::CONTAINER_STATE_REMOVED)
            {
                // The container is gone, so there is nothing to ask Docker (#243).
                return (!process_ids.is_empty()).then_some(Value::Object(process_ids));
            }
            let format = "{{.Id}} {{.State.Pid}}";
            let result = crate::docker_inspect_batch::prefetched_inspect(format, session_name)
                .unwrap_or_else(|| {
                    let inspect_args = vec![
                        "inspect".to_string(),
                        "-f".to_string(),
                        format.to_string(),
                        session_name.to_string(),
                    ];
                    let docker = docker_command().to_string_lossy().to_string();
                    runner.run(&docker, &inspect_args)
                });
            if result.success && !result.stdout.trim().is_empty() {
                let mut parts = result.stdout.split_whitespace();
                if let Some(container_id) = parts.next() {
                    insert_if_present(
                        &mut process_ids,
                        "containerId",
                        Some(Value::String(container_id.to_string())),
                    );
                }
                if let Some(pid_value) = parts.next().and_then(parse_pid) {
                    insert_if_present(&mut process_ids, "containerPid", Some(json!(pid_value)));
                }
            }
        }
        "ssh" => {
            insert_if_present(
                &mut process_ids,
                "remotePid",
                record.options.get("remotePid").cloned(),
            );
        }
        _ => {}
    }

    (!process_ids.is_empty()).then_some(Value::Object(process_ids))
}

pub fn get_control_command(
    record: &ExecutionRecord,
    action: ControlAction,
) -> Result<ControlCommand, String> {
    get_control_command_with_options(record, action, &ControlOptions::default())
}

/// [`get_control_command`] with `--stop-timeout` and an environment (#265).
pub fn get_control_command_with_options(
    record: &ExecutionRecord,
    action: ControlAction,
    control_options: &ControlOptions,
) -> Result<ControlCommand, String> {
    let session_name = record
        .options
        .get("sessionName")
        .and_then(|value| value.as_str())
        .ok_or_else(|| {
            "Execution record does not contain an isolation session name.".to_string()
        })?;

    let isolation_mode = record
        .options
        .get("isolationMode")
        .and_then(|value| value.as_str());
    if isolation_mode != Some("detached") {
        return Err("Only detached isolated executions can be stopped or terminated.".to_string());
    }

    let backend = record
        .options
        .get("isolated")
        .and_then(|value| value.as_str())
        .unwrap_or("unknown");

    if control_options.stop_timeout.is_some() && backend != "docker" {
        return Err(format!(
            "--stop-timeout is only supported for detached docker executions, not {}.",
            backend
        ));
    }

    let command = match (action, backend) {
        (ControlAction::Stop, "screen") => ControlCommand {
            command: "screen".to_string(),
            args: vec![
                "-S".to_string(),
                session_name.to_string(),
                "-X".to_string(),
                "stuff".to_string(),
                "\u{3}".to_string(),
            ],
            method: "CTRL_C".to_string(),
            message: format!("Sent CTRL+C to detached screen session: {}", session_name),
            stop_timeout: None,
        },
        (ControlAction::Stop, "tmux") => ControlCommand {
            command: "tmux".to_string(),
            args: vec![
                "send-keys".to_string(),
                "-t".to_string(),
                session_name.to_string(),
                "C-c".to_string(),
            ],
            method: "CTRL_C".to_string(),
            message: format!("Sent CTRL+C to detached tmux session: {}", session_name),
            stop_timeout: None,
        },
        (ControlAction::Stop, "docker") => {
            docker_stop_command(record, session_name, control_options)?
        }
        (ControlAction::Terminate, "screen") => ControlCommand {
            command: "screen".to_string(),
            args: vec![
                "-S".to_string(),
                session_name.to_string(),
                "-X".to_string(),
                "quit".to_string(),
            ],
            method: "SCREEN_QUIT".to_string(),
            message: format!("Terminated detached screen session: {}", session_name),
            stop_timeout: None,
        },
        (ControlAction::Terminate, "tmux") => ControlCommand {
            command: "tmux".to_string(),
            args: vec![
                "kill-session".to_string(),
                "-t".to_string(),
                session_name.to_string(),
            ],
            method: "KILL_SESSION".to_string(),
            message: format!("Terminated detached tmux session: {}", session_name),
            stop_timeout: None,
        },
        (ControlAction::Terminate, "docker") => ControlCommand {
            command: "docker".to_string(),
            args: vec!["kill".to_string(), session_name.to_string()],
            method: "SIGKILL".to_string(),
            message: format!("Terminated detached docker container: {}", session_name),
            stop_timeout: None,
        },
        (ControlAction::Stop, other) => {
            return Err(format!(
                "Stopping detached {} executions is not supported.",
                other
            ));
        }
        (ControlAction::Terminate, other) => {
            return Err(format!(
                "Terminating detached {} executions is not supported.",
                other
            ));
        }
    };

    Ok(command)
}

/// The order the JavaScript edition builds report objects in (`processIds`
/// in `collectProcessIds`, `resources` of a pause report). `serde_json::Map`
/// sorts its keys, so the Links Notation renderers walk objects through
/// [`js_ordered_entries`] to print the same lines as JavaScript (issue #263).
const JS_KEY_ORDER: [&str; 11] = [
    "wrapperPid",
    "screenPid",
    "tmuxPid",
    "panePids",
    "commandPids",
    "containerId",
    "containerPid",
    "remotePid",
    "cpu",
    "memory",
    "disk",
];

/// Entries of `map` in JavaScript insertion order: known keys first in
/// [`JS_KEY_ORDER`], any other key after them in sorted order.
pub(crate) fn js_ordered_entries(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let rank = |key: &str| {
        JS_KEY_ORDER
            .iter()
            .position(|known| *known == key)
            .unwrap_or(JS_KEY_ORDER.len())
    };
    let mut entries: Vec<_> = map.iter().collect();
    entries.sort_by_key(|(key, _)| rank(key));
    entries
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
                for (child_key, child_value) in js_ordered_entries(map) {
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
            lines.push(format!("{}{}", prefix, key));
            for (child_key, child_value) in js_ordered_entries(map) {
                if !child_value.is_null() {
                    append_links_value(lines, child_key, child_value, indent + 4);
                }
            }
        }
        Value::Array(values) => {
            lines.push(format!("{}{}", prefix, key));
            append_links_array(lines, values, indent + 2);
        }
        _ => {
            lines.push(format!(
                "{}{} {}",
                prefix,
                key,
                format_value_for_links_notation(value)
            ));
        }
    }
}

pub fn format_control_result_as_links_notation(
    action: ControlAction,
    identifier: &str,
    record: &ExecutionRecord,
    method: &str,
    process_ids: Option<&Value>,
    message: &str,
) -> String {
    let status = match action {
        ControlAction::Stop => "signal-sent",
        ControlAction::Terminate => "terminated",
    };
    format_control_result_with_status(
        action,
        identifier,
        record,
        ControlReport {
            status,
            method,
            stop_timeout: None,
            process_ids,
            message,
        },
    )
}

/// The parts of a control report that depend on the outcome.
struct ControlReport<'a> {
    status: &'a str,
    method: &'a str,
    /// Docker stop grace period, printed after `method` (issue #265)
    stop_timeout: Option<u64>,
    process_ids: Option<&'a Value>,
    message: &'a str,
}

fn format_control_result_with_status(
    action: ControlAction,
    identifier: &str,
    record: &ExecutionRecord,
    report: ControlReport,
) -> String {
    let ControlReport {
        status,
        method,
        stop_timeout,
        process_ids,
        message,
    } = report;
    let backend = record
        .options
        .get("isolated")
        .and_then(|value| value.as_str())
        .unwrap_or("unknown");
    let session_name = record
        .options
        .get("sessionName")
        .and_then(|value| value.as_str())
        .unwrap_or("");

    let mut lines = vec![
        "executionControl".to_string(),
        format!("  action {}", escape_for_links_notation(action.as_str())),
        format!("  identifier {}", escape_for_links_notation(identifier)),
        format!("  uuid {}", escape_for_links_notation(&record.uuid)),
        format!("  status {}", escape_for_links_notation(status)),
        format!("  backend {}", escape_for_links_notation(backend)),
        format!("  sessionName {}", escape_for_links_notation(session_name)),
        format!("  method {}", escape_for_links_notation(method)),
    ];
    if let Some(seconds) = stop_timeout {
        lines.push(format!("  stopTimeout {}", seconds));
    }

    if let Some(process_ids) = process_ids {
        append_links_value(&mut lines, "processIds", process_ids, 2);
    }

    lines.push(format!("  message {}", escape_for_links_notation(message)));
    lines.join("\n")
}

pub fn control_execution(
    store: Option<&ExecutionStore>,
    identifier: &str,
    action: ControlAction,
) -> ExecutionControlResult {
    control_execution_with_runner(store, identifier, action, &SystemCommandRunner)
}

/// [`control_execution`] with `--stop-timeout` (issue #265).
pub fn control_execution_with_options(
    store: Option<&ExecutionStore>,
    identifier: &str,
    action: ControlAction,
    control_options: &ControlOptions,
) -> ExecutionControlResult {
    control_execution_with_runner_and_options(
        store,
        identifier,
        action,
        &SystemCommandRunner,
        control_options,
    )
}

fn has_kill_recovery(record: &ExecutionRecord) -> bool {
    record
        .options
        .get("onKillResume")
        .is_some_and(|value| value.as_u64().unwrap_or(0) > 0)
}

/// Record deliberate stops for Docker attribution, kill recovery and paused sessions.
fn tracks_stop_intent(record: &ExecutionRecord) -> bool {
    record.options.get("isolated").and_then(Value::as_str) == Some("docker")
        || has_kill_recovery(record)
        || record.options.get("paused").and_then(Value::as_bool) == Some(true)
}

// The signal may have arrived even if Docker's reply did not.
fn lost_reply(result: &CommandRunOutput) -> bool {
    let detail = format!(
        "{} {}",
        result.stderr,
        result.error.as_deref().unwrap_or_default()
    )
    .to_lowercase();
    if [
        "no such file or directory",
        "permission denied",
        "not found",
    ]
    .iter()
    .any(|s| detail.contains(s))
    {
        return false;
    }
    matches!(result.status, None | Some(124 | 137 | 143))
        || [
            "timed out",
            "timeout",
            "deadline exceeded",
            "econnreset",
            "connection reset",
            "connection closed",
            "broken pipe",
            "eof",
            "socket hang up",
            "lost reply",
            "reply lost",
            "context cancel",
        ]
        .iter()
        .any(|s| detail.contains(s))
}

/// Whether a failed docker control command hit a container that has already
/// exited while launch-time recovery is configured: the stop marker alone then
/// cancels the resume the watcher may still be waiting to make (issue #181).
fn is_pending_recovery_stop(record: &ExecutionRecord, result: &CommandRunOutput) -> bool {
    if record.options.get("isolated").and_then(Value::as_str) != Some("docker")
        || !has_kill_recovery(record)
    {
        return false;
    }
    let detail = format!(
        "{} {}",
        result.stderr,
        result.error.as_deref().unwrap_or_default()
    );
    detail.to_lowercase().contains("is not running")
}

pub fn control_execution_with_runner<R: CommandRunner>(
    store: Option<&ExecutionStore>,
    identifier: &str,
    action: ControlAction,
    runner: &R,
) -> ExecutionControlResult {
    control_execution_with_runner_and_options(
        store,
        identifier,
        action,
        runner,
        &ControlOptions::default(),
    )
}

pub fn control_execution_with_runner_and_options<R: CommandRunner>(
    store: Option<&ExecutionStore>,
    identifier: &str,
    action: ControlAction,
    runner: &R,
    control_options: &ControlOptions,
) -> ExecutionControlResult {
    let Some(store) = store else {
        return ExecutionControlResult {
            success: false,
            output: None,
            error: Some("Execution tracking is disabled.".to_string()),
        };
    };

    let Some(record) = store.get(identifier) else {
        return ExecutionControlResult {
            success: false,
            output: None,
            error: Some(format!(
                "No execution found with UUID or session name: {}",
                identifier
            )),
        };
    };

    let control = match get_control_command_with_options(&record, action, control_options) {
        Ok(command) => command,
        Err(error) => {
            return ExecutionControlResult {
                success: false,
                output: None,
                error: Some(error),
            }
        }
    };

    // A deliberate stop must not be mistaken for a kill that launch-time
    // recovery should undo (issue #176): `docker stop` escalates to SIGKILL,
    // which exits 137 just like the OOM killer.
    let rollback = if tracks_stop_intent(&record) {
        match store.request_stop(&record) {
            Ok(undo) => Some(undo),
            Err(error) => {
                return ExecutionControlResult {
                    success: false,
                    output: None,
                    error: Some(format!("Cannot persist stop intent: {error}")),
                }
            }
        }
    } else {
        None
    };
    let result = runner.run(&control.command, &control.args);
    if !result.success && is_pending_recovery_stop(&record, &result) {
        // The container already exited and its watcher is waiting out
        // `--on-kill-resume-delay` (issue #181): `docker kill` has nothing to
        // signal, but the marker it left cancels the pending resume.
        let session_name = record
            .options
            .get("sessionName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let output = format_control_result_with_status(
            action,
            identifier,
            &record,
            ControlReport {
                status: "recovery-cancelled",
                method: &control.method,
                stop_timeout: None,
                process_ids: None,
                message: &format!(
                    "Cancelled the pending recovery of detached docker container: {}",
                    session_name
                ),
            },
        );
        return ExecutionControlResult {
            success: true,
            output: Some(output),
            error: None,
        };
    }
    if !result.success {
        if let Some(undo) = rollback.filter(|_| !lost_reply(&result)) {
            undo();
        }
        let backend = record
            .options
            .get("isolated")
            .and_then(|value| value.as_str())
            .unwrap_or("unknown");
        let session_name = record
            .options
            .get("sessionName")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        let detail = if !result.stderr.is_empty() {
            result.stderr
        } else if let Some(error) = result.error {
            error
        } else {
            format!("exit code {}", result.status.unwrap_or(-1))
        };

        return ExecutionControlResult {
            success: false,
            output: None,
            error: Some(format!(
                "Failed to {} {} session \"{}\": {}",
                action.as_str(),
                backend,
                session_name,
                detail
            )),
        };
    }

    // Stopping a paused container ends its pause (issue #263).
    crate::execution_pause::clear_pause_after_control(store, &record, action.as_str());
    let process_ids = collect_process_ids_with_runner(&record, runner);
    let status = match action {
        ControlAction::Stop => "signal-sent",
        ControlAction::Terminate => "terminated",
    };
    let output = format_control_result_with_status(
        action,
        identifier,
        &record,
        ControlReport {
            status,
            method: &control.method,
            stop_timeout: control.stop_timeout,
            process_ids: process_ids.as_ref(),
            message: &control.message,
        },
    );

    ExecutionControlResult {
        success: true,
        output: Some(output),
        error: None,
    }
}
