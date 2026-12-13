//! Sequence Parser for Isolation Stacking
//!
//! Reads flat Links Notation groups and legacy whitespace-separated options.

use links_notation::{parse_lino_to_links_with_config, LiNo, ParserConfig};

use crate::args_parser::{parse_option, validate_options, WrapperOptions};

const MAX_ISOLATION_DEPTH: usize = 7;

#[derive(Clone, Copy, PartialEq, Eq)]
enum StackOption {
    Positional,
    EveryLevel,
    Docker,
    Outer,
}

fn stack_option(arg: &str) -> StackOption {
    let flag = arg.split_once('=').map_or(arg, |(flag, _)| flag);
    match flag {
        "--isolated" | "--isolation" | "-i" | "--image" | "--endpoint" | "--session" | "-s" => {
            StackOption::Positional
        }
        "--attached" | "-a" | "--detached" | "-d" | "--keep-alive" | "-k" | "--shell"
        | "--timeout" => StackOption::EveryLevel,
        "--volume"
        | "-v"
        | "--mount"
        | "--env"
        | "-e"
        | "--env-file"
        | "--privileged"
        | "--hardened"
        | "--init"
        | "--no-init"
        | "--network"
        | "--network-alias"
        | "--label"
        | "--cap-drop"
        | "--cap-add"
        | "--security-opt"
        | "--tmpfs"
        | "--docker-user"
        | "--read-only-rootfs"
        | "--pids-limit"
        | "--stop-timeout"
        | "--memory"
        | "--memory-swap"
        | "--memory-reservation"
        | "--cpus"
        | "--on-kill-resume-memory"
        | "--on-kill-resume"
        | "--recovery-command"
        | "--on-kill-resume-delay"
        | "--auto-remove-docker-container"
        | "--always-cleanup-container"
        | "--keep-container"
        | "--keep-container-on-fail"
        | "--cpu-penalty"
        | "--cpu-penalty-cpus"
        | "--cpu-penalty-trigger"
        | "--cpu-penalty-trigger-window"
        | "--cpu-penalty-release"
        | "--cpu-penalty-release-window" => StackOption::Docker,
        _ => StackOption::Outer,
    }
}

fn level_values(
    value: Option<&str>,
    depth: usize,
    flag: &str,
) -> Result<Vec<Option<String>>, String> {
    let Some(value) = value else {
        return Ok(vec![None; depth]);
    };
    let is_session = flag == "--session";
    if value.trim_start().starts_with('(') || (depth > 1 && !is_session && is_sequence(value)) {
        let values = parse_sequence(value);
        if values.is_empty() {
            return Err("Expected a non-empty, flat Links Notation sequence".to_string());
        }
        if values.len() != depth {
            return Err(format!(
                "{flag} has {} value(s) but isolation stack has {depth} level(s). Use underscores (_) for levels with no value.",
                values.len()
            ));
        }
        return Ok(values);
    }
    let mut values = vec![None; depth];
    if is_session {
        values[0] = Some(value.to_owned());
    } else {
        values.fill(Some(value.to_owned()));
    }
    Ok(values)
}

