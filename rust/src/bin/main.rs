//! start-command CLI
//!
//! A command-line tool for executing commands with:
//! - Natural language command aliases (via substitutions.lino)
//! - Process isolation (screen, tmux, docker, ssh)
//! - User isolation (run as separate user)
//! - Automatic failure reporting (GitHub issues)

use std::env;
use std::io::{self, IsTerminal};
use std::path::{Path, PathBuf};
use std::process::{self, Command, ExitStatus};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

// Non-panicking print macros: a closed stdout pipe must not abort (issue #222)
use start_command::{
    append_log_file,
    args_parser::{
        generate_session_name, generate_uuid, get_effective_mode, has_isolation, parse_args,
    },
    build_display_command, build_isolation_options_map, clear_current_execution, command_name,
    create_finish_block, create_log_footer, create_log_header, create_log_path_for_execution,
    create_start_block,
    detached_finalize::{
        reconcile_finalized_record, run_internal_finalize, INTERNAL_FINALIZE_FLAG,
    },
    docker_runtime_status_lines_for_options,
    execution_recovery::{run_internal_recover, INTERNAL_RECOVER_FLAG},
    execution_store::{
        ExecutionRecord, ExecutionRecordOptions, ExecutionStore, ExecutionStoreOptions,
    },
    failure_handler::{handle_failure, Config as FailureConfig},
    formal_ai_cli::{request_text, run_formal_ai_cli, CliOptions},
    get_timestamp,
    isolation::{nested_isolation_command, run_as_isolated_user, run_isolated, IsolationOptions},
    launch_identity::{
        apply_launch, claim_launch, direct_execution_env, isolated_user_command, prepare_launch,
        write_launch_log, ClaimError, LaunchPlan,
    },
    output_blocks::{FinishBlockOptions, StartBlockOptions},
    query_commands::dispatch_query_command,
    set_current_execution, setup_signal_handlers,
    shadow_cli::{finish_shadow, start_shadow},
    substitution::{process_command, ProcessOptions},
    usage::print_usage,
    user_manager::{
        create_isolated_user, delete_user, get_current_user_groups, has_sudo_access,
        CreateIsolatedUserOptions, DeleteUserOptions,
    },
    version_info::print_version,
    LogHeaderParams,
};
use start_command::{eprintln, println};

/// Configuration from environment variables
struct Config {
    /// Disable automatic issue creation
    disable_auto_issue: bool,
    /// Disable log upload
    disable_log_upload: bool,
    /// Verbose mode
    verbose: bool,
    /// Disable substitutions/aliases
    disable_substitutions: bool,
    /// Custom substitutions file path
    substitutions_path: Option<String>,
    /// Use command-stream library for execution
    use_command_stream: bool,
    /// Disable execution tracking
    disable_tracking: bool,
    /// Custom app folder for execution tracking
    app_folder: Option<String>,
}

impl Config {
    fn from_env() -> Self {
        // Default app folder to ~/.start-command
        let default_app_folder =
            dirs::home_dir().map(|h| h.join(".start-command").to_string_lossy().to_string());

        Self {
            disable_auto_issue: env_bool("START_DISABLE_AUTO_ISSUE"),
            disable_log_upload: env_bool("START_DISABLE_LOG_UPLOAD"),
            verbose: env_bool("START_VERBOSE"),
            disable_substitutions: env_bool("START_DISABLE_SUBSTITUTIONS"),
            substitutions_path: env::var("START_SUBSTITUTIONS_PATH").ok(),
            use_command_stream: env_bool("START_USE_COMMAND_STREAM"),
            disable_tracking: env_bool("START_DISABLE_TRACKING"),
            app_folder: env::var("START_APP_FOLDER").ok().or(default_app_folder),
        }
    }

    /// Create an execution store based on config
    fn create_execution_store(&self) -> Option<ExecutionStore> {
        if self.disable_tracking {
            return None;
        }

        let options = ExecutionStoreOptions {
            verbose: self.verbose,
            app_folder: self.app_folder.as_ref().map(PathBuf::from),
            ..ExecutionStoreOptions::default()
        };

        Some(ExecutionStore::with_options(options))
    }
}

