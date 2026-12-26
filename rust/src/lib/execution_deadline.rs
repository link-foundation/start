//! Wall-clock limits for isolated executions.
use std::{
    process::{Command, Stdio},
    sync::mpsc,
    thread::{self, JoinHandle},
    time::Duration,
};

use crate::docker_cleanup::{docker_command, read_docker_container_status};
use crate::isolation::isolation_log::shell_quote;

pub fn parse(args: &[String], index: usize, timeout_ms: &mut Option<u64>) -> Result<usize, String> {
    let arg = &args[index];
    let (value, consumed) = if arg == "--timeout" {
        (args.get(index + 1).map_or("", String::as_str), 2)
    } else if let Some(value) = arg.strip_prefix("--timeout=") {
        (value, 1)
    } else {
        return Ok(0);
    };
    let digits = value.bytes().take_while(u8::is_ascii_digit).count();
    let (number, unit) = value.split_at(digits);
    let factor = match unit {
        "ms" => 1,
        "" | "s" => 1_000,
        "m" => 60_000,
        "h" => 3_600_000,
        "d" => 86_400_000,
        _ => 0,
    };
    *timeout_ms = number
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(factor))
        .filter(|n| (1..=31_536_000_000).contains(n));
    timeout_ms.map(|_| consumed).ok_or_else(||
        "Invalid --timeout duration. Use a positive duration up to 365d (for example 10, 90s, or 15m).".into()
    )
}

pub fn seconds(ms: u64) -> String {
    (ms as f64 / 1000.0).to_string()
}

fn grace_arg(stop_timeout: Option<u64>) -> String {
    stop_timeout.map_or_else(String::new, |s| format!(" -t {s}"))
}

pub(crate) const WAIT_FOR_DEADLINE: &str = r#"kill -TERM "$start_deadline_pid" 2>/dev/null; wait "$start_deadline_pid" 2>/dev/null; if [ "$?" = 124 ]; then start_timed_out=true; fi"#;

pub(crate) fn detached_script(name: &str, ms: u64, stop_timeout: Option<u64>) -> String {
    let target = shell_quote(name);
    let state = "{{.Id}} {{.State.Running}} {{.State.StartedAt}}";
    format!(
        r#"( sleeper=; trap 'if [ -n "$sleeper" ]; then kill "$sleeper" 2>/dev/null; wait "$sleeper" 2>/dev/null; fi; exit 0' TERM; attempt="$(docker inspect --format '{state}' {target} 2>/dev/null)"; case "$attempt" in *' true '*) ;; *) exit 0;; esac; sleep {} & sleeper=$!; wait "$sleeper" || exit 0; trap '' TERM; id=${{attempt%% *}}; if [ "$(docker inspect --format '{state}' "$id" 2>/dev/null)" = "$attempt" ] && docker stop{} "$id" >/dev/null 2>&1; then exit 124; fi; exit 0 ) & start_deadline_pid=$!"#,
        seconds(ms),
        grace_arg(stop_timeout),
    )
}

pub(crate) struct AttachedDeadline {
    cancel: mpsc::Sender<()>,
    timer: JoinHandle<bool>,
}