pub(crate) fn resolve_isolation_stack(
    options: &mut WrapperOptions,
    parsed_options: &[&[String]],
) -> Result<(Vec<String>, Vec<String>), String> {
    let backends = options.isolated.as_deref().map_or_else(
        || Ok(vec![None]),
        |value| {
            let backends = parse_sequence(value);
            if backends.is_empty() {
                return Err("Expected a non-empty, flat Links Notation sequence".to_string());
            }
            if backends.iter().any(Option::is_none) {
                return Err(
                    "Links Notation isolation sequences require a backend at every level"
                        .to_string(),
                );
            }
            Ok(backends
                .into_iter()
                .map(|name| name.map(|name| name.to_lowercase()))
                .collect())
        },
    )?;
    let depth = backends.len();
    if depth > MAX_ISOLATION_DEPTH {
        return Err(format!(
            "Isolation stack too deep: {depth} levels (max: {MAX_ISOLATION_DEPTH})"
        ));
    }
    let images = level_values(options.image.as_deref(), depth, "--image")?;
    let endpoints = level_values(options.endpoint.as_deref(), depth, "--endpoint")?;
    let sessions = level_values(options.session.as_deref(), depth, "--session")?;
    if depth == 1 {
        options.isolated = backends[0].clone();
        options.image = images[0].clone();
        options.endpoint = endpoints[0].clone();
        options.session = sessions[0].clone();
        return Ok((Vec::new(), Vec::new()));
    }

    let any_backend = |levels: &[Option<String>], name: &str| {
        levels
            .iter()
            .any(|backend| backend.as_deref() == Some(name))
    };
    let has_docker = any_backend(&backends, "docker");
    let has_ssh = any_backend(&backends, "ssh");
    if !has_docker && images.iter().any(Option::is_some) {
        return Err("--image option requires a Docker isolation level".to_string());
    }
    if !has_ssh && endpoints.iter().any(Option::is_some) {
        return Err("--endpoint option requires an SSH isolation level".to_string());
    }

    let mut nested = vec!["--isolated".to_string(), format_sequence(&backends[1..])];
    for (flag, values, backend) in [
        ("--image", images.as_slice(), Some("docker")),
        ("--endpoint", endpoints.as_slice(), Some("ssh")),
        ("--session", sessions.as_slice(), None),
    ] {
        let remaining: Vec<_> = backends
            .iter()
            .zip(values)
            .skip(1)
            .map(|(level, value)| {
                value
                    .clone()
                    .filter(|_| backend.is_none() || level.as_deref() == backend)
            })
            .collect();
        if remaining.iter().any(Option::is_some) {
            nested.extend([flag.to_owned(), format_group(&remaining)]);
        }
    }

    let docker_remains = any_backend(&backends[1..], "docker");
    let nested_docker_env = if docker_remains && backends[0].as_deref() != Some("docker") {
        options.env.clone()
    } else {
        Vec::new()
    };
    for part in parsed_options {
        match stack_option(&part[0]) {
            StackOption::EveryLevel => nested.extend_from_slice(part),
            StackOption::Docker if docker_remains => {
                let flag = part[0]
                    .split_once('=')
                    .map_or(part[0].as_str(), |(name, _)| name);
                if matches!(flag, "--env" | "-e") {
                    // Send each final variable name below, without the inline value.
                    continue;
                }
                nested.extend_from_slice(part);
            }
            _ => {}
        }
    }
    if docker_remains {
        for name in crate::docker_launch_options::env_names(&options.env) {
            nested.push(format!("--env={name}"));
        }
    }

    for (index, backend) in backends.into_iter().enumerate() {
        let docker = backend.as_deref() == Some("docker");
        let ssh = backend.as_deref() == Some("ssh");
        let mut level = WrapperOptions {
            isolated: backend,
            image: (docker || !has_docker)
                .then(|| images[index].clone())
                .flatten(),
            endpoint: (ssh || !has_ssh)
                .then(|| endpoints[index].clone())
                .flatten(),
            session: sessions[index].clone(),
            ..WrapperOptions::default()
        };
        for part in parsed_options {
            let applies = match stack_option(&part[0]) {
                StackOption::Positional => false,
                StackOption::EveryLevel => true,
                StackOption::Docker => docker || !has_docker,
                StackOption::Outer => index == 0,
            };
            if applies {
                parse_option(part, 0, &mut level)?;
            }
        }
        if index == 0 {
            *options = level;
        } else if !options.help {
            validate_options(&mut level)
                .map_err(|error| format!("Isolation level {}: {error}", index + 1))?;
        }
    }
    Ok((nested, nested_docker_env))
}

/// Parse a flat Links Notation group or legacy sequence with underscore placeholders.
///
/// Returns a Vec of Option<String>, with None for underscore placeholders.
/// An invalid Links Notation group returns an empty Vec.
///
/// # Examples
///
/// ```
/// use start_command::sequence_parser::parse_sequence;
/// assert_eq!(parse_sequence("docker"), vec![Some("docker".to_string())]);
/// assert_eq!(parse_sequence("screen ssh docker"), vec![
///     Some("screen".to_string()),
///     Some("ssh".to_string()),
///     Some("docker".to_string()),
/// ]);
/// assert_eq!(parse_sequence("_ ssh _"), vec![None, Some("ssh".to_string()), None]);
/// ```
pub fn parse_sequence(value: &str) -> Vec<Option<String>> {
    let value = value.trim();
    if value.starts_with('(') {
        let config = ParserConfig::new().with_max_depth(8);
        let Ok(links) = parse_lino_to_links_with_config(value, &config) else {
            return Vec::new();
        };
        let [LiNo::Link { id: None, values }] = links.as_slice() else {
            return Vec::new();
        };
        return values
            .iter()
            .map(|link| match link {
                LiNo::Ref(value) if !value.is_empty() => {
                    Some((value != "_").then(|| value.clone()))
                }
                _ => None,
            })
            .collect::<Option<Vec<_>>>()
            .unwrap_or_default();
    }

    // Keep old bare tokens such as node:20 and user@[::1]:22 intact.
    value
        .split_whitespace()
        .map(|v| if v == "_" { None } else { Some(v.to_string()) })
        .collect()
}