fn env_bool(name: &str) -> bool {
    env::var(name).is_ok_and(|v| v == "1" || v == "true")
}

fn main() {
    use start_command::interactive_terminal::{multiplexer_client, MULTIPLEXER_CLIENT_FLAG};
    let mut raw_args = env::args_os().skip(1);
    if raw_args.next().as_deref() == Some(MULTIPLEXER_CLIENT_FLAG.as_ref()) {
        process::exit(multiplexer_client(raw_args));
    }
    // Set up signal handlers for graceful cleanup on interruption
    setup_signal_handlers();

    let config = Config::from_env();
    let args: Vec<String> = env::args().skip(1).collect();
    if args.first().is_some_and(|s| s == "__start-cpu-monitor") {
        start_command::cpu_penalty_monitor::main(&args[1..]);
        return;
    }
    if args.first().is_some_and(|s| s == "__start-exit-evidence") {
        start_command::exit_evidence::main(&args[1..]);
        return;
    }
    if args.first().map(String::as_str)
        == Some(start_command::detached_output::INTERNAL_OUTPUT_FLAG)
    {
        start_command::detached_output::run_internal_output(&args[1..]);
        return;
    }

    // The detached docker completion watcher re-invokes this binary to write
    // the terminal state back into the store once the container is gone (issue
    // #170.1). Handled before `parse_args` because it is an internal protocol,
    // not part of the CLI surface, and it must never print anything.
    if args.first().map(String::as_str) == Some(INTERNAL_FINALIZE_FLAG) {
        run_internal_finalize(&args[1..]);
        return;
    }
    if args.first().map(String::as_str)
        == Some(start_command::detached_finalize::INTERNAL_KEPT_REASON)
    {
        start_command::detached_finalize::print_kept_reason(&args[1..]);
        return;
    }
    if args.first().map(String::as_str)
        == Some(start_command::execution_deadline::INTERNAL_FINALIZE_TIMED_SESSION)
    {
        start_command::execution_deadline::finalize_timed_session(&args[1..]);
        return;
    }

    // The same watcher hands a killed main process to the launch-time
    // recovery first (issue #176); its exit code tells it whether the
    // container was resumed.
    if args.first().map(String::as_str) == Some(INTERNAL_RECOVER_FLAG) {
        std::process::exit(run_internal_recover(&args[1..]));
    }

    // Handle --version flag
    let has_version_flag = !args.is_empty() && (args[0] == "--version" || args[0] == "-v");
    let has_verbose_with_version =
        has_version_flag && args.iter().any(|a| a == "--verbose" || a == "--debug");

    let version_related_args = ["--version", "-v", "--", "--verbose", "--debug"];
    let is_version_only = has_version_flag
        && args
            .iter()
            .all(|a| version_related_args.contains(&a.as_str()) || *a == args[0]);

    if has_version_flag && is_version_only {
        print_version(has_verbose_with_version || config.verbose);
        process::exit(0);
    }

    if args.is_empty() {
        print_usage();
        process::exit(0);
    }

    // Parse wrapper options and command
    let parsed = match parse_args(&args) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("Error: {}", e);
            process::exit(1);
        }
    };

    let mut wrapper_options = parsed.wrapper_options;
    if wrapper_options.help {
        print_usage();
        process::exit(0);
    }
    let parsed_command = parsed.command.clone();

    // Options that address an existing execution never start a new one.
    let query_store = config.create_execution_store();
    if let Some(exit_code) =
        dispatch_query_command(&wrapper_options, query_store.as_ref(), &parsed_command)
    {
        process::exit(exit_code);
    }
    drop(query_store);

    // Generate session ID if not provided (auto-generate UUID)
    let session_id = wrapper_options
        .session_id
        .clone()
        .unwrap_or_else(generate_uuid);
    // An explicit --session-id must not overwrite a tracked execution (#229).
    let launch_store = config.create_execution_store();
    let backend = wrapper_options.isolated.as_deref().unwrap_or("direct");
    let mut launch = match prepare_launch(
        launch_store.as_ref(),
        &wrapper_options,
        &session_id,
        create_log_path_for_execution(backend, &session_id),
    ) {
        Ok(launch) => launch,
        Err(error) => {
            eprintln!("Error: {}", error);
            process::exit(1);
        }
    };
    if launch.nested {
        launch.log_path = create_log_path_for_execution(backend, &generate_uuid());
    }
    let shared_store = launch.nested
        && launch_store
            .as_ref()
            .and_then(|store| store.get(&session_id))
            .is_some_and(|record| record.uuid == session_id);
    let launch_store = launch_store.filter(|_| !shared_store);
    if wrapper_options.isolated.as_deref() == Some("docker") {
        if let Err(error) = start_command::docker_resource_options::prepare(&mut wrapper_options) {
            eprintln!("Error: {}", error);
            process::exit(1);
        }
    }

    // Check if no command was provided
    if parsed_command.is_empty() {
        eprintln!("Error: No command provided");
        print_usage();
        process::exit(1);
    }

    let shadow = start_shadow(wrapper_options.shadow, launch.nested, &parsed.raw_command);

    // A --use-formal-ai request bypasses shell execution and substitutions.
    if wrapper_options.use_formal_ai {
        let cwd = env::current_dir().unwrap_or_default();
        let store = config.create_execution_store();
        let get_env = |name: &str| env::var(name).ok();
        let exit_code = run_formal_ai_cli(&CliOptions {
            request: &request_text(&parsed.raw_command),
            session_id: &session_id,
            launch: &launch,
            store: store.as_ref(),
            verbose: config.verbose,
            cwd: &cwd,
            get_env: &get_env,
        });
        finish_shadow(shadow);
        process::exit(exit_code);
    }

    // Process through substitution engine (unless disabled)
    let mut command = parsed_command.clone();
    let mut substitution_result = None;

    if !config.disable_substitutions {
        let result = process_command(
            &parsed_command,
            &ProcessOptions {
                custom_lino_path: config.substitutions_path.clone(),
                verbose: config.verbose,
            },
        );

        if result.matched {
            command = result.command.clone();
            if config.verbose {
                println!("[Substitution] \"{}\" -> \"{}\"", parsed_command, command);
                println!();
            }
            substitution_result = Some(result);
        }
    }

    // Determine if we should use command-stream
    let use_command_stream = wrapper_options.use_command_stream || config.use_command_stream;

    // Main execution
    let exit_code = if has_isolation(&wrapper_options) || wrapper_options.user {
        run_with_isolation(
            &config,
            &wrapper_options,
            &command,
            &session_id,
            &launch,
            launch_store,
            (&parsed.next_isolation_args, &parsed.nested_docker_env),
        )
    } else {
        run_direct(
            &config,
            &command,
            &parsed_command,
            substitution_result.as_ref(),
            &session_id,
            &launch,
            use_command_stream,
        )
    };
    finish_shadow(shadow);
    process::exit(exit_code);
}

