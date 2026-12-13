//! Argument Parser for start-command wrapper options
//!
//! Supports two syntax patterns:
//! 1. $ [wrapper-options] -- [command-options]
//! 2. $ [wrapper-options] command [command-options]
//!
//! Wrapper Options:
//! --isolated, --isolation, -i <backend> Run in isolated environment (screen, tmux, docker, ssh)
//! --attached, -a                   Run in attached mode (foreground)
//! --detached, -d                   Run in detached mode (background)
//! --session, -s <name>             Session name for isolation
//! --image <image>                  Docker image (optional, defaults to OS-matched image)
//! --volume, -v <host:container[:mode]> Docker bind mount/volume (repeatable, docker only)
//! --mount <mount-spec>             Docker --mount spec (repeatable, docker only)
//! --env, -e <NAME[=VALUE]>         Inherit or set an environment variable (repeatable, Docker only)
//! --privileged                     Run docker container in privileged mode (docker only)
//! --init, --no-init                Run an init process (tini) as PID 1 to reap orphans (docker only; default START_COMMAND_DOCKER_INIT)
//! --network <name>                 Connect docker container to a named network (repeatable, docker only)
//! --network-alias <alias>          Add an alias to the first network (repeatable, docker only)
//! --endpoint <endpoint>            SSH endpoint (required for ssh isolation, e.g., user@host)
//! --isolated-user, -u [username]   Create isolated user with same permissions
//! --keep-user                      Keep isolated user after command completes
//! --keep-alive, -k                 Keep isolation environment alive after command exits
//! --auto-remove-docker-container   Always remove docker container after exit (compatibility alias)
//! --always-cleanup-container       Always remove docker container after exit
//! --keep-container                 Keep docker container filesystem after exit
//! --keep-container-on-fail         Remove successful docker containers, keep failed or OOM-killed ones
//! --shell <shell>                  Shell to use in isolation environments: auto, bash, zsh, sh (default: auto)
//! --status <uuid-or-session-name>  Show status of a tracked execution
//! --list                           List all tracked command executions
//! --upload-log <uuid-or-session>   Upload the stored log for a tracked execution
//! --stop <uuid-or-session-name>    Ask a detached execution to stop gracefully
//! --terminate <uuid-or-session-name> Terminate a detached execution immediately
//! --pause / --unpause <uuid-or-session-name> Freeze / thaw a detached docker execution
//! --list [--running]               Optionally restrict the listing to running executions
//! --attach <uuid-or-session-name>  Attach to a running detached execution
//! --read-only                      With --attach, follow output without sending input
//! --resume <uuid-or-session-name>  Restart a stopped detached execution (optionally `-- <command>`)
//! --resume-all                     Re-attach or reconcile every execution still marked running

use std::env;

use crate::args_parser_queries::{parse_query_option, validate_query_options};
use crate::docker_recovery_options::{
    parse_docker_recovery_option, validate_docker_recovery_options,
};
use crate::isolation::get_default_docker_image;
use crate::sequence_parser::parse_sequence;

/// Valid isolation backends
pub const VALID_BACKENDS: [&str; 4] = ["screen", "tmux", "docker", "ssh"];

/// Valid shell options for --shell
pub const VALID_SHELLS: [&str; 4] = ["auto", "bash", "zsh", "sh"];

/// Valid output formats for query output
pub const VALID_OUTPUT_FORMATS: [&str; 3] = ["links-notation", "json", "text"];

/// UUID v4 regex pattern for validation
const UUID_REGEX: &str = r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";

/// Check if a string is a valid UUID v4
pub fn is_valid_uuid(s: &str) -> bool {
    regex::Regex::new(UUID_REGEX)
        .map(|re| re.is_match(&s.to_lowercase()))
        .unwrap_or(false)
}