/// Format a sequence as a whitespace-separated string or a Links Notation group.
///
/// None values are represented as underscores.
///
/// # Examples
///
/// ```
/// use start_command::sequence_parser::format_sequence;
/// assert_eq!(format_sequence(&[Some("screen".to_string()), None, Some("docker".to_string())]),
///     "screen _ docker");
/// assert_eq!(format_sequence(&[]), "");
/// ```
pub fn format_sequence(sequence: &[Option<String>]) -> String {
    if sequence.is_empty() {
        return String::new();
    }
    let values: Vec<&str> = sequence
        .iter()
        .map(|v| v.as_deref().unwrap_or("_"))
        .collect();
    if values
        .iter()
        .any(|value| value.chars().any(char::is_whitespace) || value.starts_with('('))
    {
        return format_group(sequence);
    }
    values.join(" ")
}

/// Write a Links Notation group even when a value needs no quoting.
pub(crate) fn format_group(sequence: &[Option<String>]) -> String {
    LiNo::anonymous(
        sequence
            .iter()
            .map(|value| LiNo::Ref(value.as_deref().unwrap_or("_")))
            .collect(),
    )
    .to_string()
}

/// Shift a sequence by removing the first element.
///
/// # Examples
///
/// ```
/// use start_command::sequence_parser::shift_sequence;
/// let seq = vec![Some("screen".to_string()), Some("ssh".to_string())];
/// assert_eq!(shift_sequence(&seq), vec![Some("ssh".to_string())]);
/// ```
pub fn shift_sequence(sequence: &[Option<String>]) -> Vec<Option<String>> {
    if sequence.is_empty() {
        return vec![];
    }
    sequence[1..].to_vec()
}

/// Check if a string uses sequence syntax.
///
/// # Examples
///
/// ```
/// use start_command::sequence_parser::is_sequence;
/// assert!(is_sequence("screen ssh docker"));
/// assert!(!is_sequence("docker"));
/// assert!(!is_sequence(""));
/// ```
pub fn is_sequence(value: &str) -> bool {
    value.trim_start().starts_with('(') || value.contains(' ')
}

/// Distribute a single option value across all isolation levels.
///
/// If the value is a sequence, validates length matches stack depth.
/// If the value is a single value, replicates it for all levels.
///
/// Returns an error string if sequence length doesn't match stack depth.
///
/// # Examples
///
/// ```
/// use start_command::sequence_parser::distribute_option;
/// // Single value replicated
/// assert_eq!(distribute_option("node:20", 3, "image"), Ok(vec![
///     Some("node:20".to_string()),
///     Some("node:20".to_string()),
///     Some("node:20".to_string()),
/// ]));
/// // Sequence distributed
/// assert_eq!(distribute_option("_ user@host _", 3, "endpoint"), Ok(vec![
///     None, Some("user@host".to_string()), None,
/// ]));
/// ```
pub fn distribute_option(
    option_value: &str,
    stack_depth: usize,
    option_name: &str,
) -> Result<Vec<Option<String>>, String> {
    if option_value.is_empty() {
        return Ok(vec![None; stack_depth]);
    }

    let parsed = parse_sequence(option_value);

    // Single value: replicate for all levels
    if parsed.len() == 1 && stack_depth > 1 {
        return Ok(vec![parsed[0].clone(); stack_depth]);
    }

    // Sequence: validate length matches
    if parsed.len() != stack_depth {
        return Err(format!(
            "{} has {} value(s) but isolation stack has {} level(s). \
             Use underscores (_) as placeholders for levels that don't need this option.",
            option_name,
            parsed.len(),
            stack_depth
        ));
    }

    Ok(parsed)
}

/// Get the value at a specific level from a distributed option.
///
/// Returns None if the index is out of bounds or the value at that level is None.
pub fn get_value_at_level(distributed: &[Option<String>], level: usize) -> Option<&str> {
    distributed.get(level)?.as_deref()
}

