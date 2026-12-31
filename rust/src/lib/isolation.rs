//! Isolation Runners for start-command
//!
//! Provides execution of commands in various isolated environments:
//! - screen: GNU Screen terminal multiplexer
//! - tmux: tmux terminal multiplexer
//! - docker: Docker containers
//! - ssh: Remote SSH execution

use std::env;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::{Command, ExitStatus, Stdio};

use crate::args_parser::generate_session_name;
pub use crate::docker_cleanup::build_docker_runtime_args;
use crate::docker_launch_options::{nested_environment, NESTED_DOCKER_ENV};
use crate::exit_reason::child_status_code;
pub(crate) use isolation_shell::capture_isolation_client;
use isolation_shell::run_isolation_client;
/// Result of an isolation run
#[derive(Debug, Default, Clone)]
pub struct IsolationResult {
    /// Sanitized pre-launch failure, distinct from the command's own deadline.
    pub readiness: Option<DockerReadinessFailure>,
    pub diagnostics: Option<crate::attached_diagnostics::DiagnosticFacts>,
    /// Whether the run succeeded
    pub success: bool,
    /// Session or container name
    pub session_name: Option<String>,
    /// Container ID (for docker)
    pub container_id: Option<String>,
    /// Message describing the result
    pub message: String,
    /// Exit code
    pub exit_code: Option<i32>,
    /// Captured output
    pub output: Option<String>,
    /// The cleanup policy removed the container (issue #225)
    pub container_removed: bool,
    pub timed_out: bool,
}

/// Options for isolation
#[derive(Debug, Clone)]
pub struct IsolationOptions {
    pub setup: Option<crate::docker_setup::Setup>,
    /// Session name
    pub session: Option<String>,
    /// Docker image
    pub image: Option<String>,
    /// Docker bind mounts/volumes (-v/--volume)
    pub volumes: Vec<String>,
    /// Docker --mount specs
    pub mounts: Vec<String>,
    /// Docker environment variables (-e/--env, NAME or NAME=VALUE).
    pub env: Vec<String>,
    pub docker_launch: crate::docker_launch_options::DockerLaunchOptions,
    pub labels: Vec<String>,
    pub uuid: Option<String>,
    pub root_session: Option<String>,
    pub resume_count: u32,
    /// Run docker container in privileged mode
    pub privileged: bool,
    /// `docker run --init`: tini as PID 1 reaps orphans (issue #244)
    pub init: bool,
    /// `docker run --stop-timeout`: seconds `docker stop` waits before
    /// SIGKILL (issue #265)
    pub stop_timeout: Option<u64>,
    pub timeout_ms: Option<u64>,
    /// First Docker network name (compatibility accessor)
    pub network: Option<String>,
    /// Ordered Docker network names
    pub networks: Vec<String>,
    /// Docker network-scoped aliases
    pub network_aliases: Vec<String>,
    /// Docker resource limits in `--flag=value` form (issue #176)
    pub resource_limits: Vec<String>,
    pub cpu_penalty_config: Option<crate::cpu_penalty::Config>,
    /// Resume up to N times when the docker main process is killed (issue #176)
    pub on_kill_resume: Option<u32>,
    /// Command run in the same container on such a resume (issue #176)
    pub recovery_command: Option<String>,
    /// SSH endpoint
    pub endpoint: Option<String>,
    /// Run in detached mode
    pub detached: bool,
    /// Use command-stream when launching a supported isolation client.
    pub use_command_stream: bool,
    /// Start CLI executable for command-stream launches inside a native PTY.
    pub multiplexer_launcher: Option<PathBuf>,
    /// User to run command as
    pub user: Option<String>,
    /// Keep environment alive after command exits
    pub keep_alive: bool,
    /// Auto-remove docker container after exit
    pub auto_remove_docker_container: bool,
    /// Force docker container cleanup after exit
    pub always_cleanup_container: bool,
    /// Keep docker container filesystem after exit
    pub keep_container: bool,
    /// Keep docker container filesystem when command fails or OOM-kills
    pub keep_container_on_fail: bool,
    /// Shell to use in isolation environments: auto, bash, zsh, sh
    pub shell: String,
    /// Log path where isolation backends should append live output
    pub log_path: Option<PathBuf>,
    /// UUID of the execution record a detached backend must finalize once the
    /// session ends (issue #170.1). `None` disables store bookkeeping.
    pub execution_id: Option<String>,
    /// Explicit resume attaches only after saving its new attempt.
    pub defer_completion_watcher: bool,
    /// `START_ATTEMPT` of the launched command (issue #230); 0 means 1.
    pub attempt_number: u64,
}

