//! Docker launch and attachment lifecycle.

use super::*;
use crate::docker_cleanup::{
    append_attached_docker_cleanup_message, append_docker_container_cleanup_policy_message,
    docker_networks, get_docker_container_cleanup_policy, remove_docker_container,
    spawn_attached_docker, start_detached_docker_completion_watcher_with, DockerWatcherOptions,
};
use crate::docker_network_lifecycle::{connect_and_start, create_and_connect};
use crate::execution_control::{CommandRunOutput, CommandRunner, SystemCommandRunner};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DockerProbeFailure {
    NotInstalled,
    AccessDenied,
    ConnectionFailed,
    Timeout,
    Unknown,
}

#[derive(Debug, Clone)]
pub struct DockerReadinessFailure {
    pub reason: DockerProbeFailure,
    pub attempts: u8,
    pub execution_may_have_started: bool,
}

impl DockerProbeFailure {
    fn diagnostic(self) -> (&'static str, &'static str) {
        match self {
            Self::NotInstalled => ("not-installed", "Docker is not installed. Install Docker from https://docs.docker.com/get-docker/"),
            Self::AccessDenied => ("access-denied", "Docker access denied. Check your permissions for the selected Docker context and socket."),
            Self::ConnectionFailed => ("connection-failed", "Cannot connect to Docker. Check the selected context and whether Docker Desktop or the daemon is running, then try again."),
            Self::Timeout => ("timeout", "Docker readiness check timed out. Check daemon responsiveness and connectivity."),
            Self::Unknown => ("unknown", "Docker readiness check failed. Check the Docker context and run docker info locally for details."),
        }
    }

    fn classify(output: &CommandRunOutput, docker: &str) -> Self {
        if let Some(error) = &output.error {
            return if error.starts_with("timed out after ") {
                Self::Timeout
            } else if error.to_ascii_lowercase().contains("permission denied") {
                Self::AccessDenied
            } else if !is_command_available(docker) {
                Self::NotInstalled
            } else {
                Self::Unknown
            };
        }
        // A signal is not evidence that Docker is unreachable.
        if output.status.is_none() {
            return Self::Unknown;
        }
        let detail = output.stderr.to_ascii_lowercase();
        let contains = |patterns: &[&str]| patterns.iter().any(|s| detail.contains(s));
        if contains(&[
            "permission denied",
            "access denied",
            "access is denied",
            "operation not permitted",
            "unauthorized",
            "forbidden",
        ]) {
            Self::AccessDenied
        } else if contains(&[
            "deadline exceeded",
            "timed out",
            "i/o timeout",
            "client.timeout exceeded",
            "tls handshake timeout",
        ]) {
            Self::Timeout
        } else if contains(&[
            "cannot connect to the docker daemon",
            "cannot connect to docker daemon",
            "failed to connect to the docker api",
            "failed to connect to docker api",
            "failed to connect to the docker daemon",
            "failed to connect to docker daemon",
            "connection refused",
            "connection reset",
            "actively refused",
        ]) || detail
            .lines()
            .any(|line| line.contains("dial unix ") && line.contains("no such file or directory"))
        {
            Self::ConnectionFailed
        } else {
            Self::Unknown
        }
    }
}

impl std::fmt::Display for DockerReadinessFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (reason, message) = self.reason.diagnostic();
        write!(f, "Docker [{reason}]. Execution did not start. {message}")
    }
}

// Only info may be retried. Never retain private diagnostics or arbitrary daemon fields.
pub(crate) fn probe_docker_info<R: CommandRunner + ?Sized>(
    runner: &R,
    capacity: bool,
) -> Result<serde_json::Value, DockerReadinessFailure> {
    use DockerProbeFailure::*;
    let docker = crate::docker_cleanup::docker_command();
    let docker = docker.to_string_lossy();
    let mut args = vec!["info".into()];
    if capacity {
        args.extend(["--format".into(), "{{json .}}".into()]);
    }
    let mut attempts = 0;
    loop {
        attempts += 1;
        let output = runner.run_with_timeout(&docker, &args, Duration::from_secs(5));
        let reason = if output.success {
            if !capacity {
                return Ok(serde_json::Value::Null);
            }
            if let Ok(info) = serde_json::from_str::<serde_json::Value>(&output.stdout) {
                if ["MemTotal", "NCPU"]
                    .iter()
                    .all(|key| info[*key].as_f64().is_some_and(|n| n > 0.0))
                {
                    return Ok(
                        serde_json::json!({"MemTotal": info["MemTotal"], "NCPU": info["NCPU"]}),
                    );
                }
            }
            Unknown
        } else {
            DockerProbeFailure::classify(&output, &docker)
        };
        if is_debug() {
            eprintln!(
                "[DEBUG] docker info attempt {attempts}: {}",
                reason.diagnostic().0
            );
        }
        if attempts == 1 && matches!(reason, ConnectionFailed | Timeout) {
            continue;
        }
        return Err(DockerReadinessFailure {
            reason,
            attempts,
            execution_may_have_started: false,
        });
    }
}