/// Format isolation chain for display.
///
/// Returns a human-readable description like "screen → ssh@host → docker:ubuntu".
///
/// # Examples
///
/// ```
/// use start_command::sequence_parser::{format_isolation_chain, IsolationChainOptions};
/// let stack = vec![Some("screen".to_string()), Some("docker".to_string())];
/// let opts = IsolationChainOptions::default();
/// assert_eq!(format_isolation_chain(&stack, &opts), "screen → docker");
/// ```
pub fn format_isolation_chain(stack: &[Option<String>], options: &IsolationChainOptions) -> String {
    if stack.is_empty() {
        return String::new();
    }
    stack
        .iter()
        .enumerate()
        .map(|(i, backend)| match backend.as_deref() {
            None => "_".to_string(),
            Some("ssh") => {
                if let Some(ep) = get_value_at_level(&options.endpoint_stack, i) {
                    format!("ssh@{}", ep)
                } else {
                    "ssh".to_string()
                }
            }
            Some("docker") => {
                if let Some(image) = get_value_at_level(&options.image_stack, i) {
                    let short_name = image.split(':').next().unwrap_or(image);
                    let short_name = short_name.rsplit('/').next().unwrap_or(short_name);
                    format!("docker:{}", short_name)
                } else {
                    "docker".to_string()
                }
            }
            Some(b) => b.to_string(),
        })
        .collect::<Vec<_>>()
        .join(" \u{2192} ")
}

/// Options for format_isolation_chain
#[derive(Default)]
pub struct IsolationChainOptions {
    /// Distributed endpoints for SSH levels
    pub endpoint_stack: Vec<Option<String>>,
    /// Distributed images for Docker levels
    pub image_stack: Vec<Option<String>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_sequence_single() {
        assert_eq!(parse_sequence("docker"), vec![Some("docker".to_string())]);
    }

    #[test]
    fn reads_grouped_sequence_with_quoted_references() {
        let expected = vec![
            None,
            Some("registry.example:5000/image:tag".to_string()),
            Some("two words".to_string()),
        ];
        assert_eq!(
            parse_sequence(r#"(_ "registry.example:5000/image:tag" "two words")"#),
            expected
        );
        assert_eq!(parse_sequence(&format_sequence(&expected)), expected);
    }

    #[test]
    fn rejects_nested_groups_and_extra_top_level_links() {
        assert!(parse_sequence("(screen (ssh docker))").is_empty());
        assert!(parse_sequence("(screen)\n(docker)").is_empty());
    }

    #[test]
    fn test_parse_sequence_multiple() {
        assert_eq!(
            parse_sequence("screen ssh docker"),
            vec![
                Some("screen".to_string()),
                Some("ssh".to_string()),
                Some("docker".to_string()),
            ]
        );
    }

    #[test]
    fn test_parse_sequence_with_underscores() {
        assert_eq!(
            parse_sequence("_ ssh _ docker"),
            vec![
                None,
                Some("ssh".to_string()),
                None,
                Some("docker".to_string()),
            ]
        );
    }

    #[test]
    fn test_parse_sequence_all_underscores() {
        assert_eq!(parse_sequence("_ _ _"), vec![None, None, None]);
    }

    #[test]
    fn test_parse_sequence_empty_string() {
        assert_eq!(parse_sequence(""), vec![]);
    }

    #[test]
    fn test_parse_sequence_trims_whitespace() {
        assert_eq!(
            parse_sequence("  docker  "),
            vec![Some("docker".to_string())]
        );
    }

    #[test]
    fn test_parse_sequence_multiple_spaces() {
        assert_eq!(
            parse_sequence("screen  ssh"),
            vec![Some("screen".to_string()), Some("ssh".to_string())]
        );
    }

    #[test]
    fn test_format_sequence_with_values() {
        let seq = vec![
            Some("screen".to_string()),
            Some("ssh".to_string()),
            Some("docker".to_string()),
        ];
        assert_eq!(format_sequence(&seq), "screen ssh docker");
    }

    #[test]
    fn test_format_sequence_with_nulls() {
        let seq = vec![None, Some("ssh".to_string()), None];
        assert_eq!(format_sequence(&seq), "_ ssh _");
    }

    #[test]
    fn test_format_sequence_empty() {
        assert_eq!(format_sequence(&[]), "");
    }

    #[test]
    fn test_shift_sequence_removes_first() {
        let seq = vec![
            Some("screen".to_string()),
            Some("ssh".to_string()),
            Some("docker".to_string()),
        ];
        assert_eq!(
            shift_sequence(&seq),
            vec![Some("ssh".to_string()), Some("docker".to_string())]
        );
    }

    #[test]
    fn test_shift_sequence_with_nulls() {
        let seq = vec![None, Some("ssh".to_string())];
        assert_eq!(shift_sequence(&seq), vec![Some("ssh".to_string())]);
    }

    #[test]
    fn test_shift_sequence_single_element() {
        let seq = vec![Some("docker".to_string())];
        assert_eq!(shift_sequence(&seq), vec![]);
    }

    #[test]
    fn test_shift_sequence_empty() {
        assert_eq!(shift_sequence(&[]), vec![]);
    }

    #[test]
    fn test_is_sequence_true_for_space_separated() {
        assert!(is_sequence("screen ssh docker"));
        assert!(is_sequence("_ ssh _"));
    }

    #[test]
    fn test_is_sequence_false_for_single_value() {
        assert!(!is_sequence("docker"));
        assert!(!is_sequence("screen"));
    }

    #[test]
    fn test_is_sequence_false_for_empty() {
        assert!(!is_sequence(""));
    }

    #[test]
    fn test_distribute_option_single_value_replicates() {
        let result = distribute_option("node:20", 3, "image").unwrap();
        assert_eq!(
            result,
            vec![
                Some("node:20".to_string()),
                Some("node:20".to_string()),
                Some("node:20".to_string()),
            ]
        );
    }

    #[test]
    fn test_distribute_option_sequence_with_matching_length() {
        let result = distribute_option("_ user@host _", 3, "endpoint").unwrap();
        assert_eq!(result, vec![None, Some("user@host".to_string()), None]);
    }

    #[test]
    fn test_distribute_option_throws_on_length_mismatch() {
        let result = distribute_option("_ user@host", 3, "endpoint");
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("endpoint"));
    }