impl Default for IsolationOptions {
    fn default() -> Self {
        IsolationOptions {
            session: None,
            image: None,
            volumes: Vec::new(),
            mounts: Vec::new(),
            env: Vec::new(),
            docker_launch: Default::default(),
            labels: Vec::new(),
            uuid: None,
            root_session: None,
            resume_count: 0,
            privileged: false,
            init: false,
            stop_timeout: None,
            timeout_ms: None,
            network: None,
            networks: Vec::new(),
            network_aliases: Vec::new(),
            resource_limits: Vec::new(),
            cpu_penalty_config: None,
            on_kill_resume: None,
            recovery_command: None,
            endpoint: None,
            detached: false,
            use_command_stream: false,
            multiplexer_launcher: None,
            user: None,
            keep_alive: false,
            auto_remove_docker_container: false,
            always_cleanup_container: false,
            keep_container: false,
            keep_container_on_fail: false,
            execution_id: None,
            defer_completion_watcher: false,
            setup: None,
            attempt_number: 1,
            shell: "auto".to_string(),
            log_path: None,
        }
    }
}

fn launch_multiplexer(
    command: &mut Command,
    use_command_stream: bool,
    quiet: bool,
) -> io::Result<i32> {
    if !use_command_stream {
        if quiet {
            command.stdout(Stdio::null()).stderr(Stdio::null());
        }
        return command.status().map(crate::exit_reason::child_status_code);
    }
    run_isolation_client(command, quiet, command_stream::StdinOption::Null)
}

/// Check if a command is available on the system
pub fn is_command_available(command: &str) -> bool {
    let check_cmd = if cfg!(windows) { "where" } else { "which" };
    Command::new(check_cmd)
        .arg(command)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Get the shell to use for command execution
pub fn get_shell() -> (String, String) {
    if cfg!(windows) {
        ("cmd.exe".to_string(), "/c".to_string())
    } else {
        let shell = env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
        (shell, "-c".to_string())
    }
}

/// Check if the current process has a TTY attached
pub fn has_tty() -> bool {
    atty::is(atty::Stream::Stdin) && atty::is(atty::Stream::Stdout)
}

/// Wrap command with sudo -u if user option is specified
pub fn wrap_command_with_user(command: &str, user: Option<&str>) -> String {
    match user {
        Some(u) => {
            // Escape single quotes in command
            let escaped = command.replace('\'', "'\\''");
            format!("sudo -n -u {} sh -c '{}'", u, escaped)
        }
        None => command.to_string(),
    }
}

/// Returns "-i" for bash/zsh (interactive mode, sources startup files), None for other shells.
fn get_shell_interactive_flag(shell_path: &str) -> Option<&'static str> {
    let shell_name = shell_path.rsplit('/').next().unwrap_or(shell_path);
    match shell_name {
        "bash" => Some("-i"),
        "zsh" => Some("-i"),
        _ => None,
    }
}

#[path = "isolation_screen.rs"]
pub mod isolation_screen;
pub use self::isolation_screen::{get_screen_version, supports_logfile_option};

/// Run command in GNU Screen
pub fn run_in_screen(command: &str, options: &IsolationOptions) -> IsolationResult {
    run_screen(command, options, false)
}

