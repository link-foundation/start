//! Docker launch flags, persisted without environment values.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashMap, ffi::OsString, process::Command};

pub(crate) const NESTED_DOCKER_ENV: &str = "START_NESTED_DOCKER_ENV";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DockerLaunchOptions {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub cap_drop: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub cap_add: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub security_opt: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tmpfs: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub env_files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub docker_user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pids_limit: Option<i64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub read_only_rootfs: bool,
    #[serde(skip)]
    pub hardened: bool,
}

pub(crate) fn env_name(entry: &str) -> &str {
    entry.split_once('=').map_or(entry, |pair| pair.0)
}

pub(crate) fn env_names(entries: &[String]) -> Vec<String> {
    let mut names = Vec::new();
    for entry in entries.iter().map(|entry| env_name(entry)) {
        if !names.iter().any(|name| name == entry) {
            names.push(entry.to_owned());
        }
    }
    names
}

fn environment_values(entries: &[String]) -> Vec<(String, Option<OsString>)> {
    let inherited: HashMap<String, Option<String>> = std::env::var(NESTED_DOCKER_ENV)
        .ok()
        .and_then(|value| serde_json::from_str::<Vec<_>>(&value).ok())
        .unwrap_or_default()
        .into_iter()
        .collect();
    env_names(entries)
        .into_iter()
        .map(|name| {
            let value = entries
                .iter()
                .rev()
                .find(|entry| env_name(entry) == name)
                .and_then(|entry| {
                    entry
                        .split_once('=')
                        .map(|(_, value)| OsString::from(value))
                })
                .or_else(|| {
                    inherited.get(&name).map_or_else(
                        || std::env::var_os(&name),
                        |value| value.as_deref().map(OsString::from),
                    )
                });
            (name, value)
        })
        .collect()
}

pub(crate) fn set_client_environment(command: &mut Command, entries: &[String]) {
    command.env_remove(NESTED_DOCKER_ENV);
    for (name, value) in environment_values(entries) {
        if let Some(value) = value {
            command.env(name, value);
        } else {
            command.env_remove(name);
        }
    }
}

/// Keep Docker variables separate from the shell and transport programs.
pub(crate) fn nested_environment(entries: &[String]) -> Option<String> {
    if entries.is_empty() {
        return None;
    }
    let values: Vec<_> = environment_values(entries)
        .into_iter()
        .map(|(name, value)| (name, value.and_then(|value| value.into_string().ok())))
        .collect();
    serde_json::to_string(&values).ok()
}

impl DockerLaunchOptions {
    pub fn from_record(options: &HashMap<String, Value>) -> Self {
        serde_json::from_value(serde_json::json!(options)).unwrap_or_default()
    }

    pub fn effective(&self) -> Self {
        let mut settings = self.clone();
        if settings.hardened {
            for (list, first) in [
                (&mut settings.cap_drop, "ALL"),
                (&mut settings.security_opt, "no-new-privileges"),
            ] {
                list.retain(|entry| entry != first);
                list.insert(0, first.to_owned());
            }
            if !settings
                .tmpfs
                .iter()
                .any(|spec| spec.split(':').next() == Some("/tmp"))
            {
                settings.tmpfs.insert(0, "/tmp".to_owned());
            }
            settings.pids_limit.get_or_insert(256);
            settings.read_only_rootfs = true;
        }
        settings
    }

    pub fn args(&self, wrapper: bool) -> Vec<String> {
        let settings = self.effective();
        let mut args = Vec::new();
        for (flag, values) in [
            ("--cap-drop", settings.cap_drop),
            ("--cap-add", settings.cap_add),
            ("--security-opt", settings.security_opt),
            ("--tmpfs", settings.tmpfs),
            ("--env-file", settings.env_files),
            (
                if wrapper { "--docker-user" } else { "--user" },
                settings.docker_user.into_iter().collect(),
            ),
            (
                "--pids-limit",
                settings
                    .pids_limit
                    .map(|n| n.to_string())
                    .into_iter()
                    .collect(),
            ),
        ] {
            for value in values {
                args.extend([flag.to_owned(), value]);
            }
        }
        if settings.read_only_rootfs {
            args.push(
                if wrapper {
                    "--read-only-rootfs"
                } else {
                    "--read-only"
                }
                .into(),
            );
        }
        args
    }

