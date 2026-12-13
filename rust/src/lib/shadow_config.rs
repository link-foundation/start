//! Global shadow-mode configuration. Mirrors js/src/lib/shadow-config.js.
use serde_json::Value;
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
        Value::Number(number) if number.as_f64() == Some(1.0) => Some(true),
        Value::Number(number) if number.as_f64() == Some(0.0) => Some(false),
        Value::String(text) => match text.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "on" | "yes" | "enabled" => Some(true),
            "0" | "false" | "off" | "no" | "disabled" => Some(false),
            _ => None,
        },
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
        Value::Array(values) => values.iter().filter_map(Value::as_str).for_each(add),
        Value::String(text) => text
            .split(|c: char| c == ',' || c.is_whitespace())
            .for_each(&mut add),
        _ => {}
    }
    (!result.is_empty()).then_some(result)
}

impl ShadowConfig {
    pub(crate) fn load() -> Self {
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
            .map(|base| base.join("start-command").join("shadow.json"));
        let file: Value = config_path
            .and_then(|path| fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null);
        let setting = |name, key: &str| {
            env_text(name).or_else(|| {
                file[key]
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
            })
        };
        Self {
            enabled: env_text("START_SHADOW_MODE")
                .and_then(|value| boolean(&Value::String(value)))
                .or_else(|| boolean(&file["enabled"]))
                .unwrap_or(false),
            targets: env_text("START_SHADOW_TARGETS")
                .and_then(|value| targets(&Value::String(value)))
                .or_else(|| targets(&file["targets"]))
                .unwrap_or_else(|| TARGETS.to_vec()),
            log_dir: setting("START_SHADOW_LOG_DIR", "logDir").map(PathBuf::from),
            pr_dir: setting("START_SHADOW_PR_DIR", "prDir").map(PathBuf::from),
            formal_ai_base_url: setting("START_SHADOW_FORMAL_AI_BASE_URL", "formalAiBaseUrl"),
            qwen_base_url: setting("START_SHADOW_QWEN_BASE_URL", "qwenBaseUrl"),
        }
    }
}