fn run_screen(command: &str, options: &IsolationOptions, cleanup_user: bool) -> IsolationResult {
    if options.timeout_ms.is_some() || cleanup_user {
        return crate::execution_deadline::run_terminal_supervisor(
            "screen",
            command,
            options,
            cleanup_user,
            |timed, options| run_screen_command(timed, options, true),
        );
    }
    run_screen_command(command, options, false)
}

fn run_screen_command(
    command: &str,
    options: &IsolationOptions,
    managed_completion: bool,
) -> IsolationResult {
    if !is_command_available("screen") {
        return IsolationResult {
            success: false,
            message: "screen is not installed. Install it with: sudo apt-get install screen (Debian/Ubuntu) or brew install screen (macOS)".to_string(),
            ..Default::default()
        };
    }

    let session_name = options
        .session
        .clone()
        .unwrap_or_else(|| generate_session_name(Some("screen")));
    let mut launch_env = crate::execution_env::execution_env_from_options(options);
    if let Some(relay) = nested_environment(&options.env) {
        launch_env.push((NESTED_DOCKER_ENV.to_owned(), relay));
    }

    if options.detached {
        isolation_screen::start_detached_screen_with_log_capture(
            command,
            &session_name,
            options,
            &launch_env,
            managed_completion,
        )
    } else {
        // Attached mode with log capture
        isolation_screen::run_screen_with_log_capture(
            command,
            &session_name,
            options,
            &launch_env,
            managed_completion,
        )
    }
}

fn prepare_detached_tmux_session(session: &str) -> io::Result<ExitStatus> {
    // Keep retries separate from the user's command. An abandoned idle pane
    // exits on its own if the launcher cannot complete setup.
    let mut create = Command::new("tmux");
    create
        .args(["new-session", "-d", "-s", session, "sleep", "30"])
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit());
    let mut result = create.output()?;
    if result.status.code() == Some(1)
        && String::from_utf8_lossy(&result.stderr).trim() == "server exited unexpectedly"
    {
        if matches!(env::var("START_DEBUG").as_deref(), Ok("1" | "true")) {
            eprintln!("[DEBUG] Retrying tmux session creation after server exit");
        }
        result = create.output()?;
    }
    let _ = io::stderr().write_all(&result.stderr);
    Ok(result.status)
}

/// Run command in tmux
pub fn run_in_tmux(command: &str, options: &IsolationOptions) -> IsolationResult {
    run_tmux(command, options, false)
}

fn run_tmux(command: &str, options: &IsolationOptions, cleanup_user: bool) -> IsolationResult {
    let relay = nested_environment(&options.env)
        .map(|relay| -> io::Result<_> {
            let mut file = tempfile::Builder::new().prefix("start-env-").tempfile()?;
            writeln!(
                file,
                "export {NESTED_DOCKER_ENV}={}",
                isolation_log::shell_quote(&relay)
            )?;
            let path = isolation_log::shell_quote(&file.path().to_string_lossy());
            let command = format!(". {path} && rm -f -- {path} && {command}");
            Ok((file, command))
        })
        .transpose();
    let mut relay = match relay {
        Ok(relay) => relay,
        Err(error) => {
            return IsolationResult {
                message: format!("Could not prepare nested Docker environment: {error}"),
                ..Default::default()
            }
        }
    };
    let script = relay
        .as_ref()
        .map_or(command, |(_, script)| script.as_str());
    let result = if options.timeout_ms.is_some() || cleanup_user {
        crate::execution_deadline::run_terminal_supervisor(
            "tmux",
            script,
            options,
            cleanup_user,
            |timed, options| run_tmux_command(timed, options, true),
        )
    } else {
        run_tmux_command(script, options, false)
    };
    if options.detached && result.success {
        if let Some((file, _)) = relay.as_mut() {
            file.disable_cleanup(true);
        }
    }
    result
}