/// Generate a UUID v4
pub fn generate_uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Wrapper options parsed from command line
#[derive(Debug, Clone)]
pub struct WrapperOptions {
    /// Isolation backend: screen, tmux, docker, ssh
    pub isolated: Option<String>,
    /// Run in attached mode
    pub attached: bool,
    /// Run in detached mode
    pub detached: bool,
    /// Session name
    pub session: Option<String>,
    /// Session ID (UUID) for tracking - auto-generated if not provided
    pub session_id: Option<String>,
    /// Docker image
    pub image: Option<String>,
    /// Docker bind mounts/volumes (-v/--volume), applied to docker isolation
    pub volumes: Vec<String>,
    /// Docker --mount specs, applied to docker isolation
    pub mounts: Vec<String>,
    /// Docker environment variables (-e/--env, NAME or NAME=VALUE).
    pub env: Vec<String>,
    pub docker_launch: crate::docker_launch_options::DockerLaunchOptions,
    /// Caller attribution for Docker containers.
    pub labels: Vec<String>,
    pub help: bool,
    pub no_sanitize: bool,
    pub remove_original: bool,
    /// Run docker container in privileged mode
    pub privileged: bool,
    /// `docker run --init`; `None` until resolved from START_COMMAND_DOCKER_INIT (issue #244)
    pub init: Option<bool>,
    /// Docker stop grace period in seconds: `docker run --stop-timeout` at
    /// launch, `docker stop -t` with `--stop` (issue #265)
    pub stop_timeout: Option<u64>,
    pub timeout_ms: Option<u64>,
    /// First Docker network name (compatibility accessor)
    pub network: Option<String>,
    /// Ordered Docker network names
    pub networks: Vec<String>,
    /// Docker network-scoped aliases
    pub network_aliases: Vec<String>,
    /// Resume up to N times when the docker main process is killed (issue #176)
    pub on_kill_resume: Option<u32>,
    /// Command run in the same container on such a resume (issue #176)
    pub recovery_command: Option<String>,
    /// Random `<min>[-<max>]` seconds to wait before each such resume (issue #181)
    pub on_kill_resume_delay: Option<String>,
    pub cpu_penalty: bool,
    pub cpu_penalty_config: Option<crate::cpu_penalty::Config>,
    pub memory: Option<String>,
    pub memory_swap: Option<String>,
    pub memory_reservation: Option<String>,
    pub cpus: Option<String>,
    pub on_kill_resume_memory: Option<String>,
    pub resource_limits: Vec<String>,
    pub resolved_limits: serde_json::Value,
    /// SSH endpoint (e.g., user@host)
    pub endpoint: Option<String>,
    /// Create isolated user
    pub user: bool,
    /// Optional custom username for isolated user
    pub user_name: Option<String>,
    /// Keep isolated user after command completes
    pub keep_user: bool,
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
    /// Use command-stream library for command execution
    pub use_command_stream: bool,
    /// Natural-language request performed through Formal AI (issue #255)
    pub use_formal_ai: bool,
    /// Mirror the task through configured shadow targets (issue #284)
    pub shadow: bool,
    /// UUID to query status for
    pub status: Option<String>,
    /// List all tracked execution records
    pub list: bool,
    /// With --list, only report executions that are still running
    pub running: bool,
    /// UUID/session name whose stored log should be uploaded
    pub upload_log: Option<String>,
    /// Output format for status/list (links-notation, json, text)
    pub output_format: Option<String>,
    /// UUID/session name to stop gracefully
    pub stop: Option<String>,
    /// UUID/session name to terminate immediately
    pub terminate: Option<String>,
    /// UUID/session name of a detached docker execution to freeze (issue #263)
    pub pause: Option<String>,
    /// UUID/session name of a paused docker execution to thaw (issue #263)
    pub unpause: Option<String>,
    /// With --pause, why / for whom the execution was frozen (recorded)
    pub pause_reason: Option<String>,
    pub paused_by: Option<String>,
    /// UUID/session name to attach to
    pub attach: Option<String>,
    /// With --attach, follow output without forwarding stdin
    pub read_only: bool,
    /// UUID/session name to resume
    pub resume: Option<String>,
    /// Resume every execution still marked running
    pub resume_all: bool,
    /// Clean up stale "executing" records
    pub cleanup: bool,
    /// Show what would be cleaned without actually cleaning
    pub cleanup_dry_run: bool,
    /// UUID/session name whose containers and images --cleanup removes
    pub cleanup_target: Option<String>,
    /// Execution `--alias` adds a name to (issue #231)
    pub alias: Option<String>,
    /// Execution `--rename` renames (issue #231)
    pub rename: Option<String>,
    /// Name given by `--alias`/`--rename`
    pub new_name: Option<String>,
    /// Run as the next attempt of the `--session-id` execution (issue #229)
    pub append_attempt: bool,
    /// Execution this launch continues (`--continues`, issue #231)
    pub continues: Option<String>,
    /// --snapshot-wait, --remove-original-after, ... (issue #224)
    pub snapshot: crate::snapshot_resume_options::SnapshotResumeOptions,
}