/// Run command with isolation
fn run_with_isolation(
    config: &Config,
    wrapper_options: &start_command::WrapperOptions,
    command: &str,
    session_id: &str,
    launch: &LaunchPlan,
    execution_store: Option<ExecutionStore>,
    (nested_args, nested_docker_env): (&[String], &[String]),
) -> i32 {
    let mut launch_options;
    let wrapper_options = if wrapper_options.docker_launch.env_files.is_empty() {
        wrapper_options
    } else {
        launch_options = wrapper_options.clone();
        for path in &mut launch_options.docker_launch.env_files {
            if let Ok(absolute) = std::path::absolute(&*path) {
                *path = absolute.to_string_lossy().into();
            }
        }
        &launch_options
    };
    let environment = wrapper_options.isolated.as_deref();
    let use_command_stream = wrapper_options.use_command_stream || config.use_command_stream;
    let mode = get_effective_mode(wrapper_options);
    let start_time = get_timestamp();
    let start_instant = std::time::Instant::now();

    // Docker image is now set in validate_options (defaults to OS-matched image)
    let effective_image = wrapper_options.image.clone();
    let log_file_path = launch.log_path.clone();
    let session_name = wrapper_options
        .session
        .clone()
        .unwrap_or_else(|| generate_session_name(Some(environment.unwrap_or("start"))));
    let mut extra_lines: Vec<String> = Vec::new();
    let mut created_user: Option<String> = None;

    if wrapper_options.user {
        // Check for sudo access
        if !has_sudo_access() {
            eprintln!("Error: --isolated-user requires sudo access without password.");
            eprintln!("Configure NOPASSWD in sudoers or run with appropriate permissions.");
            return 1;
        }

        // Get current user groups
        let current_groups = get_current_user_groups();
        let important_groups: Vec<&str> = ["sudo", "docker", "wheel", "admin"]
            .iter()
            .copied()
            .filter(|g| current_groups.iter().any(|cg| cg == *g))
            .collect();

        extra_lines.push("[User Isolation] Creating new user...".to_string());
        if !important_groups.is_empty() {
            extra_lines.push(format!(
                "[User Isolation] Inheriting groups: {}",
                important_groups.join(", ")
            ));
        }

        // Create the isolated user
        let user_result = create_isolated_user(
            wrapper_options.user_name.as_deref(),
            &CreateIsolatedUserOptions::default(),
        );

        if !user_result.success {
            eprintln!(
                "Error: Failed to create isolated user: {}",
                user_result.message
            );
            return 1;
        }

        let username = user_result.username.unwrap();
        extra_lines.push(format!("[User Isolation] Created user: {}", username));
        if let Some(groups) = &user_result.groups {
            if !groups.is_empty() {
                extra_lines.push(format!(
                    "[User Isolation] User groups: {}",
                    groups.join(", ")
                ));
            }
        }
        if wrapper_options.keep_user {
            extra_lines.push("[User Isolation] User will be kept after completion".to_string());
        }

        created_user = Some(username);
    }

    // Add isolation info to extra lines (session name for reconnecting, see issue #67)
    if let Some(env) = environment {
        extra_lines.push(format!("[Isolation] Environment: {}, Mode: {}", env, mode));
        extra_lines.push(format!("[Isolation] Session: {}", session_name));
    }
    if let Some(ref image) = effective_image {
        extra_lines.push(format!("[Isolation] Image: {}", image));
    }
    extra_lines.extend(docker_runtime_status_lines_for_options(wrapper_options));
    if let Some(ref endpoint) = wrapper_options.endpoint {
        extra_lines.push(format!("[Isolation] Endpoint: {}", endpoint));
    }
    if let Some(ref user) = created_user {
        extra_lines.push(format!("[Isolation] User: {} (isolated)", user));
    }

    // Print start block with session ID and isolation info
    // For Docker isolation, defer the command display since virtual commands may be shown first
    let is_docker_isolation = environment == Some("docker");
    let extra_lines_refs: Vec<&str> = extra_lines.iter().map(|s| s.as_str()).collect();
    println!(
        "{}",
        create_start_block(&StartBlockOptions {
            session_id,
            timestamp: &start_time,
            command: &build_display_command(command),
            extra_lines: if extra_lines.is_empty() {
                None
            } else {
                Some(extra_lines_refs)
            },
            style: None,
            width: None,
            defer_command: is_docker_isolation,
        })
    );
    // Only print empty line when not deferring command (docker isolation handles its own spacing)
    if !is_docker_isolation {
        println!();
    }

    // Create log header
    let mut log_content = create_log_header(&LogHeaderParams {
        command: command.to_string(),
        environment: environment.unwrap_or("direct").to_string(),
        mode: mode.to_string(),
        session_name: session_name.clone(),
        image: effective_image.clone(),
        user: created_user.clone(),
        start_time: start_time.clone(),
    });

    // Create execution tracking record with isolation options
    let mut opts_map = build_isolation_options_map(
        environment,
        mode,
        &session_name,
        effective_image.as_deref(),
        wrapper_options,
        created_user.as_deref(),
    );
    if use_command_stream {
        opts_map.insert("useCommandStream".into(), true.into());
    }
    let mut execution_record = ExecutionRecord::with_options(ExecutionRecordOptions {
        uuid: Some(session_id.to_string()),
        command: command.to_string(),
        log_path: Some(log_file_path.to_string_lossy().to_string()),
        pid: Some(process::id()),
        options: Some(opts_map),
        ..Default::default()
    });
    apply_launch(&mut execution_record, launch);
    if let Some(ref store) = execution_store {
        start_command::launch_owner::mark_launch(&mut execution_record);
        match claim_launch(store, &execution_record, launch) {
            Err(ClaimError::Refused(e)) => {
                eprintln!("Error: {}", e);
                return 1;
            }
            Err(ClaimError::Store(e)) => {
                eprintln!(
                    "{}",
                    serde_json::json!({"code": "LAUNCH_RESERVATION_FAILED", "uuid": execution_record.uuid, "containerName": session_name, "error": e})
                );
                return 1;
            }
            Ok(()) => {
                if config.verbose {
                    println!("[ExecutionStore] Execution ID: {}", execution_record.uuid);
                }
                set_current_execution(execution_record.clone(), store.clone());
            }
        }
    }
    log_content = log_content.replacen(
        "=== Start Command Log ===\n",
        &format!(
            "=== Start Command Log ===\nExecution ID: {}\n",
            execution_record.uuid
        ),
        1,
    );
    let tracked = execution_store.as_ref().map(|_| &execution_record);
    write_launch_log(&log_file_path, &log_content, launch, tracked);

    let result = if let Some(env) = environment {
        // Run in isolation backend
        let options = IsolationOptions {
            session: Some(session_name.clone()),
            image: effective_image.clone(),
            volumes: wrapper_options.volumes.clone(),
            mounts: wrapper_options.mounts.clone(),
            env: if env == "docker" {
                wrapper_options.env.clone()
            } else {
                nested_docker_env.to_vec()
            },
            docker_launch: wrapper_options.docker_launch.clone(),
            labels: wrapper_options.labels.clone(),
            uuid: Some(session_id.to_string()),
            root_session: None,
            resume_count: 0,
            privileged: wrapper_options.privileged,
            init: wrapper_options.init.unwrap_or(false),
            stop_timeout: wrapper_options.stop_timeout,
            timeout_ms: wrapper_options.timeout_ms,
            network: wrapper_options.network.clone(),
            networks: wrapper_options.networks.clone(),
            network_aliases: wrapper_options.network_aliases.clone(),
            resource_limits: wrapper_options.resource_limits.clone(),
            cpu_penalty_config: wrapper_options.cpu_penalty_config.clone(),
            on_kill_resume: wrapper_options.on_kill_resume,
            recovery_command: wrapper_options.recovery_command.clone(),
            endpoint: wrapper_options.endpoint.clone(),
            detached: mode == "detached",
            use_command_stream,
            multiplexer_launcher: if use_command_stream {
                env::current_exe().ok()
            } else {
                None
            },
            user: created_user.clone(),
            keep_alive: wrapper_options.keep_alive,
            auto_remove_docker_container: wrapper_options.auto_remove_docker_container,
            always_cleanup_container: wrapper_options.always_cleanup_container,
            keep_container: wrapper_options.keep_container,
            keep_container_on_fail: wrapper_options.keep_container_on_fail,
            shell: wrapper_options.shell.clone(),
            log_path: Some(log_file_path.clone()),
            // A detached backend outlives this process, so its completion
            // watcher is the only thing that can mark the record terminal
            // (issue #170.1).
            execution_id: execution_store
                .as_ref()
                .map(|_| execution_record.uuid.clone()),
            defer_completion_watcher: false,
            attempt_number: launch.attempt_number,
        };
        let nested = nested_isolation_command(command, session_id, nested_args, use_command_stream);
        run_isolated(env, &nested, &options)
    } else if let Some(ref user) = created_user {
        // Run directly as the created user; sudo resets the environment.
        run_as_isolated_user(&isolated_user_command(command, session_id, launch), user)
    } else {
        // This shouldn't happen
        start_command::IsolationResult {
            success: false,
            message: "No isolation configuration provided".to_string(),
            ..Default::default()
        }
    };

    // Get exit code
    let exit_code = result
        .exit_code
        .unwrap_or(if result.success { 0 } else { 1 });
    let end_time = get_timestamp();

    if mode == "detached" && result.success {
        append_log_file(&log_file_path, &format!("{}\n", result.message));
    } else {
        append_log_file(&log_file_path, &format!("{}\n", result.message));
        append_log_file(&log_file_path, &create_log_footer(&end_time, exit_code));
    }

    // A successfully detached launch remains executing until the backend finishes.
    if let Some(ref store) = execution_store {
        execution_record
            .options
            .insert("launchPending".into(), serde_json::json!(false));
        if let Some(facts) = &result.diagnostics {
            execution_record.cgroup_memory = facts.memory;
            execution_record
                .options
                .insert("exitEvidence".into(), facts.evidence.clone());
        }
        if let Some(container_id) = result.container_id.clone() {
            execution_record.options.insert(
                "containerId".to_string(),
                serde_json::Value::String(container_id),
            );
        }
        if mode != "detached" || !result.success {
            execution_record.complete(exit_code);
            if result.timed_out {
                execution_record.status = start_command::execution_store::ExecutionStatus::TimedOut;
            }
        }
        if result.container_removed {
            // The cleanup policy removed the container (issue #225).
            start_command::container_removal::mark_container_removed(&mut execution_record, None);
        }
        // A container that exits immediately can be finalized by the detached
        // watcher before this save runs; the terminal record must win over the
        // in-memory `executing` copy (issue #170.1).
        let record_to_save = if mode == "detached" {
            reconcile_finalized_record(store, &execution_record)
        } else {
            execution_record.clone()
        };
        if let Err(e) = store.save(&record_to_save) {
            if environment == Some("docker") && mode == "detached" && result.success {
                use start_command::execution_control::CommandRunner;
                let stop = start_command::execution_control::SystemCommandRunner.run(
                    &start_command::docker_command().to_string_lossy(),
                    &["stop".into(), session_name.clone()],
                );
                if stop.success {
                    execution_record.complete(-1);
                    let _ = store.save(&execution_record);
                }
                eprintln!(
                    "{}",
                    serde_json::json!({"code":"LAUNCH_PERSISTENCE_FAILED", "uuid":execution_record.uuid, "containerName":session_name, "running":!stop.success, "error":e})
                );
                clear_current_execution();
                return 1;
            }
            eprintln!("[ExecutionStore] Failed to update record: {}", e);
        }
        clear_current_execution();
    }

    // Cleanup: delete the created user if we created one (unless --keep-user)
    // This output goes to stdout but NOT inside the boxes - it's operational info
    if let Some(ref user) = created_user {
        if !wrapper_options.keep_user {
            println!("[User Isolation] Cleaning up user: {}", user);
            let delete_result = delete_user(user, &DeleteUserOptions { remove_home: true });
            if delete_result.success {
                println!("[User Isolation] User deleted successfully");
            } else {
                println!("[User Isolation] Warning: {}", delete_result.message);
            }
            println!();
        } else {
            println!(
                "[User Isolation] Keeping user: {} (use 'sudo userdel -r {}' to delete)",
                user, user
            );
            println!();
        }
    }

    // Print finish block with result message inside
    // Add empty line before finish block for visual separation
    println!();
    let duration_ms = start_instant.elapsed().as_secs_f64() * 1000.0;
    // Convert extra_lines to &str references for the finish block
    let extra_lines_refs: Vec<&str> = extra_lines.iter().map(|s| s.as_str()).collect();
    println!(
        "{}",
        create_finish_block(&FinishBlockOptions {
            session_id,
            timestamp: &end_time,
            exit_code,
            log_path: &log_file_path.to_string_lossy(),
            duration_ms: Some(duration_ms),
            result_message: Some(&result.message),
            extra_lines: Some(extra_lines_refs),
            style: None,
            width: None,
        })
    );

    exit_code
}