fn run_tmux_command(
    command: &str,
    options: &IsolationOptions,
    managed_completion: bool,
) -> IsolationResult {
    if !is_command_available("tmux") {
        return IsolationResult {
            success: false,
            message: "tmux is not installed. Install it with: sudo apt-get install tmux (Debian/Ubuntu) or brew install tmux (macOS)".to_string(),
            ..Default::default()
        };
    }

    let session_name = options
        .session
        .clone()
        .unwrap_or_else(|| generate_session_name(Some("tmux")));

    let (shell, shell_arg) = get_shell();
    let effective_command = wrap_command_with_user(command, options.user.as_deref());

    if options.detached {
        let final_command = if managed_completion {
            format!("exec {effective_command}")
        } else if options.log_path.is_some() {
            crate::isolation::isolation_log::wrap_command_with_log_footer(
                &effective_command,
                &shell,
                options.keep_alive,
            )
        } else if options.keep_alive {
            format!(
                "{}; exec {}",
                effective_command,
                isolation_log::shell_quote(&shell)
            )
        } else {
            effective_command.clone()
        };

        let status = prepare_detached_tmux_session(&session_name).and_then(|created| {
            if !created.success() {
                return Ok(crate::exit_reason::child_status_code(created));
            }
            let target = format!("={}:", session_name);
            let mut launch = Command::new("tmux");
            if let Some(log_path) = options.log_path.as_ref() {
                let pipe_command = format!(
                    "cat >> {}",
                    isolation_log::shell_quote(&log_path.to_string_lossy())
                );
                launch.args(["pipe-pane", "-t", &target, "-o", &pipe_command, ";"]);
            }
            launch.args(["respawn-pane", "-k", "-t", &target]);
            if options.log_path.is_some() {
                launch.args([&shell, &shell_arg]);
            }
            let status = launch_multiplexer(
                launch.arg(&final_command),
                options.use_command_stream,
                false,
            );
            if !matches!(status, Ok(0)) {
                let _ = Command::new("tmux")
                    .args(["kill-session", "-t", &format!("={session_name}")])
                    .output();
            }
            status
        });

        match status {
            Ok(0) => {
                let mut message =
                    format!("Command started in detached tmux session: {}", session_name);
                if options.keep_alive {
                    message.push_str("\nSession will stay alive after command completes.");
                } else {
                    message.push_str("\nSession will exit automatically after command completes.");
                }
                message.push_str(&format!("\nReattach with: tmux attach -t {}", session_name));
                if let Some(log_path) = options.log_path.as_ref() {
                    message.push_str(&format!("\nLive log: {}", log_path.display()));
                }

                IsolationResult {
                    success: true,
                    session_name: Some(session_name),
                    message,
                    ..Default::default()
                }
            }
            _ => IsolationResult {
                success: false,
                session_name: Some(session_name),
                message: "Failed to start tmux session".to_string(),
                ..Default::default()
            },
        }
    } else {
        // Attached mode
        let output = run_attached_tmux(&session_name, &effective_command, options);

        match output {
            Ok(code) => IsolationResult {
                success: code == 0,
                session_name: Some(session_name.clone()),
                message: format!(
                    "Tmux session \"{}\" exited with code {}",
                    session_name, code
                ),
                exit_code: Some(code),
                ..Default::default()
            },
            Err(e) => IsolationResult {
                success: false,
                session_name: Some(session_name),
                message: format!("Failed to start tmux: {}", e),
                ..Default::default()
            },
        }
    }
}