impl Default for WrapperOptions {
    fn default() -> Self {
        WrapperOptions {
            isolated: None,
            attached: false,
            detached: false,
            session: None,
            session_id: None,
            image: None,
            volumes: Vec::new(),
            mounts: Vec::new(),
            env: Vec::new(),
            docker_launch: Default::default(),
            labels: Vec::new(),
            help: false,
            no_sanitize: false,
            remove_original: false,
            privileged: false,
            init: None,
            stop_timeout: None,
            timeout_ms: None,
            network: None,
            networks: Vec::new(),
            network_aliases: Vec::new(),
            on_kill_resume: None,
            recovery_command: None,
            on_kill_resume_delay: None,
            cpu_penalty: false,
            cpu_penalty_config: None,
            memory: None,
            memory_swap: None,
            memory_reservation: None,
            cpus: None,
            on_kill_resume_memory: None,
            resource_limits: Vec::new(),
            resolved_limits: serde_json::json!({}),
            endpoint: None,
            user: false,
            user_name: None,
            keep_user: false,
            keep_alive: false,
            auto_remove_docker_container: false,
            always_cleanup_container: false,
            keep_container: false,
            keep_container_on_fail: false,
            shell: "auto".to_string(),
            use_command_stream: false,
            use_formal_ai: false,
            shadow: false,
            status: None,
            list: false,
            running: false,
            upload_log: None,
            output_format: None,
            stop: None,
            terminate: None,
            pause: None,
            unpause: None,
            pause_reason: None,
            paused_by: None,
            attach: None,
            read_only: false,
            resume: None,
            resume_all: false,
            cleanup: false,
            cleanup_dry_run: false,
            cleanup_target: None,
            alias: None,
            rename: None,
            new_name: None,
            append_attempt: false,
            continues: None,
            snapshot: Default::default(),
        }
    }
}

/// Result of parsing arguments
#[derive(Debug)]
pub struct ParsedArgs {
    /// Wrapper options
    pub wrapper_options: WrapperOptions,
    /// The command to execute: argv re-quoted so the inner shell keeps the
    /// argument boundaries the user typed (issue #164)
    pub command: String,
    /// Raw command arguments
    pub raw_command: Vec<String>,
}

/// Parse command line arguments into wrapper options and command
pub fn parse_args(args: &[String]) -> Result<ParsedArgs, String> {
    let mut wrapper_options = WrapperOptions::default();
    let mut command_args: Vec<String> = Vec::new();

    // Find the separator '--' or detect where command starts
    let separator_index = args.iter().position(|a| a == "--");

    if let Some(sep_idx) = separator_index {
        // Pattern 1: explicit separator
        let wrapper_args: Vec<String> = args[..sep_idx].to_vec();
        command_args = args[sep_idx + 1..].to_vec();
        parse_wrapper_args(&wrapper_args, &mut wrapper_options)?;
    } else {
        // Pattern 2: parse until we hit a non-option argument
        let mut i = 0;
        while i < args.len() {
            let arg = &args[i];
            if arg.starts_with('-') {
                match parse_option(args, i, &mut wrapper_options)? {
                    0 => {
                        return Err(format!("Unknown wrapper option: {}", arg));
                    }
                    consumed => {
                        i += consumed;
                    }
                }
            } else {
                // Non-option argument, rest is command
                command_args = args[i..].to_vec();
                break;
            }
        }
    }

    // Validate options and apply defaults
    if !wrapper_options.help {
        validate_options(&mut wrapper_options)?;
    }

    Ok(ParsedArgs {
        wrapper_options,
        command: crate::isolation::build_command_string(&command_args),
        raw_command: command_args,
    })
}