    pub fn parse(
        &mut self,
        args: &[String],
        index: usize,
        env: &mut Vec<String>,
    ) -> Result<usize, String> {
        let arg = &args[index];
        match arg.as_str() {
            "--hardened" => {
                self.hardened = true;
                return Ok(1);
            }
            "--read-only-rootfs" => {
                self.read_only_rootfs = true;
                return Ok(1);
            }
            _ => {}
        }
        let (flag, inline) = arg
            .split_once('=')
            .map_or((arg.as_str(), None), |(key, value)| (key, Some(value)));
        let list = match flag {
            "--cap-drop" => Some(&mut self.cap_drop),
            "--cap-add" => Some(&mut self.cap_add),
            "--security-opt" => Some(&mut self.security_opt),
            "--tmpfs" => Some(&mut self.tmpfs),
            "--env-file" => Some(&mut self.env_files),
            "--env" | "-e" | "--docker-user" | "--pids-limit" => None,
            _ => return Ok(0),
        };
        let value = inline
            .or_else(|| args.get(index + 1).map(String::as_str))
            .filter(|value| {
                !value.is_empty()
                    && (!value.starts_with('-') || (flag == "--pids-limit" && *value == "-1"))
            })
            .ok_or_else(|| {
                if matches!(flag, "--env" | "-e") {
                    format!("Option {flag} requires NAME or NAME=VALUE")
                } else {
                    format!("Option {flag} requires a value")
                }
            })?;
        if let Some(list) = list {
            list.push(value.to_owned());
        } else if flag == "--docker-user" {
            self.docker_user = Some(value.to_owned());
        } else if flag == "--pids-limit" {
            let count = value
                .parse::<i64>()
                .ok()
                .filter(|n| (1..=9_007_199_254_740_991).contains(n) || *n == -1);
            if count.is_none()
                || (value != "-1"
                    && (value.starts_with('0') || !value.bytes().all(|b| b.is_ascii_digit())))
            {
                return Err("Option --pids-limit requires a positive integer or -1".into());
            }
            self.pids_limit = count;
        } else {
            let name = env_name(value);
            if name.is_empty() || name.contains('\0') {
                return Err("Option --env requires NAME or NAME=VALUE".into());
            }
            env.push(value.to_owned());
        }
        Ok(if inline.is_some() { 1 } else { 2 })
    }
}

/// Supply one-line inline values via a private Docker env file. The native
/// process environment remains available for values that the file cannot encode.
pub(crate) fn prepare_inline_environment(
    options: &crate::isolation::IsolationOptions,
) -> std::io::Result<(
    crate::isolation::IsolationOptions,
    Option<tempfile::NamedTempFile>,
)> {
    let mut launch = options.clone();
    launch.env.clear();
    let mut assignments = String::new();
    for name in env_names(&options.env) {
        let entry = options
            .env
            .iter()
            .rev()
            .find(|entry| env_name(entry) == name);
        if let Some(entry) = entry {
            let mut bytes = name.bytes();
            let shell_name = bytes
                .next()
                .is_some_and(|byte| byte == b'_' || byte.is_ascii_alphabetic())
                && bytes.all(|byte| byte == b'_' || byte.is_ascii_alphanumeric());
            if shell_name
                && entry.len() <= 32768
                && !entry.contains(['\r', '\n'])
                && entry.contains('=')
            {
                assignments.push_str(entry);
                assignments.push('\n');
            } else {
                launch.env.push(entry.clone());
            }
        }
    }
    if assignments.is_empty() {
        return Ok((launch, None));
    }
    let mut file = tempfile::Builder::new().prefix("start-env-").tempfile()?;
    std::io::Write::write_all(&mut file, assignments.as_bytes())?;
    launch
        .docker_launch
        .env_files
        .push(file.path().to_string_lossy().into());
    Ok((launch, Some(file)))
}

pub(crate) mod record_env {
    use super::*;
    use std::collections::HashMap;

    fn scrub_env_options(options: &mut HashMap<String, Value>) {
        if let Some(Value::Array(entries)) = options.get_mut("env") {
            let env: Vec<_> = entries
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            *entries = super::env_names(&env)
                .into_iter()
                .map(Value::String)
                .collect();
        }
    }

    pub(crate) fn serialize<S: serde::Serializer>(
        options: &HashMap<String, Value>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        if !options.contains_key("env") {
            return options.serialize(serializer);
        }
        let mut scrubbed = options.clone();
        scrub_env_options(&mut scrubbed);
        scrubbed.serialize(serializer)
    }

    pub(crate) fn deserialize<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<HashMap<String, Value>, D::Error> {
        let mut options = HashMap::deserialize(deserializer)?;
        scrub_env_options(&mut options);
        Ok(options)
    }
}