fn run_attached_tmux(
    session: &str,
    command: &str,
    options: &IsolationOptions,
) -> std::io::Result<i32> {
    use crate::exit_reason::child_status_code;
    use crate::interactive_terminal;
    use isolation_log::shell_quote;

    let dir = tempfile::tempdir()?;
    let code = dir.path().join("code");
    let drained = dir.path().join("drained");
    let temporary_log = dir.path().join("output");
    let log = options.log_path.as_deref().unwrap_or(&temporary_log);
    let offset = std::fs::metadata(log).map_or(0, |info| info.len());
    let pipe = format!(
        "cat >> {}; : > {}",
        shell_quote(&log.to_string_lossy()),
        shell_quote(&drained.to_string_lossy())
    );
    let pane = format!(
        "( {}\n); printf '%s\\n' $? > {}",
        command,
        shell_quote(&code.to_string_lossy())
    );
    let read_code = || {
        std::fs::read_to_string(&code)
            .ok()
            .and_then(|code| code.trim().parse().ok())
    };
    if !interactive_terminal::available() {
        let fallback = run_tmux_without_terminal(
            session,
            &pane,
            &pipe,
            log,
            &drained,
            options.use_command_stream,
        )?;
        return Ok(read_code().unwrap_or(fallback));
    }
    let command = format!(
        "tmux set-option status off; tmux pipe-pane {}; {pane}",
        shell_quote(&pipe)
    );
    let status = interactive_terminal::run_multiplexer(
        Command::new("tmux").args(["new-session", "-s", session, &command]),
        interactive_terminal::FrameLog {
            path: log.to_path_buf(),
            offset,
            pipe_completion: Some(interactive_terminal::PipeCompletion {
                exit_file: code.clone(),
                drained_file: drained,
            }),
        },
        options.multiplexer_launcher.as_deref(),
    )?;
    Ok(read_code().unwrap_or_else(|| child_status_code(status)))
}

