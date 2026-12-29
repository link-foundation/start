//! Query/control option parsing for the start-command wrapper.
//!
//! These options address an execution that already exists instead of starting
//! a new one: `--status`, `--list [--running]`, `--upload-log`, `--stop`,
//! `--terminate`, `--pause [--pause-reason <text>] [--paused-by <name>]`,
//! `--unpause` (issue #263), `--attach [--read-only]`, `--resume [-- <command>]`,
//! `--resume-all` and `--cleanup [<uuid-or-session-name>]`, plus the naming
//! modes `--alias <id> <name>` and `--rename <id> <name>` (issue #231). They are parsed here so `args_parser` stays
//! focused on the options that shape a new execution (issue #162).

use crate::args_parser::{WrapperOptions, VALID_OUTPUT_FORMATS};

/// Setter applied to the parsed options when an identifier option matches.
type IdentifierSetter = fn(&mut WrapperOptions, String);

/// Setter applied to the parsed options when a flag option matches.
type FlagSetter = fn(&mut WrapperOptions);

/// Options that take a UUID or session name argument.
const IDENTIFIER_OPTIONS: [(&str, IdentifierSetter); 8] = [
    ("--status", |o, v| o.status = Some(v)),
    ("--upload-log", |o, v| o.upload_log = Some(v)),
    ("--stop", |o, v| o.stop = Some(v)),
    ("--terminate", |o, v| o.terminate = Some(v)),
    ("--pause", |o, v| o.pause = Some(v)),
    ("--unpause", |o, v| o.unpause = Some(v)),
    ("--attach", |o, v| o.attach = Some(v)),
    ("--resume", |o, v| o.resume = Some(v)),
];

/// Options that are plain flags.
const FLAG_OPTIONS: [(&str, FlagSetter); 4] = [
    ("--list", |o| o.list = true),
    ("--running", |o| o.running = true),
    ("--read-only", |o| o.read_only = true),
    ("--resume-all", |o| o.resume_all = true),
];

/// `--cleanup` and `--cleanup-dry-run` take an optional execution: without one
/// they clean up stale records, with one they remove that execution's Docker
/// containers and snapshot images (issue #224).
fn parse_cleanup_option(
    args: &[String],
    index: usize,
    options: &mut WrapperOptions,
) -> Result<usize, String> {
    let arg = args[index].as_str();
    let (name, inline) = match arg.split_once('=') {
        Some((name, value)) => (name, Some(value)),
        None => (arg, None),
    };
    if name != "--cleanup" && name != "--cleanup-dry-run" {
        return Ok(0);
    }
    options.cleanup = true;
    options.cleanup_dry_run |= name == "--cleanup-dry-run";
    if let Some(value) = inline {
        if value.is_empty() {
            return Err(format!(
                "Option {} requires a UUID or session name argument",
                name
            ));
        }
        options.cleanup_target = Some(value.to_string());
        return Ok(1);
    }
    match args.get(index + 1).filter(|next| !next.starts_with('-')) {
        Some(next) => {
            options.cleanup_target = Some(next.clone());
            Ok(2)
        }
        None => Ok(1),
    }
}

/// `--alias <id> <name>` and `--rename <id> <name>` take two arguments.
fn parse_naming_option(
    args: &[String],
    index: usize,
    options: &mut WrapperOptions,
) -> Result<usize, String> {
    let arg = args[index].as_str();
    if arg != "--alias" && arg != "--rename" {
        return Ok(0);
    }
    match (args.get(index + 1), args.get(index + 2)) {
        (Some(identifier), Some(name))
            if !identifier.starts_with('-') && !name.starts_with('-') =>
        {
            if arg == "--alias" {
                options.alias = Some(identifier.clone());
            } else {
                options.rename = Some(identifier.clone());
            }
            options.new_name = Some(name.clone());
            Ok(3)
        }
        _ => Err(format!(
            "Option {} requires a UUID or session name and a new name",
            arg
        )),
    }
}

/// `--pause-reason <text>` and `--paused-by <name>` (issue #263) annotate a
/// `--pause`; their values may contain spaces but not start with `-`.
const PAUSE_DETAIL_OPTIONS: [(&str, IdentifierSetter); 2] = [
    ("--pause-reason", |o, v| o.pause_reason = Some(v)),
    ("--paused-by", |o, v| o.paused_by = Some(v)),
];

fn parse_pause_detail_option(
    args: &[String],
    index: usize,
    options: &mut WrapperOptions,
) -> Result<usize, String> {
    let arg = args[index].as_str();
    let (name, inline) = match arg.split_once('=') {
        Some((name, value)) => (name, Some(value)),
        None => (arg, None),
    };
    let Some((_, apply)) = PAUSE_DETAIL_OPTIONS
        .iter()
        .find(|(option, _)| *option == name)
    else {
        return Ok(0);
    };
    let value = inline.or_else(|| {
        args.get(index + 1)
            .map(String::as_str)
            .filter(|next| !next.starts_with('-'))
    });
    match value.filter(|value| !value.is_empty()) {
        Some(value) => {
            apply(options, value.to_string());
            Ok(if inline.is_some() { 1 } else { 2 })
        }
        None => Err(format!("Option {} requires a value", name)),
    }
}

/// Query modes that may be combined with `--output-format`.
const OUTPUT_FORMAT_MODES: [&str; 6] = [
    "--status",
    "--list",
    "--resume",
    "--resume-all",
    "--pause",
    "--unpause",
];

