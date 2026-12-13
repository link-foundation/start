//! Global shadow-mode configuration. Mirrors js/src/lib/shadow-config.js.
use links_notation::comments::strip_comments;
use lino_objects_codec::{decode_with_options, DecodeOptions, LinoValue as Value};
use std::{env, fs, path::PathBuf};

pub(crate) const TARGETS: [&str; 2] = ["formal-ai", "qwen"];

pub(crate) struct ShadowConfig {
    pub enabled: bool,
    pub targets: Vec<&'static str>,
    pub log_dir: Option<PathBuf>,
    pub pr_dir: Option<PathBuf>,
    pub formal_ai_base_url: Option<String>,
    pub qwen_base_url: Option<String>,
}

fn boolean(value: &Value) -> Option<bool> {
    match value {
        Value::Bool(enabled) => Some(*enabled),
        Value::Int(1) | Value::Float(1.0) => Some(true),
        Value::Int(0) | Value::Float(0.0) => Some(false),
        Value::String(text) => match text.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "on" | "yes" | "enabled" => Some(true),
            "0" | "false" | "off" | "no" | "disabled" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

fn text(value: &Value) -> Option<&str> {
    match value {
        Value::String(value) => Some(value),
        _ => None,
    }
}

fn targets(value: &Value) -> Option<Vec<&'static str>> {
    let mut result = Vec::new();
    let mut add = |item: &str| {
        if let Some(target) = TARGETS
            .iter()
            .copied()
            .find(|target| item.trim().eq_ignore_ascii_case(target))
        {
            if !result.contains(&target) {
                result.push(target);
            }
        }
    };
    match value {
        Value::Array(values) => values.iter().filter_map(text).for_each(add),
        Value::String(text) => text
            .split(|c: char| c == ',' || c.is_whitespace())
            .for_each(&mut add),
        _ => {}
    }
    (!result.is_empty()).then_some(result)
}

fn read_config(path: &std::path::Path, verbose: bool) -> Vec<(String, Value)> {
    let source = match fs::read_to_string(path) {
        Ok(source) => source,
        Err(error) => {
            if verbose && error.kind() != std::io::ErrorKind::NotFound {
                eprintln!("[shadow] could not read shadow.lino");
            }
            return Vec::new();
        }
    };
    let options = DecodeOptions {
        readable_only: true,
        reject_duplicate_keys: true,
        max_depth: Some(8),
    };
    if let Ok(Value::Object(fields)) = decode_with_options(&strip_comments(&source), options) {
        return fields;
    }
    if verbose {
        eprintln!("[shadow] invalid shadow.lino; expected a readable Links Notation object");
    }
    Vec::new()
}

impl ShadowConfig {
    pub(crate) fn load(verbose: bool) -> Self {
        let env_text = |name| env::var(name).ok().filter(|value| !value.is_empty());
        let config_path = env::var_os("XDG_CONFIG_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                let home_env = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
                env::var_os(home_env)
                    .filter(|home| !home.is_empty())
                    .map(PathBuf::from)
                    .or_else(dirs::home_dir)
                    .map(|home| home.join(".config"))
            })
            .map(|base| base.join("start-command").join("shadow.lino"));
        let fields = config_path
            .map(|path| read_config(&path, verbose))
            .unwrap_or_default();
        let file = |key| {
            fields
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value)
        };
        let setting = |name, key| {
            env_text(name).or_else(|| {
                file(key)
                    .and_then(text)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
            })
        };
        Self {
            enabled: env_text("START_SHADOW_MODE")
                .and_then(|value| boolean(&Value::String(value)))
                .or_else(|| file("enabled").and_then(boolean))
                .unwrap_or(false),
            targets: env_text("START_SHADOW_TARGETS")
                .and_then(|value| targets(&Value::String(value)))
                .or_else(|| file("targets").and_then(targets))
                .unwrap_or_else(|| TARGETS.to_vec()),
            log_dir: setting("START_SHADOW_LOG_DIR", "logDir").map(PathBuf::from),
            pr_dir: setting("START_SHADOW_PR_DIR", "prDir").map(PathBuf::from),
            formal_ai_base_url: setting("START_SHADOW_FORMAL_AI_BASE_URL", "formalAiBaseUrl"),
            qwen_base_url: setting("START_SHADOW_QWEN_BASE_URL", "qwenBaseUrl"),
        }
    }
}