fn run_tmux_without_terminal(
    session: &str,
    pane: &str,
    pipe: &str,
    log: &std::path::Path,
    drained: &std::path::Path,
    use_command_stream: bool,
) -> io::Result<i32> {
    use std::fs::OpenOptions;
    use std::io::{Seek, SeekFrom};
    use std::time::Duration;

    use crate::exit_reason::child_status_code;

    let mut output = OpenOptions::new()
        .append(true)
        .read(true)
        .create(true)
        .open(log)?;
    output.seek(SeekFrom::End(0))?;
    let created = prepare_detached_tmux_session(session)?;
    if !created.success() {
        return Ok(child_status_code(created));
    }
    let target = format!("={session}");
    let window = format!("{target}:");
    let mut launch = Command::new("tmux");
    launch
        .args([
            "set-option",
            "-w",
            "-t",
            &window,
            "remain-on-exit",
            "off",
            ";",
        ])
        .args(["pipe-pane", "-t", &window, pipe, ";"])
        .args(["respawn-pane", "-k", "-t", &window, "sh", "-c", pane]);
    let launched = launch_multiplexer(&mut launch, use_command_stream, false);
    if !matches!(launched, Ok(0)) {
        let _ = Command::new("tmux")
            .args(["kill-session", "-t", &target])
            .output();
        return launched;
    }
    while Command::new("tmux")
        .args(["has-session", "-t", &target])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?
        .success()
    {
        std::thread::sleep(Duration::from_millis(100));
    }
    // tmux can remove the pane while pipe-pane is still writing its last bytes.
    for _ in 0..100 {
        if drained.exists() {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    io::copy(&mut output, &mut io::stdout().lock())?;
    Ok(1)
}

/// Run command over SSH
pub fn run_in_ssh(command: &str, options: &IsolationOptions) -> IsolationResult {
    if !is_command_available("ssh") {
        return IsolationResult {
            success: false,
            message: "ssh is not installed".to_string(),
            ..Default::default()
        };
    }

    let endpoint = match &options.endpoint {
        Some(e) => e.clone(),
        None => {
            return IsolationResult {
                success: false,
                message: "SSH isolation requires --endpoint option".to_string(),
                ..Default::default()
            };
        }
    };

    let session_name = options
        .session
        .clone()
        .unwrap_or_else(|| generate_session_name(Some("ssh")));

    // Detect the shell to use on the remote host
    let shell_to_use = detect_shell_in_environment("ssh", options);
    // Use interactive mode (-i) for shells that support it (bash, zsh) so that startup
    // files like .bashrc are sourced, making tools like nvm available in commands.
    let shell_interactive_flag = get_shell_interactive_flag(&shell_to_use);

    if options.timeout_ms.is_some() {
        return crate::execution_deadline::run_timed_ssh(
            command,
            options,
            session_name,
            &endpoint,
            &shell_to_use,
            shell_interactive_flag,
        );
    }

    if options.detached {
        // Detached mode: run in background on remote server using nohup
        // Build the shell invocation with interactive flag if supported
        let shell_invocation = if let Some(flag) = shell_interactive_flag {
            format!("{} {}", shell_to_use, flag)
        } else {
            shell_to_use.clone()
        };
        let log_directory = "/tmp/start-command/logs/isolation/ssh";
        let remote_log = shell_escape(&format!("{log_directory}/{session_name}.log"));
        // Prepare the log synchronously so SSH can report a failed launch.
        let remote_command = format!(
            "mkdir -p {log_directory} && {{ nohup {} -c {} & }} </dev/null > {remote_log} 2>&1",
            shell_invocation,
            shell_escape(command)
        );
        let ssh_args = vec![endpoint.as_str(), remote_command.as_str()];

        if is_debug() {
            eprintln!("[DEBUG] Running: ssh {:?}", ssh_args);
            eprintln!("[DEBUG] shell: {}", shell_invocation);
        }

        let mut ssh = Command::new("ssh");
        add_ssh_environment(&mut ssh, options);
        ssh.args(&ssh_args);
        let status = if options.use_command_stream {
            run_isolation_client(&mut ssh, false, command_stream::StdinOption::Inherit)
        } else {
            ssh.status().map(child_status_code)
        };

        match status {
            Ok(0) => IsolationResult {
                success: true,
                session_name: Some(session_name.clone()),
                message: format!(
                    "Command started in detached SSH session on {}\nSession: {}\nView logs: ssh {} \"tail -f /tmp/start-command/logs/isolation/ssh/{}.log\"",
                    endpoint, session_name, endpoint, session_name
                ),
                ..Default::default()
            },
            Ok(status) => IsolationResult {
                success: false,
                session_name: Some(session_name),
                message: format!("Failed to start detached SSH session on {endpoint} (exit {status})"),
                exit_code: Some(status),
                ..Default::default()
            },
            Err(error) => IsolationResult {
                success: false,
                session_name: Some(session_name),
                message: format!("Failed to start SSH: {error}"),
                ..Default::default()
            },
        }
    } else {
        // Attached mode: Run command using the detected shell with interactive mode
        // so that startup files (.bashrc etc.) are sourced and tools like nvm are available.
        let mut remote = vec![shell_to_use.clone()];
        if let Some(flag) = shell_interactive_flag {
            remote.push(flag.to_string());
        }
        remote.extend(["-c".to_string(), command.to_string()]);
        let remote = build_command_string_with(&remote, ShellQuotingStyle::Posix);

        if is_debug() {
            eprintln!("[DEBUG] Running: ssh {endpoint:?} {remote:?}");
            eprintln!("[DEBUG] shell: {}", shell_to_use);
        }

        let mut ssh = Command::new("ssh");
        add_ssh_environment(&mut ssh, options);
        let interactive = crate::interactive_terminal::available();
        if interactive {
            ssh.arg("-t");
        }
        ssh.args(["--", &endpoint, &remote]);
        let status = if options.use_command_stream && !interactive {
            run_isolation_client(&mut ssh, false, command_stream::StdinOption::Inherit)
        } else {
            crate::interactive_terminal::run(&mut ssh, options.log_path.as_deref(), None)
                .map(child_status_code)
        };

        match status {
            Ok(s) => IsolationResult {
                success: s == 0,
                session_name: Some(session_name.clone()),
                message: format!(
                    "SSH session \"{}\" on {} exited with code {}",
                    session_name, endpoint, s
                ),
                exit_code: Some(s),
                ..Default::default()
            },
            Err(e) => IsolationResult {
                success: false,
                session_name: Some(session_name),
                message: format!("Failed to start SSH: {}", e),
                ..Default::default()
            },
        }
    }
}

fn add_ssh_environment(ssh: &mut Command, options: &IsolationOptions) {
    if let Some(relay) = nested_environment(&options.env) {
        ssh.args(["-o", &format!("SendEnv={NESTED_DOCKER_ENV}")]);
        ssh.env(NESTED_DOCKER_ENV, relay);
    }
}

/// Check if a Docker image exists locally
pub fn docker_image_exists(image: &str) -> bool {
    Command::new("docker")
        .args(["image", "inspect", image])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Pull a Docker image with output streaming
///
/// When `log_path` is provided, the image-preparation phase (the `docker pull`)
/// is also recorded in the session log so the single log file is a gap-free
/// record of everything that ran (issue #138): a `Preparing image …` marker with
/// a timestamp is written before the pull, each line of pull output is teed into
/// the log as it streams, and an `Image ready (<duration>)` marker is written
/// afterwards. Without a `log_path` the behavior is unchanged.
///
/// Returns (success, output) tuple
pub fn docker_pull_image(image: &str, log_path: Option<&PathBuf>) -> (bool, String) {
    use crate::isolation::isolation_log::{append_log_file, get_timestamp};
    use std::io::{BufRead, BufReader};
    use std::time::Instant;

    // Print the virtual command line followed by empty line for visual separation
    println!(
        "{}",
        crate::output_blocks::create_virtual_command_block(&format!("docker pull {}", image))
    );
    println!();

    // Record the start of the image-preparation phase in the session log so
    // operators tailing the log see progress instead of a header-only file.
    let prep_start = Instant::now();
    if let Some(path) = log_path {
        append_log_file(
            path,
            &format!(
                "$ docker pull {}\nPreparing image {}… ({})\n",
                image,
                image,
                get_timestamp()
            ),
        );
    }

    let mut child = match Command::new("docker")
        .args(["pull", image])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            let error_msg = format!("Failed to run docker pull: {}", e);
            eprintln!("{}", error_msg);
            if let Some(path) = log_path {
                append_log_file(
                    path,
                    &format!(
                        "{}\nImage preparation failed ({:.1}s)\n",
                        error_msg,
                        prep_start.elapsed().as_secs_f64()
                    ),
                );
            }
            println!();
            println!(
                "{}",
                crate::output_blocks::create_virtual_command_result(false)
            );
            return (false, error_msg);
        }
    };

    let mut output = String::new();

    // Read and display stdout, teeing each line into the session log.
    if let Some(stdout) = child.stdout.take() {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            println!("{}", line);
            if let Some(path) = log_path {
                append_log_file(path, &format!("{}\n", line));
            }
            output.push_str(&line);
            output.push('\n');
        }
    }

    // Read and display stderr, teeing each line into the session log.
    if let Some(stderr) = child.stderr.take() {
        let reader = BufReader::new(stderr);
        for line in reader.lines().map_while(Result::ok) {
            eprintln!("{}", line);
            if let Some(path) = log_path {
                append_log_file(path, &format!("{}\n", line));
            }
            output.push_str(&line);
            output.push('\n');
        }
    }

    let success = child.wait().map(|s| s.success()).unwrap_or(false);

    // Record the end of the image-preparation phase with elapsed duration so the
    // prep time is visible even when full progress is unavailable (issue #138).
    if let Some(path) = log_path {
        let duration = prep_start.elapsed().as_secs_f64();
        append_log_file(
            path,
            &if success {
                format!("Image ready ({:.1}s)\n", duration)
            } else {
                format!("Image preparation failed ({:.1}s)\n", duration)
            },
        );
    }

    // Print empty line before result marker for visual separation (issue #73)
    // This ensures output is visually separated from the result marker
    println!();
    println!(
        "{}",
        crate::output_blocks::create_virtual_command_result(success)
    );
    println!("{}", crate::output_blocks::create_timeline_separator());

    (success, output)
}