/// Run command in Docker container
pub fn run_in_docker(command: &str, options: &IsolationOptions) -> IsolationResult {
    if let Err(readiness) = probe_docker_info(&SystemCommandRunner, false) {
        return IsolationResult {
            message: readiness.to_string(),
            readiness: Some(readiness),
            ..Default::default()
        };
    }

    let image = match &options.image {
        Some(i) => i.clone(),
        None => {
            return IsolationResult {
                success: false,
                message: "Docker isolation requires --image option".to_string(),
                ..Default::default()
            };
        }
    };

    // Check if image exists locally; if not, pull it as a virtual command.
    // Pass log_path so the image-preparation phase (docker pull) is recorded in
    // the session log, keeping it a gap-free record of the run (issue #138).
    if !docker_image_exists(&image) {
        let (pull_success, _pull_output) = docker_pull_image(&image, options.log_path.as_ref());
        if !pull_success {
            return IsolationResult {
                success: false,
                message: format!("Failed to pull Docker image: {}", image),
                exit_code: Some(1),
                ..Default::default()
            };
        }
    }

    let container_name = options
        .session
        .clone()
        .unwrap_or_else(|| generate_session_name(Some("docker")));
    let mut attributed_options = options.clone();
    attributed_options.session = Some(container_name.clone());
    attributed_options.labels =
        crate::isolation_metadata::docker_attribution_labels(options, &container_name);
    let options = &attributed_options;
    let container_existed_before_launch =
        crate::docker_cleanup::read_docker_container_status(&container_name).is_some();
    let cleanup_policy = get_docker_container_cleanup_policy(options);

    // Detect the shell to use in the container
    let shell_to_use = detect_shell_in_environment("docker", options);
    // Use interactive mode (-i) for shells that support it (bash, zsh) so that startup
    // files like .bashrc are sourced, making tools like nvm available in commands.
    let shell_interactive_flag = get_shell_interactive_flag(&shell_to_use);

    // Print the user command (this appears after any virtual commands like docker pull)
    println!(
        "{}",
        crate::output_blocks::create_command_line(&build_display_command(command))
    );
    println!();

    let needs_network_setup = docker_networks(options).len() > 1;
    let (launch_options, env_file) =
        match crate::docker_launch_options::prepare_inline_environment(options) {
            Ok(launch) => launch,
            Err(error) => {
                return IsolationResult {
                    session_name: Some(container_name),
                    message: format!("Could not prepare Docker environment: {error}"),
                    ..Default::default()
                };
            }
        };

    if options.detached {
        let effective_command = if options.keep_alive {
            format!("{}; exec {}", command, shell_to_use)
        } else {
            command.to_string()
        };

        let mut args = vec![if needs_network_setup { "create" } else { "run" }];
        if !needs_network_setup {
            args.push("-d");
        }
        if options.keep_alive {
            // The retained shell needs an open stdin and a terminal after the command exits.
            args.extend(["-i", "-t"]);
        }
        args.extend(["--name", &container_name]);

        if let Some(ref user) = options.user {
            args.push("--user");
            args.push(user);
        }

        let runtime_args = build_docker_runtime_args(&launch_options);
        args.extend(runtime_args.iter().map(String::as_str));

        let (flags, prefix) = options
            .setup
            .as_ref()
            .map(crate::docker_setup::Setup::args)
            .unwrap_or_default();
        args.extend(flags.iter().map(String::as_str));
        args.push(&image);
        args.extend(prefix.iter().map(String::as_str));
        let main_args =
            isolation_shell::docker_shell_args(&effective_command, &shell_to_use, false);
        // A recovery command is selected by a marker that `docker cp` drops
        // into the container before it is started again (issue #176).
        let recovery_args = match options.recovery_command.as_deref() {
            Some(recovery) => crate::execution_recovery::build_recovery_selector_args(
                &main_args,
                &shell_to_use,
                shell_interactive_flag,
                &if options.keep_alive {
                    format!("{}; exec {}", recovery, shell_to_use)
                } else {
                    recovery.to_string()
                },
            ),
            None => main_args,
        };
        let cmd_args = crate::docker_command_handoff::build_command_handoff_args(
            &recovery_args,
            &crate::docker_command_handoff::command_handoff_path(&container_name),
        );
        args.extend(cmd_args.iter().map(String::as_str));

        if is_debug() && options.setup.is_none() {
            eprintln!("[DEBUG] Running: docker {:?}", args);
            eprintln!("[DEBUG] shell: {}", shell_to_use);
        }

        let mut launch = Command::new(crate::docker_cleanup::docker_command());
        crate::docker_launch_options::set_client_environment(&mut launch, &launch_options.env);
        let output = isolation_shell::capture_isolation_client(
            launch.args(&args),
            options.use_command_stream,
        );
        drop(env_file);
        match output {
            Ok(output) if output.code == 0 => {
                let container_id = if let Some(setup) = &options.setup {
                    let Some(id) = setup.container_id() else {
                        return IsolationResult {
                            message: "Docker did not publish a container ID".into(),
                            ..Default::default()
                        };
                    };
                    id
                } else {
                    output.stdout.trim().to_owned()
                };
                let target = if options.setup.is_some() {
                    &container_id
                } else {
                    &container_name
                };

                if needs_network_setup {
                    let setup_result = connect_and_start(target, options);
                    if let Err(error) = setup_result {
                        if !container_existed_before_launch {
                            remove_docker_container(target, options.log_path.as_ref());
                        }
                        return IsolationResult {
                            success: false,
                            session_name: Some(container_name),
                            message: format!("Failed to start docker container: {}", error),
                            ..Default::default()
                        };
                    }
                }

                if !options.defer_completion_watcher {
                    let _ = start_detached_docker_completion_watcher_with(
                        target,
                        cleanup_policy,
                        options.log_path.as_ref(),
                        options.execution_id.as_deref(),
                        &DockerWatcherOptions {
                            since: None,
                            recover_on_kill: options.on_kill_resume.is_some(),
                            attempt_number: None,
                            deadline: options.timeout_ms.map(|ms| (ms, options.stop_timeout)),
                        },
                        Some(&container_id),
                        1,
                    );
                }

                if options.execution_id.is_none() {
                    crate::cpu_penalty_monitor::spawn_standalone(&container_name, options);
                }
                let mut message = if options.setup.is_some() {
                    format!("Detached Docker setup launched: {container_name}")
                } else {
                    format!("Command started in detached docker container: {container_name}")
                };
                message.push_str(&format!(
                    "\nContainer ID: {}",
                    &container_id[..12.min(container_id.len())]
                ));
                if options.keep_alive {
                    message.push_str("\nContainer will stay alive after command completes.");
                } else {
                    message
                        .push_str("\nContainer will exit automatically after command completes.");
                }
                append_docker_container_cleanup_policy_message(
                    &mut message,
                    &container_name,
                    cleanup_policy,
                );
                message.push_str(&format!(
                    "\nAttach with: $ --attach {} (or docker attach {})",
                    container_name, container_name
                ));
                message.push_str(&format!("\nView logs: docker logs {}", container_name));
                if let Some(log_path) = options.log_path.as_ref() {
                    message.push_str(&format!("\nLive log: {}", log_path.display()));
                }

                IsolationResult {
                    success: true,
                    session_name: Some(container_name),
                    container_id: Some(container_id),
                    message,
                    ..Default::default()
                }
            }
            Ok(output) => {
                let stderr = if options.setup.is_some() {
                    "Docker setup launch failed".to_string()
                } else {
                    output.stderr.to_string()
                };
                if options.setup.is_none()
                    && !container_existed_before_launch
                    && crate::docker_cleanup::read_docker_container_status(&container_name)
                        .as_deref()
                        == Some("created")
                {
                    remove_docker_container(&container_name, options.log_path.as_ref());
                }
                IsolationResult {
                    success: false,
                    session_name: Some(container_name),
                    message: format!("Failed to start docker container: {}", stderr),
                    ..Default::default()
                }
            }
            Err(e) => IsolationResult {
                success: false,
                session_name: Some(container_name),
                message: format!("Failed to run docker: {}", e),
                ..Default::default()
            },
        }
    } else {
        // Attached mode. Obtain the immutable ID before arming a deadline.
        let needs_create =
            needs_network_setup || options.timeout_ms.is_some() || env_file.is_some();
        let mut args = vec![if needs_create { "create" } else { "run" }];
        args.push(if has_tty() { "-it" } else { "-i" });
        args.extend(["--name", &container_name]);

        if let Some(ref user) = options.user {
            args.push("--user");
            args.push(user);
        }

        let runtime_args = build_docker_runtime_args(&launch_options);
        args.extend(runtime_args.iter().map(String::as_str));

        if is_debug() {
            eprintln!("[DEBUG] shell: {}", shell_to_use);
        }

        args.push(&image);
        let attached_args = isolation_shell::docker_shell_args(command, &shell_to_use, true);
        args.extend(attached_args.iter().map(String::as_str));

        let mut created_id = None;
        if needs_create {
            match create_and_connect(&args, &container_name, &launch_options) {
                Ok(id) => created_id = Some(id),
                Err(error) => {
                    if !container_existed_before_launch {
                        remove_docker_container(&container_name, options.log_path.as_ref());
                    }
                    return IsolationResult {
                        success: false,
                        session_name: Some(container_name),
                        message: format!("Failed to start docker container: {}", error),
                        ..Default::default()
                    };
                }
            }
        }

        drop(env_file);
        let start_args = ["start", "-a", "-i", &container_name];
        let diagnostics =
            crate::attached_diagnostics::AttachedDiagnostics::start(&container_name, options);
        let child = if needs_create {
            spawn_attached_docker(&start_args, options.log_path.as_ref(), &[])
        } else {
            spawn_attached_docker(&args, options.log_path.as_ref(), &launch_options.env)
        };

        let deadline = created_id.zip(options.timeout_ms).map(|(id, ms)| {
            crate::execution_deadline::AttachedDeadline::start(id, ms, options.stop_timeout)
        });
        let result = child.map(|child| child.wait());
        let timed_out = deadline.is_some_and(|deadline| deadline.finish());
        match result {
            Ok(Ok(s)) => {
                let diagnostic_facts =
                    diagnostics.finish(&container_name, options.log_path.as_ref());
                let exit_code = s.code().unwrap_or(1);
                let mut message = format!(
                    "Docker container \"{}\" exited with code {}",
                    container_name, exit_code
                );
                if timed_out {
                    message.push_str(&format!(
                        " after exceeding the {}s deadline",
                        crate::execution_deadline::seconds(options.timeout_ms.unwrap())
                    ));
                }
                let container_removed = append_attached_docker_cleanup_message(
                    &mut message,
                    &container_name,
                    cleanup_policy,
                    exit_code,
                    options.log_path.as_ref(),
                    container_existed_before_launch,
                );

                IsolationResult {
                    diagnostics: Some(diagnostic_facts),
                    success: s.success(),
                    session_name: Some(container_name.clone()),
                    message,
                    exit_code: Some(exit_code),
                    container_removed,
                    timed_out,
                    ..Default::default()
                }
            }
            Ok(Err(e)) => {
                diagnostics.finish(&container_name, options.log_path.as_ref());
                IsolationResult {
                    success: false,
                    session_name: Some(container_name),
                    message: format!("Failed to wait for docker: {}", e),
                    ..Default::default()
                }
            }
            Err(e) => {
                diagnostics.finish(&container_name, options.log_path.as_ref());
                IsolationResult {
                    success: false,
                    session_name: Some(container_name),
                    message: format!("Failed to start docker: {}", e),
                    ..Default::default()
                }
            }
        }
    }
}