    #[test]
    fn test_distribute_option_empty_returns_nulls() {
        let result = distribute_option("", 3, "endpoint").unwrap();
        assert_eq!(result, vec![None, None, None]);
    }

    #[test]
    fn test_get_value_at_level_valid_index() {
        let dist = vec![Some("screen".to_string()), None, Some("docker".to_string())];
        assert_eq!(get_value_at_level(&dist, 0), Some("screen"));
        assert_eq!(get_value_at_level(&dist, 2), Some("docker"));
    }

    #[test]
    fn test_get_value_at_level_null_value() {
        let dist = vec![None, Some("ssh".to_string())];
        assert_eq!(get_value_at_level(&dist, 0), None);
    }

    #[test]
    fn test_get_value_at_level_out_of_bounds() {
        let dist = vec![Some("docker".to_string())];
        assert_eq!(get_value_at_level(&dist, 5), None);
    }

    #[test]
    fn test_format_isolation_chain_simple() {
        let stack = vec![Some("screen".to_string()), Some("docker".to_string())];
        let opts = IsolationChainOptions::default();
        assert_eq!(
            format_isolation_chain(&stack, &opts),
            "screen \u{2192} docker"
        );
    }

    #[test]
    fn test_format_isolation_chain_with_ssh_endpoint() {
        let stack = vec![Some("screen".to_string()), Some("ssh".to_string())];
        let opts = IsolationChainOptions {
            endpoint_stack: vec![None, Some("user@host.com".to_string())],
            image_stack: vec![],
        };
        assert_eq!(
            format_isolation_chain(&stack, &opts),
            "screen \u{2192} ssh@user@host.com"
        );
    }

    #[test]
    fn test_format_isolation_chain_with_docker_image_short_name() {
        let stack = vec![Some("docker".to_string())];
        let opts = IsolationChainOptions {
            image_stack: vec![Some("myregistry.io/team/ubuntu:22.04".to_string())],
            endpoint_stack: vec![],
        };
        assert_eq!(format_isolation_chain(&stack, &opts), "docker:ubuntu");
    }

    #[test]
    fn test_format_isolation_chain_with_placeholders() {
        let stack = vec![None, Some("ssh".to_string()), None];
        let opts = IsolationChainOptions::default();
        assert_eq!(
            format_isolation_chain(&stack, &opts),
            "_ \u{2192} ssh \u{2192} _"
        );
    }

    #[test]
    fn test_format_isolation_chain_empty() {
        let opts = IsolationChainOptions::default();
        assert_eq!(format_isolation_chain(&[], &opts), "");
    }
}