/// Run command directly (without isolation)
fn run_direct(
    config: &Config,
    command: &str,
    parsed_command: &str,
    substitution_result: Option<&start_command::SubstitutionResult>,
    session_id: &str,
    launch: &LaunchPlan,
    use_command_stream: bool,
) -> i32 {
    let start_time = get_timestamp();
    let start_instant = std::time::Instant::now();
    let interactive = start_command::interactive_terminal::available();
    let use_command_stream =
        use_command_stream && !(io::stdin().is_terminal() && io::stdout().is_terminal());

    // Determine display command (show substitution if applied)
    let display_command = if let Some(sub) = substitution_result {
        if sub.matched {
            format!(
                "{} -> {}",
                build_display_command(parsed_command),
                build_display_command(command)
            )
        } else {
            build_display_command(command)
        }
    } else {
        build_display_command(command)
    };

    // Print start block with session ID (no extra lines for direct execution)
    println!(
        "{}",
        create_start_block(&StartBlockOptions {
            session_id,
            timestamp: &start_time,
            command: &display_command,
            extra_lines: None,
            style: None,
            width: None,
            defer_command: false,
        })
    );
    println!();
    if use_command_stream {
        println!("[command-stream] Using command-stream library");
        println!();
    }
    let command_name = command_name(command);
    let command_name = command_name.as_str();

    // Determine shell
    let is_windows = cfg!(windows);
    let shell = if is_windows {
        "powershell.exe".to_string()
    } else {
        env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string())
    };
    let shell_args: Vec<&str> = if is_windows {
        vec!["-Command", command]
    } else {
        vec!["-c", command]
    };

    let log_file_path = launch.log_path.clone();

    let mut log_content = String::new();

    // Create execution tracking record with provided session ID
    let execution_store = config.create_execution_store();
    let mut execution_record = ExecutionRecord::with_options(ExecutionRecordOptions {
        uuid: Some(session_id.to_string()),
        command: command.to_string(),
        log_path: Some(log_file_path.to_string_lossy().to_string()),
        pid: Some(process::id()),
        ..Default::default()
    });
    if use_command_stream {
        execution_record.options.insert(
            "executionMode".to_string(),
            serde_json::Value::String("command-stream".to_string()),
        );
    }
    apply_launch(&mut execution_record, launch);

    // Save initial execution record and set up signal cleanup
    if let Some(ref store) = execution_store {
        if let Err(e) = claim_launch(store, &execution_record, launch) {
            let e = match e {
                ClaimError::Refused(message) => {
                    eprintln!("Error: {}", message);
                    return 1;
                }
                ClaimError::Store(message) => message,
            };
            if config.verbose {
                eprintln!(
                    "[ExecutionStore] Warning: Failed to save initial record: {}",
                    e
                );
            }
        } else {
            if config.verbose {
                println!("[ExecutionStore] Execution ID: {}", execution_record.uuid);
            }
            // Set up global state for signal cleanup
            // Clone the store since we need to pass it to the signal handler
            set_current_execution(execution_record.clone(), store.clone());
        }
    }

    // Log header
    log_content.push_str("=== Start Command Log ===\n");
    log_content.push_str(&format!("Timestamp: {}\n", start_time));
    if let Some(sub) = substitution_result {
        if sub.matched {
            log_content.push_str(&format!("Original Input: {}\n", parsed_command));
            log_content.push_str(&format!("Substituted Command: {}\n", command));
            if let Some(ref rule) = sub.rule {
                log_content.push_str(&format!("Pattern Matched: {}\n", rule.pattern));
            }
        }
    } else {
        log_content.push_str(&format!("Command: {}\n", command));
    }
    log_content.push_str(&format!("Shell: {}\n", shell));
    if use_command_stream {
        log_content.push_str("Execution Mode: command-stream\n");
    }
    log_content.push_str(&format!("Platform: {}\n", std::env::consts::OS));
    log_content.push_str(&format!(
        "Working Directory: {}\n",
        env::current_dir().unwrap_or_default().display()
    ));
    log_content.push_str(&format!("{}\n\n", "=".repeat(50)));
    let tracked = execution_store.as_ref().map(|_| &execution_record);
    write_launch_log(&log_file_path, &log_content, launch, tracked);
    let execution_env = direct_execution_env(session_id, launch);
    let status = if use_command_stream {
        run_command_stream(&shell, shell_args, execution_env, &log_file_path)
    } else {
        let mut child = Command::new(&shell);
        child.args(&shell_args).envs(execution_env);
        if interactive {
            start_command::interactive_terminal::run(&mut child, Some(&log_file_path), None)
        } else {
            start_command::isolation::isolation_log::run_logged(&mut child, &log_file_path)
        }
    };
    let exit_code = match status {
        Ok(status) => start_command::exit_reason::child_status_code(status),
        Err(error) => {
            let message = format!("Error executing command: {}", error);
            eprintln!("\n{}", message);
            append_log_file(&log_file_path, &format!("\n{}\n", message));
            1
        }
    };
    let end_time = get_timestamp();

    append_log_file(
        &log_file_path,
        &format!(
            "\n{}\nFinished: {}\nExit Code: {}\n",
            "=".repeat(50),
            end_time,
            exit_code
        ),
    );

    // Print finish block (no result_message for direct execution)
    let duration_ms = start_instant.elapsed().as_secs_f64() * 1000.0;
    println!();
    println!(
        "{}",
        create_finish_block(&FinishBlockOptions {
            session_id,
            timestamp: &end_time,
            exit_code,
            log_path: &log_file_path.to_string_lossy(),
            duration_ms: Some(duration_ms),
            result_message: None,
            extra_lines: None,
            style: None,
            width: None,
        })
    );

    // Update execution record with completion status
    if let Some(ref store) = execution_store {
        execution_record.complete(exit_code);
        if let Err(e) = store.save(&execution_record) {
            if config.verbose {
                eprintln!(
                    "[ExecutionStore] Warning: Failed to save completion record: {}",
                    e
                );
            }
        }
        // Clear the global signal cleanup state since we handled completion normally
        clear_current_execution();
    }

    // If command failed, try to auto-report
    if exit_code != 0 {
        handle_failure(
            &FailureConfig {
                disable_auto_issue: config.disable_auto_issue,
                disable_log_upload: config.disable_log_upload,
                verbose: config.verbose,
            },
            command_name,
            command,
            exit_code,
            &log_file_path.to_string_lossy(),
        );
    }

    exit_code
}