impl AttachedDeadline {
    pub(crate) fn start(id: String, ms: u64, stop_timeout: Option<u64>) -> Self {
        let (cancel, cancelled) = mpsc::channel();
        let timer = thread::spawn(move || {
            // The container was created before attach. Wait until it starts,
            // or until the attached process reports completion or an error.
            loop {
                match read_docker_container_status(&id).as_deref() {
                    Some("running" | "paused") => break,
                    Some("created") => {
                        if !matches!(
                            cancelled.recv_timeout(Duration::from_millis(50)),
                            Err(mpsc::RecvTimeoutError::Timeout)
                        ) {
                            return false;
                        }
                    }
                    _ => return false,
                }
            }
            if !matches!(
                cancelled.recv_timeout(Duration::from_millis(ms)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) || !matches!(
                read_docker_container_status(&id).as_deref(),
                Some("running" | "paused")
            ) {
                return false;
            }
            let mut command = std::process::Command::new(docker_command());
            command.arg("stop");
            if let Some(grace) = stop_timeout {
                command.args(["-t", &grace.to_string()]);
            }
            command
                .arg(id)
                .output()
                .is_ok_and(|output| output.status.success())
        });
        Self { cancel, timer }
    }

    pub(crate) fn finish(self) -> bool {
        let _ = self.cancel.send(());
        self.timer.join().unwrap_or(false)
    }
}

pub(crate) fn record_deadline(
    record: &crate::execution_store::ExecutionRecord,
) -> Option<(u64, Option<u64>)> {
    let ms = record.options.get("timeoutMs")?.as_u64()?;
    (ms > 0 && ms <= 31_536_000_000).then(|| {
        (
            ms,
            record
                .options
                .get("stopTimeout")
                .and_then(serde_json::Value::as_u64),
        )
    })
}

pub const INTERNAL_FINALIZE_TIMED_SESSION: &str = "--internal-finalize-timed-session";

pub fn finalize_timed_session(args: &[String]) {
    use crate::execution_store::{ExecutionStatus, ExecutionStore};
    let [id, attempt_number, code, expired] = args else {
        return;
    };
    let Ok(attempt_number) = attempt_number.parse::<u64>() else {
        return;
    };
    let Ok(code @ 0..=255) = code.parse::<i32>() else {
        return;
    };
    if matches!(
        std::env::var("START_DISABLE_TRACKING").as_deref(),
        Ok("true" | "1")
    ) {
        return;
    }
    let store = ExecutionStore::new();
    if let Some(mut record) = store.get(id) {
        if record
            .attempt
            .as_ref()
            .is_some_and(|attempt| attempt.number != attempt_number)
        {
            return;
        }
        record.complete(code);
        if expired == "true" {
            record.status = ExecutionStatus::TimedOut;
        }
        let _ = store.save(&record);
    }
}

fn completion_command(options: &crate::isolation::IsolationOptions) -> String {
    let (Some(id), Ok(executable)) = (options.execution_id.as_deref(), std::env::current_exe())
    else {
        return ":".into();
    };
    let app_folder = crate::execution_store::get_default_app_folder();
    let app_folder = std::path::absolute(&app_folder).unwrap_or(app_folder);
    let disable_tracking = std::env::var("START_DISABLE_TRACKING").unwrap_or_default();
    format!(
        "START_APP_FOLDER={} START_DISABLE_TRACKING={} {} {INTERNAL_FINALIZE_TIMED_SESSION} {} {} \"$code\" \"$timed_out\"",
        shell_quote(&app_folder.to_string_lossy()),
        shell_quote(&disable_tracking),
        shell_quote(&executable.to_string_lossy()),
        shell_quote(id),
        options.attempt_number,
    )
}

fn quoted(words: &[&str]) -> String {
    words
        .iter()
        .map(|word| shell_quote(word))
        .collect::<Vec<_>>()
        .join(" ")
}

fn failure(message: impl std::fmt::Display) -> crate::isolation::IsolationResult {
    crate::isolation::IsolationResult {
        message: message.to_string(),
        ..Default::default()
    }
}

// Reap an uncooperative foreground command without killing its terminal or
// the wrapper that records its exit. The recorded PID must still be our child.
const FORCE_TERMINAL_STOP: &str = r#"
  if [ -f "$state/finished" ] || ! read -r pid < "$state/command-pid"; then exit 0; fi
  ps -e -o pid= -o ppid= | awk -v root="$pid" -v parent="$$" '
    { if ($1 == root && $2 == parent) owned=1; next_pid[$1]=first[$2]; first[$2]=$1 }
    END {
      if (!owned) exit
      queue[count=1]=root
      for (i=1; i<=count; i++)
        for (child=first[queue[i]]; child; child=next_pid[child]) queue[++count]=child
      for (i=count; i>0; i--) print queue[i]
    }' | while read -r child; do
      [ ! -f "$state/finished" ] || break
      kill -KILL "$child" 2>/dev/null
    done"#;

fn terminal_command(
    backend: &str,
    command: &str,
    options: &crate::isolation::IsolationOptions,
    state: &std::path::Path,
    cleanup_user: bool,
) -> std::io::Result<String> {
    use crate::isolation::{get_shell, isolation_log::create_shell_log_footer_snippet};
    let stop = match backend {
        "screen" => "screen -S \"$STY\" -p \"${WINDOW:-0}\" -X stuff '\u{3}'",
        _ => "tmux send-keys -t \"$TMUX_PANE\" C-c",
    };
    let (shell, _) = get_shell();
    let delay = options.timeout_ms.map(seconds).unwrap_or_default();
    let cleanup = options
        .user
        .as_deref()
        .filter(|_| cleanup_user)
        .map_or_else(
            || ":".to_string(),
            crate::user_manager::user_cleanup_command,
        );
    let finish = if options.detached {
        format!(
            r#"__start_command_exit=$code; {}; {}; rm -f "$state/run" "$state/expired" "$state/finished" "$state/command-pid"; rmdir "$state/settled" "$state""#,
            create_shell_log_footer_snippet(),
            completion_command(options),
        )
    } else {
        r#"printf "%s %s\n" "$code" "$timed_out" > "$state/result""#.into()
    };
    let keep = if options.detached && options.keep_alive {
        r#"if [ "$timed_out" = false ]; then exec "$1"; fi"#
    } else {
        ":"
    };
    let (child_shell, child) = if let Some(user) = options.user.as_deref() {
        let command = if delay.is_empty() {
            command.to_string()
        } else {
            format!("export START_TIMEOUT_SECONDS={delay}; {command}")
        };
        (
            "sh",
            crate::isolation::wrap_command_with_user(&command, Some(user)),
        )
    } else {
        (shell.as_str(), command.to_string())
    };
    let command_args = quoted(&[child_shell, "-c", &child]);
    let script = format!(
        r#"state=$1; delay={delay}; set -- {command_args}
trap ':' INT
if [ -n "$delay" ]; then
(
  sleeper=
  cancel='if [ -n "$sleeper" ]; then kill "$sleeper" 2>/dev/null; wait "$sleeper" 2>/dev/null; fi; exit 0'
  trap "$cancel" TERM
  sleep "$delay" & sleeper=$!
  wait "$sleeper" || exit 0
  mkdir "$state/settled" 2>/dev/null || exit 0
  trap '' TERM
  {stop} >/dev/null 2>&1
  : > "$state/expired"; sleeper=
  trap "$cancel" TERM
  [ ! -f "$state/finished" ] || exit 0
  sleep 10 & sleeper=$!
  wait "$sleeper" || exit 0
  {FORCE_TERMINAL_STOP}
) & timer=$!
export START_TIMEOUT_SECONDS=$delay
fi
sh -c 'printf "%s\n" "$$" > "$1/command-pid"; shift; exec "$@"' start-command "$state" "$@"
code=$?
: > "$state/finished"; mkdir "$state/settled" 2>/dev/null
if [ -n "$delay" ]; then
kill "$timer" 2>/dev/null
wait "$timer" 2>/dev/null
fi
timed_out=false
if [ -f "$state/expired" ]; then timed_out=true; fi
{cleanup}
{finish}
{keep}
exit "$code""#
    );
    let script_path = state.join("run");
    std::fs::write(&script_path, script)?;
    Ok(quoted(&[
        "sh",
        &script_path.to_string_lossy(),
        &state.to_string_lossy(),
    ]))
}

pub(crate) fn run_terminal_supervisor(
    backend: &str,
    command: &str,
    options: &crate::isolation::IsolationOptions,
    cleanup_user: bool,
    run: impl FnOnce(&str, &crate::isolation::IsolationOptions) -> crate::isolation::IsolationResult,
) -> crate::isolation::IsolationResult {
    let Ok(state) = tempfile::Builder::new().prefix("start-deadline-").tempdir() else {
        return failure("Could not allocate terminal deadline state");
    };
    let command = match terminal_command(backend, command, options, state.path(), cleanup_user) {
        Ok(command) => command,
        Err(error) => return failure(format!("Could not prepare terminal deadline: {error}")),
    };
    let mut launch = options.clone();
    launch.user = None;
    let mut result = run(&command, &launch);
    if options.detached && result.success {
        // The detached command removes the directory after writing its result.
        let _ = state.keep();
        return result;
    }
    let result_path = state.path().join("result");
    if backend == "tmux" && result.success {
        if let Some(session) = result.session_name.as_deref() {
            // Detaching the client leaves the session and its supervisor alive.
            while !result_path.exists()
                && Command::new("tmux")
                    .args(["has-session", "-t", &format!("={session}")])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .is_ok_and(|status| status.success())
            {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }
    if let Ok(value) = std::fs::read_to_string(result_path) {
        let mut fields = value.split_whitespace();
        if let Some(exit) = fields.next().and_then(|code| code.parse::<i32>().ok()) {
            result.success = exit == 0;
            result.exit_code = Some(exit);
            result.timed_out = fields.next() == Some("true");
            if let Some(session) = result.session_name.as_deref() {
                result.message = format!("{backend} session \"{session}\" exited with code {exit}");
            }
        }
    } else if result.success {
        result.success = false;
        result.exit_code = Some(1);
        result.message = "Session ended without a deadline result".into();
    }
    result
}

const FIND_REMOTE_TIMEOUT: &str = r#"deadline_tool=; for utility in timeout gtimeout; do
  if "$utility" --preserve-status 1 true >/dev/null 2>&1; then
    deadline_tool=$utility; break
  fi
done
if [ -z "$deadline_tool" ]; then echo "SSH --timeout requires a timeout utility with --preserve-status on the remote host" >&2; exit 125; fi"#;

fn remote_deadline_script(
    command: &str,
    shell: &str,
    interactive: Option<&str>,
    delay: &str,
    state: &str,
) -> String {
    // Reap the SSH command in a shell so timeout preserves its exit status
    // even on implementations that return bare signal numbers for children.
    let command_script = r#"if [ "$1" = x ]; then export LC_ALL="$2"; else unset LC_ALL; fi; shift 2
trap 'interrupted=true' TERM
"$@" <&4 2>&3 3>&- 4<&- & child=$!
while :; do interrupted=false; wait "$child"; code=$?; [ "$interrupted" = true ] || break; done
exit "$code""#;
    let run = quoted(&["sh", "-c", command_script, "start-ssh-command"]);
    let mut argv = vec![shell];
    argv.extend(interactive);
    argv.extend(["-c", command]);
    let command_args = quoted(&argv);
    let script = format!(
        r#"{FIND_REMOTE_TIMEOUT}
state=$1; delay=$2; locale_set=${{LC_ALL+x}}; locale=${{LC_ALL-}}
(umask 077; mkdir "$state") || exit 125
START_TIMEOUT_SECONDS=$delay LC_ALL=C "$deadline_tool" --preserve-status --verbose -s TERM -k 10s "$delay" {run} "$locale_set" "$locale" {command_args} 3>&2 4<&0 2>"$state/diagnostics"
code=$?
timed_out=false
if grep -q "sending signal TERM" "$state/diagnostics"; then timed_out=true; fi
printf "%s %s\n" "$code" "$timed_out" > "$state/result"
exit "$code""#
    );
    quoted(&["sh", "-c", &script, "start-ssh-deadline", state, delay])
}

pub(crate) fn run_timed_ssh(
    command: &str,
    options: &crate::isolation::IsolationOptions,
    session_name: String,
    endpoint: &str,
    shell: &str,
    interactive: Option<&str>,
) -> crate::isolation::IsolationResult {
    use crate::isolation::{isolation_log::create_shell_log_footer_snippet, IsolationResult};
    use std::fs;
    let session = format!("SSH session \"{session_name}\" on {endpoint}");
    if options.detached
        && !Command::new("ssh")
            .args(["--", endpoint, FIND_REMOTE_TIMEOUT])
            .status()
            .is_ok_and(|status| status.success())
    {
        return failure(format!("Could not prepare deadline for {session}"));
    }
    let state = format!("/tmp/start-ssh-deadline-{}", uuid::Uuid::new_v4());
    let delay = seconds(options.timeout_ms.unwrap());
    let relay = crate::docker_launch_options::nested_environment(&options.env);
    let relay_name = crate::docker_launch_options::NESTED_DOCKER_ENV;
    let prefix = if relay.is_some() {
        quoted(&[
            "ssh",
            "-o",
            &format!("SendEnv={relay_name}"),
            "--",
            endpoint,
        ])
    } else {
        quoted(&["ssh", "--", endpoint])
    };
    let remote = shell_quote(&remote_deadline_script(
        command,
        shell,
        interactive,
        &delay,
        &state,
    ));
    let read = shell_quote(&format!(
        r#"state={}; if test -f "$state/result"; then cat "$state/result"; rm -f "$state/result" "$state/diagnostics"; rmdir "$state"; fi"#,
        shell_quote(&state)
    ));
    let local_state = if options.detached {
        None
    } else {
        match tempfile::Builder::new().prefix("start-ssh-").tempdir() {
            Ok(state) => Some(state),
            Err(error) => return failure(error),
        }
    };
    let finish = if let Some(state) = local_state.as_ref() {
        format!(
            "printf '%s' \"$timed_out\" > {}",
            shell_quote(&state.path().join("result").to_string_lossy())
        )
    } else {
        format!(
            "__start_command_exit=$code; {}; {}",
            create_shell_log_footer_snippet(),
            completion_command(options)
        )
    };
    let script = format!(
        r#"{prefix} {remote}
code=$?; timed_out=false
result=$({prefix} {read})
case "$result" in *" true") timed_out=true;; esac
{finish}
exit "$code""#
    );
    let mut child = Command::new("sh");
    child.args(["-c", &script]);
    if let Some(relay) = relay {
        child.env(relay_name, relay);
    }
    if let Some(state) = local_state {
        return match child.status() {
            Ok(status) => {
                let code = status.code().unwrap_or(1);
                IsolationResult {
                    success: code == 0,
                    session_name: Some(session_name),
                    message: format!("{session} exited with code {code}"),
                    exit_code: Some(code),
                    timed_out: fs::read_to_string(state.path().join("result"))
                        .is_ok_and(|value| value == "true"),
                    ..Default::default()
                }
            }
            Err(error) => failure(error),
        };
    }
    child.stdin(Stdio::null());
    if let Some(path) = options.log_path.as_ref() {
        let files = fs::OpenOptions::new()
            .append(true)
            .open(path)
            .and_then(|out| out.try_clone().map(|err| (out, err)));
        match files {
            Ok((out, err)) => {
                child.stdout(out).stderr(err);
            }
            Err(error) => return failure(error),
        }
    } else {
        child.stdout(Stdio::null()).stderr(Stdio::null());
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        child.process_group(0);
    }
    match child.spawn().map(reap_detached) {
        Ok(()) => IsolationResult {
            success: true,
            session_name: Some(session_name),
            message: format!("Command started in detached {session}"),
            ..Default::default()
        },
        Err(error) => failure(error),
    }
}

/// Detached jobs outlive the CLI, but a library caller can stay alive for
/// many jobs. Keep a waiter until each child exits or the process ends.
pub(crate) fn reap_detached(mut child: std::process::Child) {
    thread::spawn(move || {
        let _ = child.wait();
    });
}