#[path = "isolation_docker.rs"]
mod isolation_docker;
pub(crate) use self::isolation_docker::probe_docker_info;
pub use self::isolation_docker::{run_in_docker, DockerProbeFailure, DockerReadinessFailure};

/// Run command in the specified isolation backend
pub fn run_isolated(backend: &str, command: &str, options: &IsolationOptions) -> IsolationResult {
    run_isolated_with_user_cleanup(backend, command, options, false)
}

/// Launch with deferred cleanup for a detached terminal account created by the caller.
pub fn run_isolated_with_user_cleanup(
    backend: &str,
    command: &str,
    options: &IsolationOptions,
    cleanup_user: bool,
) -> IsolationResult {
    let cleanup_user = cleanup_user && options.detached && options.user.is_some();
    // START_* identity (issue #230): docker passes it with `-e`; a bare screen
    // shell inherits the spawn env; everything else gets an `export` prefix.
    let prefixed;
    let command =
        if backend != "docker" && !(backend == "screen" && is_interactive_shell_command(command)) {
            prefixed = crate::execution_env::prefix_with_execution_env(
                command,
                &crate::execution_env::execution_env_from_options(options),
            );
            prefixed.as_str()
        } else {
            command
        };
    match backend {
        "screen" => run_screen(command, options, cleanup_user),
        "tmux" => run_tmux(command, options, cleanup_user),
        "docker" => run_in_docker(command, options),
        "ssh" => run_in_ssh(command, options),
        _ => IsolationResult {
            success: false,
            message: format!("Unknown isolation backend: {}", backend),
            ..Default::default()
        },
    }
}