fn run_command_stream(
    shell: &str,
    shell_args: Vec<&str>,
    env: start_command::execution_env::ExecutionEnv,
    log_path: &Path,
) -> io::Result<ExitStatus> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .build()?;
    runtime.block_on(async {
        // Request pipes from command-stream while Start owns the output relay
        // and keeps the child's native exit status and foreground process group.
        let options = command_stream::RunOptions {
            mirror: false,
            capture: true,
            env: Some(env.into_iter().collect()),
            interactive: true,
            trace: false,
            ..Default::default()
        };
        let mut runner = command_stream::ProcessRunner::from_argv(shell, shell_args, options);
        runner.start().await.map_err(io::Error::other)?;
        let mut process = runner
            .child()
            .ok_or_else(|| io::Error::other("command-stream did not start a child"))?;
        let child = process.native_mut();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let (status, (), ()) = tokio::join!(
            child.wait(),
            relay_command_stream_output(stdout, tokio::io::stdout(), log_path),
            relay_command_stream_output(stderr, tokio::io::stderr(), log_path),
        );
        status
    })
}

async fn relay_command_stream_output(
    pipe: Option<impl AsyncRead + Unpin>,
    mut terminal: impl AsyncWrite + Unpin,
    log_path: &Path,
) {
    let Some(mut pipe) = pipe else { return };
    let mut log = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
        .await
        .ok();
    let mut buffer = [0; 8192];
    while let Ok(size) = pipe.read(&mut buffer).await {
        if size == 0 {
            break;
        }
        let bytes = &buffer[..size];
        let _ = terminal.write_all(bytes).await;
        let _ = terminal.flush().await;
        if let Some(log) = &mut log {
            let _ = log.write_all(bytes).await;
        }
    }
    if let Some(log) = &mut log {
        let _ = log.flush().await;
    }
}