/// Parse wrapper arguments
fn parse_wrapper_args(args: &[String], options: &mut WrapperOptions) -> Result<(), String> {
    let mut i = 0;
    while i < args.len() {
        match parse_option(args, i, options)? {
            0 => {
                if args[i].starts_with('-') {
                    return Err(format!("Unknown wrapper option: {}", args[i]));
                }
                if env::var("START_DEBUG").is_ok_and(|v| v == "1" || v == "true") {
                    eprintln!("Unknown wrapper option: {}", args[i]);
                }
                i += 1;
            }
            consumed => {
                i += consumed;
            }
        }
    }
    Ok(())
}

fn parse_isolation_value(value: &str, option: &str) -> Result<Option<String>, String> {
    if !value.trim_start().starts_with('(') {
        return Ok(Some(value.to_string()));
    }
    match parse_sequence(value).as_slice() {
        [None] if option == "--isolated" => {
            Err("Links Notation isolation sequences require a backend at every level".to_string())
        }
        [value] => Ok(value.clone()),
        [] => Err("Expected a non-empty, flat Links Notation sequence".to_string()),
        _ => Err(format!(
            "{option} accepts one isolation value in the Rust CLI"
        )),
    }
}

/// Parse a single option from args array
/// Returns number of arguments consumed (0 if not recognized)
fn parse_option(
    args: &[String],
    index: usize,
    options: &mut WrapperOptions,
) -> Result<usize, String> {
    let arg = &args[index];

    if arg == "--help" || arg == "-h" {
        options.help = true;
        return Ok(1);
    }
    if arg == "--no-sanitize" {
        options.no_sanitize = true;
        return Ok(1);
    }
    if arg == "--remove-original" {
        options.remove_original = true;
        return Ok(1);
    }
    if arg == "--label" || arg.starts_with("--label=") {
        let label = if arg == "--label" {
            args.get(index + 1).map(String::as_str).unwrap_or("")
        } else {
            &arg[8..]
        };
        let Some((key, _)) = label.split_once('=') else {
            return Err("--label requires KEY=VALUE".to_string());
        };
        if key.is_empty() || key.chars().any(char::is_whitespace) {
            return Err("--label requires a nonempty key without whitespace".to_string());
        }
        if key.starts_with("start-command.") {
            return Err(
                "start-command.* labels are reserved for execution attribution".to_string(),
            );
        }
        options.labels.push(label.to_string());
        return Ok(if arg == "--label" { 2 } else { 1 });
    }

    // --isolated, --isolation, or -i
    if arg == "--isolated" || arg == "--isolation" || arg == "-i" {
        if index + 1 < args.len() && !args[index + 1].starts_with('-') {
            options.isolated =
                parse_isolation_value(&args[index + 1], "--isolated")?.map(|v| v.to_lowercase());
            return Ok(2);
        } else {
            return Err(format!(
                "Option {} requires a backend argument (screen, tmux, docker, ssh)",
                arg
            ));
        }
    }

    // --isolated=<value> or --isolation=<value>
    if let Some(value) = arg
        .strip_prefix("--isolated=")
        .or_else(|| arg.strip_prefix("--isolation="))
    {
        options.isolated = parse_isolation_value(value, "--isolated")?.map(|v| v.to_lowercase());
        return Ok(1);
    }

    // --attached or -a
    if arg == "--attached" || arg == "-a" {
        options.attached = true;
        return Ok(1);
    }

    // --detached or -d
    if arg == "--detached" || arg == "-d" {
        options.detached = true;
        return Ok(1);
    }

    // --session or -s
    if arg == "--session" || arg == "-s" {
        if index + 1 < args.len() && !args[index + 1].starts_with('-') {
            options.session = Some(args[index + 1].clone());
            return Ok(2);
        } else {
            return Err(format!("Option {} requires a session name argument", arg));
        }
    }

    // --session=<value>
    if arg.starts_with("--session=") {
        options.session = Some(arg.split('=').nth(1).unwrap_or("").to_string());
        return Ok(1);
    }

    // --image (for docker)
    if arg == "--image" {
        if index + 1 < args.len() && !args[index + 1].starts_with('-') {
            options.image = parse_isolation_value(&args[index + 1], "--image")?;
            return Ok(2);
        } else {
            return Err(format!("Option {} requires an image name argument", arg));
        }
    }

    // --image=<value>
    if let Some(value) = arg.strip_prefix("--image=") {
        options.image = parse_isolation_value(value, "--image")?;
        return Ok(1);
    }

    // --volume or -v (for docker) - repeatable bind mount / volume
    if arg == "--volume" || arg == "-v" {
        if index + 1 < args.len() && !args[index + 1].starts_with('-') {
            options.volumes.push(args[index + 1].clone());
            return Ok(2);
        } else {
            return Err(format!(
                "Option {} requires a volume argument (host:container[:mode])",
                arg
            ));
        }
    }

    // --volume=<value> or -v=<value>
    if arg.starts_with("--volume=") || arg.starts_with("-v=") {
        options
            .volumes
            .push(arg[arg.find('=').unwrap() + 1..].to_string());
        return Ok(1);
    }

    // --mount (for docker) - repeatable mount spec
    if arg == "--mount" {
        if index + 1 < args.len() && !args[index + 1].starts_with('-') {
            options.mounts.push(args[index + 1].clone());
            return Ok(2);
        } else {
            return Err(format!("Option {} requires a mount spec argument", arg));
        }
    }

    // --mount=<value>
    if let Some(value) = arg.strip_prefix("--mount=") {
        options.mounts.push(value.to_string());
        return Ok(1);
    }

    let consumed = options.docker_launch.parse(args, index, &mut options.env)?;
    if consumed > 0 {
        return Ok(consumed);
    }

    // --privileged (for docker)
    if arg == "--privileged" {
        options.privileged = true;
        return Ok(1);
    }

    // --init / --no-init (for docker, issue #244)
    let init_consumed = crate::docker_init_option::parse(args, index, options);
    if init_consumed > 0 {
        return Ok(init_consumed);
    }
    // --stop-timeout <seconds> (for docker and --stop, issue #265)
    let deadline_consumed = crate::execution_deadline::parse(args, index, &mut options.timeout_ms)?;
    if deadline_consumed > 0 {
        return Ok(deadline_consumed);
    }
    let stop_timeout_consumed = crate::docker_stop_timeout::parse(args, index, options)?;
    if stop_timeout_consumed > 0 {
        return Ok(stop_timeout_consumed);
    }

    // --network (for docker)
    if arg == "--network" {
        if index + 1 < args.len() && !args[index + 1].starts_with('-') {
            let network = args[index + 1].clone();
            options.networks.push(network.clone());
            if options.network.is_none() {
                options.network = Some(network);
            }
            return Ok(2);
        }
        return Err(format!("Option {} requires a network name argument", arg));
    }

    // --network=<value>
    if let Some(value) = arg.strip_prefix("--network=") {
        let network = value.to_string();
        options.networks.push(network.clone());
        if options.network.is_none() {
            options.network = Some(network);
        }
        return Ok(1);
    }

    // --network-alias (for docker) - repeatable network-scoped alias
    if arg == "--network-alias" {
        if index + 1 < args.len() && !args[index + 1].starts_with('-') {
            options.network_aliases.push(args[index + 1].clone());
            return Ok(2);
        }
        return Err(format!("Option {} requires an alias argument", arg));
    }

    // --network-alias=<value>
    if let Some(value) = arg.strip_prefix("--network-alias=") {
        options.network_aliases.push(value.to_string());
        return Ok(1);
    }

    // --endpoint (for ssh)
    if arg == "--endpoint" {
        if index + 1 < args.len() && !args[index + 1].starts_with('-') {
            options.endpoint = parse_isolation_value(&args[index + 1], "--endpoint")?;
            return Ok(2);
        } else {
            return Err(format!("Option {} requires an endpoint argument", arg));
        }
    }

    // --endpoint=<value>
    if let Some(value) = arg.strip_prefix("--endpoint=") {
        options.endpoint = parse_isolation_value(value, "--endpoint")?;
        return Ok(1);
    }

    // --isolated-user or -u [optional-username]
    if arg == "--isolated-user" || arg == "-u" {
        options.user = true;
        // Check if next arg is an optional username (not starting with -)
        if index + 1 < args.len() && !args[index + 1].starts_with('-') {
            let next_arg = &args[index + 1];
            // Check if next arg matches username format
            let username_regex = regex::Regex::new(r"^[a-zA-Z0-9_-]+$").unwrap();
            if username_regex.is_match(next_arg) && next_arg.len() <= 32 {
                options.user_name = Some(next_arg.clone());
                return Ok(2);
            }
        }
        return Ok(1);
    }

    // --isolated-user=<value>
    if arg.starts_with("--isolated-user=") {
        options.user = true;
        options.user_name = Some(arg.split('=').nth(1).unwrap_or("").to_string());
        return Ok(1);
    }

    // --keep-user
    if arg == "--keep-user" {
        options.keep_user = true;
        return Ok(1);
    }

    // --keep-alive or -k
    if arg == "--keep-alive" || arg == "-k" {
        options.keep_alive = true;
        return Ok(1);
    }

    // --auto-remove-docker-container
    if arg == "--auto-remove-docker-container" {
        options.auto_remove_docker_container = true;
        return Ok(1);
    }

    // --always-cleanup-container
    if arg == "--always-cleanup-container" {
        options.always_cleanup_container = true;
        return Ok(1);
    }

    // --keep-container
    if arg == "--keep-container" {
        options.keep_container = true;
        return Ok(1);
    }

    // --keep-container-on-fail
    if arg == "--keep-container-on-fail" {
        options.keep_container_on_fail = true;
        return Ok(1);
    }

    // --shell <shell>
    if arg == "--shell" {
        if index + 1 < args.len() && !args[index + 1].starts_with('-') {
            options.shell = args[index + 1].to_lowercase();
            return Ok(2);
        } else {
            return Err(format!(
                "Option {} requires a shell argument (auto, bash, zsh, sh)",
                arg
            ));
        }
    }

    // --shell=<value>
    if arg.starts_with("--shell=") {
        options.shell = arg.split('=').nth(1).unwrap_or("").to_lowercase();
        return Ok(1);
    }

    // --use-command-stream
    if arg == "--use-command-stream" {
        options.use_command_stream = true;
        return Ok(1);
    }

    if arg == "--use-formal-ai" {
        options.use_formal_ai = true;
        return Ok(1);
    }

    if arg == "--shadow" {
        options.shadow = true;
        return Ok(1);
    }

    // --session-id or --session-name (alias) <uuid>
    if arg == "--session-id" || arg == "--session-name" {
        if index + 1 < args.len() && !args[index + 1].starts_with('-') {
            options.session_id = Some(args[index + 1].clone());
            return Ok(2);
        } else {
            return Err(format!("Option {} requires a UUID argument", arg));
        }
    }

    // --session-id=<value> or --session-name=<value>
    if arg.starts_with("--session-id=") || arg.starts_with("--session-name=") {
        options.session_id = Some(arg.split('=').nth(1).unwrap_or("").to_string());
        return Ok(1);
    }

    let cpu_consumed = crate::cpu_penalty::parse(args, index, options)?;
    if cpu_consumed > 0 {
        return Ok(cpu_consumed);
    }
    let resource_consumed = crate::docker_resource_options::parse(args, index, options)?;
    if resource_consumed > 0 {
        return Ok(resource_consumed);
    }
    // Launch-time kill recovery (--on-kill-resume, --recovery-command)
    let recovery_consumed = parse_docker_recovery_option(args, index, options)?;
    if recovery_consumed > 0 {
        return Ok(recovery_consumed);
    }

    // Snapshot resume options (--snapshot-wait, --remove-original-after, ...)
    let snapshot_consumed = crate::snapshot_resume_options::parse(args, index, options)?;
    if snapshot_consumed > 0 {
        return Ok(snapshot_consumed);
    }

    // Query/control options (--status, --list, --attach, --resume, ...)
    let query_consumed = parse_query_option(args, index, options)?;
    if query_consumed > 0 {
        return Ok(query_consumed);
    }

    // --append-attempt, --continues <id> (issues #229, #231)
    let identity_consumed = crate::launch_identity_options::parse(args, index, options)?;
    if identity_consumed > 0 {
        return Ok(identity_consumed);
    }

    // Not a recognized wrapper option
    Ok(0)
}