/// Parse one query/control option.
///
/// Returns the number of arguments consumed, or `Ok(0)` when `args[index]` is
/// not a query/control option.
pub fn parse_query_option(
    args: &[String],
    index: usize,
    options: &mut WrapperOptions,
) -> Result<usize, String> {
    let arg = &args[index];

    let (flag, inline) = arg
        .split_once('=')
        .map_or((arg.as_str(), None), |(k, v)| (k, Some(v)));
    if matches!(
        flag,
        "--docker-setup" | "--setup-wait" | "--setup-status" | "--setup-release" | "--setup-abort"
    ) {
        let value = inline
            .or_else(|| args.get(index + 1).map(String::as_str))
            .filter(|s| !s.is_empty() && !s.starts_with('-'))
            .ok_or_else(|| format!("Option {flag} requires a value"))?;
        if flag == "--docker-setup" {
            options.docker_setup_seconds = Some(
                value
                    .parse::<u64>()
                    .ok()
                    .filter(|n| (1..=86400).contains(n) && n.to_string() == value)
                    .ok_or("--docker-setup requires 1 to 86400 seconds")?,
            );
        } else if options
            .setup_query
            .replace((flag.to_owned(), value.to_owned()))
            .is_some()
        {
            return Err("Cannot combine Docker setup queries".into());
        }
        return Ok(if inline.is_some() { 1 } else { 2 });
    }
    let cleanup_consumed = parse_cleanup_option(args, index, options)?;
    if cleanup_consumed > 0 {
        return Ok(cleanup_consumed);
    }

    let naming_consumed = parse_naming_option(args, index, options)?;
    if naming_consumed > 0 {
        return Ok(naming_consumed);
    }

    for (name, apply) in FLAG_OPTIONS {
        if arg == name {
            apply(options);
            return Ok(1);
        }
    }

    for (name, apply) in IDENTIFIER_OPTIONS {
        if arg == name {
            if index + 1 < args.len() && !args[index + 1].starts_with('-') {
                apply(options, args[index + 1].clone());
                return Ok(2);
            }
            return Err(format!(
                "Option {} requires a UUID or session name argument",
                arg
            ));
        }

        let prefix = format!("{}=", name);
        if let Some(value) = arg.strip_prefix(&prefix) {
            if value.is_empty() {
                return Err(format!(
                    "Option {} requires a UUID or session name argument",
                    name
                ));
            }
            apply(options, value.to_string());
            return Ok(1);
        }
    }

    let pause_detail_consumed = parse_pause_detail_option(args, index, options)?;
    if pause_detail_consumed > 0 {
        return Ok(pause_detail_consumed);
    }

    if arg == "--output-format" {
        if index + 1 < args.len() && !args[index + 1].starts_with('-') {
            options.output_format = Some(args[index + 1].to_lowercase());
            return Ok(2);
        }
        return Err(format!("Option {} requires a format argument", arg));
    }

    if arg.starts_with("--output-format=") {
        options.output_format = Some(arg.split('=').nth(1).unwrap_or("").to_lowercase());
        return Ok(1);
    }

    Ok(0)
}

/// List the query/control modes selected by these options.
pub fn active_query_modes(options: &WrapperOptions) -> Vec<&'static str> {
    let mut modes = Vec::new();
    if options.setup_query.is_some() {
        modes.push("Docker setup");
    }
    if options.status.is_some() {
        modes.push("--status");
    }
    if options.list {
        modes.push("--list");
    }
    if options.upload_log.is_some() {
        modes.push("--upload-log");
    }
    if options.stop.is_some() {
        modes.push("--stop");
    }
    if options.terminate.is_some() {
        modes.push("--terminate");
    }
    if options.pause.is_some() {
        modes.push("--pause");
    }
    if options.unpause.is_some() {
        modes.push("--unpause");
    }
    if options.attach.is_some() {
        modes.push("--attach");
    }
    if options.resume.is_some() {
        modes.push("--resume");
    }
    if options.resume_all {
        modes.push("--resume-all");
    }
    if options.cleanup {
        modes.push("--cleanup");
    }
    if options.alias.is_some() {
        modes.push("--alias");
    }
    if options.rename.is_some() {
        modes.push("--rename");
    }
    modes
}

/// True when any query/control mode is active.
pub fn has_query_mode(options: &WrapperOptions) -> bool {
    !active_query_modes(options).is_empty()
}

/// Validate query/control option combinations.
pub fn validate_query_options(options: &WrapperOptions) -> Result<(), String> {
    if let Some(ref format) = options.output_format {
        if !VALID_OUTPUT_FORMATS.contains(&format.as_str()) {
            return Err(format!(
                "Invalid output format: \"{}\". Valid options are: {}",
                format,
                VALID_OUTPUT_FORMATS.join(", ")
            ));
        }
    }

    let modes = active_query_modes(options);

    if modes.len() > 1 {
        return Err(
            "Cannot combine --status, --list, --upload-log, --stop, --terminate, --pause, --unpause, --attach, --resume, --resume-all, --cleanup, --alias, or --rename in the same invocation"
                .to_string(),
        );
    }

    if options.output_format.is_some()
        && !modes.iter().any(|mode| OUTPUT_FORMAT_MODES.contains(mode))
    {
        return Err(
            "--output-format option is only valid with --status, --list, --resume, --resume-all, --pause, or --unpause"
                .to_string(),
        );
    }

    if options.running && !options.list {
        return Err("--running option is only valid with --list".to_string());
    }

    if options.read_only && options.attach.is_none() {
        return Err("--read-only option is only valid with --attach".to_string());
    }

    if (options.pause_reason.is_some() || options.paused_by.is_some()) && options.pause.is_none() {
        return Err(
            "--pause-reason and --paused-by options are only valid with --pause".to_string(),
        );
    }

    Ok(())
}