/// Run command as an isolated user (without isolation backend)
pub fn run_as_isolated_user(command: &str, username: &str) -> IsolationResult {
    let status = crate::interactive_terminal::run(
        Command::new("sudo").args(["-n", "-u", username, "sh", "-c", command]),
        None,
        None,
    );

    match status {
        Ok(s) => IsolationResult {
            success: s.success(),
            message: format!(
                "Command completed as user \"{}\" with exit code {}",
                username,
                s.code().unwrap_or(-1)
            ),
            exit_code: s.code(),
            ..Default::default()
        },
        Err(e) => IsolationResult {
            success: false,
            message: format!("Failed to run as user \"{}\": {}", username, e),
            exit_code: Some(1),
            ..Default::default()
        },
    }
}

#[path = "isolation_log.rs"]
pub mod isolation_log;
#[path = "isolation_shell.rs"]
pub(crate) mod isolation_shell;
pub use self::isolation_log::{
    append_log_file, create_log_footer, create_log_header, create_log_path,
    create_log_path_for_execution, generate_log_filename, get_default_docker_image, get_log_dir,
    get_temp_dir, get_temp_root, get_timestamp, write_log_file, LogHeaderParams,
};
pub use isolation_shell::{
    build_command_string, build_command_string_with, build_display_command,
    build_shell_with_args_cmd_args, command_name, detect_shell_in_environment,
    is_interactive_shell_command, is_shell_invocation_with_args, nested_isolation_command,
    quote_shell_arg, quote_shell_arg_with, split_shell_words, split_shell_words_with,
    to_shell_words, ShellQuotingStyle,
};

pub(super) fn is_debug() -> bool {
    env::var("START_DEBUG").is_ok_and(|v| v == "1" || v == "true")
}

fn shell_escape(command: &str) -> String {
    format!("'{}'", command.replace('\'', "'\\''"))
}

#[path = "atty.rs"]
mod atty;

#[cfg(test)]
#[path = "isolation_cases.rs"]
mod tests;