/// Validate parsed options and apply defaults
pub fn validate_options(options: &mut WrapperOptions) -> Result<(), String> {
    if options.no_sanitize && options.upload_log.is_none() {
        return Err("--no-sanitize is only valid with --upload-log".to_string());
    }
    if options.remove_original && options.resume.is_none() {
        return Err("--remove-original is only valid with --resume".to_string());
    }
    if !options.labels.is_empty()
        && options.isolated.as_deref() != Some("docker")
        && options.resume.is_none()
    {
        return Err("--label is only valid with docker isolation or --resume".to_string());
    }
    // Check attached and detached conflict
    if options.attached && options.detached {
        return Err(
            "Cannot use both --attached and --detached at the same time. Please choose only one mode."
                .to_string(),
        );
    }

    // Validate isolation backend
    if let Some(ref backend) = options.isolated {
        if !VALID_BACKENDS.contains(&backend.as_str()) {
            return Err(format!(
                "Invalid isolation backend: \"{}\". Valid options are: {}",
                backend,
                VALID_BACKENDS.join(", ")
            ));
        }

        // Docker uses --image or defaults to OS-matched image
        if backend == "docker" && options.image.is_none() {
            options.image = Some(get_default_docker_image());
        }

        // SSH requires --endpoint
        if backend == "ssh" && options.endpoint.is_none() {
            return Err(
                "SSH isolation requires --endpoint option to specify the remote server (e.g., user@host)"
                    .to_string(),
            );
        }
    }

    // Session name is only valid with isolation
    if options.session.is_some() && options.isolated.is_none() {
        return Err("--session option is only valid with --isolated".to_string());
    }

    // Image is only valid with docker
    if options.image.is_some() && options.isolated.as_deref() != Some("docker") {
        return Err("--image option is only valid with --isolated docker".to_string());
    }

    // Docker runtime options (--volume, --mount, --env, --privileged) are only valid with docker
    let is_docker = options.isolated.as_deref() == Some("docker");
    if !is_docker && !options.docker_launch.args(true).is_empty() {
        return Err("Docker hardening and --env-file options require Docker isolation".into());
    }
    if options.docker_launch.hardened && options.privileged {
        return Err("--hardened cannot be used with --privileged".into());
    }
    if !options.volumes.is_empty() && !is_docker {
        return Err("--volume option is only valid with --isolated docker".to_string());
    }
    if !options.mounts.is_empty() && !is_docker {
        return Err("--mount option is only valid with --isolated docker".to_string());
    }
    if !options.env.is_empty() && !is_docker {
        return Err("--env option is only valid with --isolated docker".to_string());
    }
    if options.privileged && !is_docker {
        return Err("--privileged option is only valid with --isolated docker".to_string());
    }
    if options.network.is_some() && !is_docker {
        return Err("--network option is only valid with --isolated docker".to_string());
    }
    if !options.network_aliases.is_empty() && !is_docker {
        return Err("--network-alias option is only valid with --isolated docker".to_string());
    }

    validate_docker_recovery_options(options)?;

    // Endpoint is only valid with ssh
    if options.endpoint.is_some() && options.isolated.as_deref() != Some("ssh") {
        return Err("--endpoint option is only valid with --isolated ssh".to_string());
    }

    // Keep-alive is only valid with isolation
    if options.keep_alive && options.isolated.is_none() {
        return Err("--keep-alive option is only valid with --isolated".to_string());
    }

    // Auto-remove-docker-container is only valid with docker isolation
    let cleanup_flags = [
        (
            "--auto-remove-docker-container",
            options.auto_remove_docker_container,
        ),
        (
            "--always-cleanup-container",
            options.always_cleanup_container,
        ),
        ("--keep-container", options.keep_container),
        ("--keep-container-on-fail", options.keep_container_on_fail),
    ];
    for (flag, enabled) in cleanup_flags {
        if enabled && !is_docker {
            return Err(format!(
                "{} option is only valid with --isolated docker",
                flag
            ));
        }
    }

    let selected_cleanup_policies = [
        options.auto_remove_docker_container || options.always_cleanup_container,
        options.keep_container,
        options.keep_container_on_fail,
    ]
    .into_iter()
    .filter(|enabled| *enabled)
    .count();
    if selected_cleanup_policies > 1 {
        return Err(
            "Cannot combine docker container cleanup policies. Choose only one of --always-cleanup-container, --keep-container, or --keep-container-on-fail."
                .to_string(),
        );
    }

    // User isolation validation
    if options.user {
        // User isolation is not supported with Docker
        if options.isolated.as_deref() == Some("docker") {
            return Err(
                "--isolated-user is not supported with Docker isolation. Docker uses its own user namespace for isolation."
                    .to_string(),
            );
        }
        // Validate custom username if provided
        if let Some(ref username) = options.user_name {
            let username_regex = regex::Regex::new(r"^[a-zA-Z0-9_-]+$").unwrap();
            if !username_regex.is_match(username) {
                return Err(format!(
                    "Invalid username format for --isolated-user: \"{}\". Username should contain only letters, numbers, hyphens, and underscores.",
                    username
                ));
            }
            if username.len() > 32 {
                return Err(format!(
                    "Username too long for --isolated-user: \"{}\". Maximum length is 32 characters.",
                    username
                ));
            }
        }
    }

    // Keep-user validation
    if options.keep_user && !options.user {
        return Err("--keep-user option is only valid with --isolated-user".to_string());
    }

    crate::snapshot_resume_options::validate(options)?;
    // Query/control option combinations (--status, --attach, --resume, ...)
    validate_query_options(options)?;
    crate::launch_identity_options::validate(options)?;
    crate::formal_ai_cli::validate_options(options)?;
    crate::docker_resource_options::validate(options)?;
    crate::docker_init_option::validate(options)?;
    crate::docker_stop_timeout::validate(options)?;
    if options.timeout_ms.is_some() && options.isolated.is_none() {
        return Err("--timeout requires an isolated run".into());
    }
    crate::cpu_penalty::validate(options)?;

    // Validate shell option
    if !VALID_SHELLS.contains(&options.shell.as_str()) {
        return Err(format!(
            "Invalid shell: \"{}\". Valid options are: {}",
            options.shell,
            VALID_SHELLS.join(", ")
        ));
    }

    // Validate session ID is a valid UUID if provided
    if let Some(ref session_id) = options.session_id {
        if !is_valid_uuid(session_id) {
            return Err(format!(
                "Invalid session ID: \"{}\". Session ID must be a valid UUID v4.",
                session_id
            ));
        }
    }

    Ok(())
}

/// Generate a unique session name
pub fn generate_session_name(prefix: Option<&str>) -> String {
    let prefix = prefix.unwrap_or("start");
    let timestamp = chrono::Utc::now().timestamp_millis();
    let alphabet = b"0123456789abcdefghijklmnopqrstuvwxyz";
    // The first 48 bits of a v4 UUID are random and exclude its version and variant.
    let mut random = uuid::Uuid::new_v4().as_u128() >> 80;
    let mut suffix = ['0'; 6];
    for digit in suffix.iter_mut().rev() {
        *digit = alphabet[(random % 36) as usize] as char;
        random /= 36;
    }
    let suffix: String = suffix.into_iter().collect();
    format!("{prefix}-{timestamp}-{suffix}")
}

/// Check if any isolation options are present
pub fn has_isolation(options: &WrapperOptions) -> bool {
    options.isolated.is_some()
}

/// Get the effective mode for isolation
/// Multiplexers default to attached, docker defaults to attached
pub fn get_effective_mode(options: &WrapperOptions) -> &'static str {
    if options.detached {
        "detached"
    } else {
        // Default to attached for all backends
        "attached"
    }
}

#[cfg(test)]
#[path = "args_parser_cases.rs"]
mod tests;
