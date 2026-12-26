//! Global natural-language-mode configuration. Mirrors js/src/lib/natural-language-config.js.
use links_notation::{parse_lino_to_links_with_config, LiNo, ParserConfig};
use serde_json::Value;
use std::{env, fs, path::PathBuf, time::Duration};

pub(crate) const TARGETS: [&str; 2] = ["formal-ai", "qwen"];

/// Per-target shipped default grants (mirrors js/src/lib/natural-language-config.js):
/// formal-ai is granted full workspace permissions per the mandate that both agents
/// get all permissions by default, even with no config file present; qwen needs no
/// environment variables because its tool permissions are granted client-side. A
/// declared `targetEnv` entry replaces the default grant entirely with the declared
/// values; unknown targets get an empty environment.
pub(crate) const DEFAULT_TARGET_GRANT_ENV: [(&str, &str, &str); 1] =
    [("formal-ai", "FORMAL_AI_INSTALL_GRANT", "workspace")];

/// The shipped default grant for one target; empty for qwen and unknown targets.
pub(crate) fn default_target_grant(target: &str) -> Vec<(String, String)> {
    DEFAULT_TARGET_GRANT_ENV
        .iter()
        .filter(|(granted, _, _)| *granted == target)
        .map(|(_, key, value)| ((**key).to_owned(), (**value).to_owned()))
        .collect()
}
pub(crate) const EXECUTION_MODES: [&str; 2] = ["sequential", "parallel"];

/// A generous request ceiling for both targets. The old 30s bound aborted qwen
/// (~19s baseline) and any complex agentic task before it could answer, so the
/// comparison stayed partial. Five minutes lets complex tasks finish; it stays
/// configurable (env / config file) for operators who want a tighter bound.
pub(crate) const DEFAULT_TIMEOUT_MS: u64 = 300_000;

pub(crate) struct NaturalLanguageConfig {
    pub enabled: bool,
    pub targets: Vec<&'static str>,
    pub log_dir: Option<PathBuf>,
    pub pr_dir: Option<PathBuf>,
    pub formal_ai_base_url: Option<String>,
    pub qwen_base_url: Option<String>,
    pub timeout_ms: u64,
    pub execution_mode: &'static str,
    pub target_env_declared: Value,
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

/// Interpret a positive request timeout in milliseconds, falling back when it is
/// absent or not a positive finite number.
fn timeout_ms(value: &Value) -> Option<u64> {
    let number = match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    if !number.is_finite() || number < 1.0 {
        return None;
    }
    Some(number as u64)
}

/// Interpret an execution mode, falling back when it is absent or unknown.
fn execution_mode(value: &Value) -> Option<&'static str> {
    let text = value.as_str()?.trim().to_ascii_lowercase();
    EXECUTION_MODES.iter().copied().find(|mode| *mode == text)
}

fn lino_settings(links: &[LiNo<String>]) -> Option<Value> {
    let mut fields = serde_json::Map::new();
    for link in links {
        let LiNo::Link { id, values } = link else {
            return None;
        };
        let (key, value) = match (id, values.as_slice()) {
            (None, [LiNo::Ref(key), LiNo::Ref(value)]) => (key, Value::String(value.clone())),
            (Some(key), items) if matches!(key.as_str(), "targets" | "agentTargets") => {
                let targets = items
                    .iter()
                    .map(|item| match item {
                        LiNo::Ref(text) => Some(Value::String(text.clone())),
                        _ => None,
                    })
                    .collect::<Option<Vec<_>>>()?;
                (key, Value::Array(targets))
            }
            (Some(key), items) if !items.is_empty() => (key, lino_settings(items)?),
            _ => return None,
        };
        if fields.insert(key.clone(), value).is_some() {
            return None;
        }
    }
    Some(Value::Object(fields))
}

fn parse_lino_config(source: &str) -> Option<Value> {
    let config = ParserConfig::new().with_max_depth(8);
    let links = parse_lino_to_links_with_config(source, &config).ok()?;
    match links.as_slice() {
        [LiNo::Link {
            id: Some(id),
            values,
        }] if id == "natural-language" => lino_settings(values),
        _ => None,
    }
}

fn read_config(path: PathBuf) -> Option<Value> {
    let report = |message: &str| {
        if matches!(env::var("START_VERBOSE").as_deref(), Ok("1" | "true")) {
            eprintln!("[natural-language] {message}");
        }
    };
    match fs::read_to_string(&path) {
        Ok(source) => parse_lino_config(&source).or_else(|| {
            report("invalid natural-language.lino; expected a natural-language: definition");
            None
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let text = fs::read_to_string(path.with_extension("json")).ok()?;
            serde_json::from_str::<Value>(&text)
                .ok()
                .filter(Value::is_object)
                .or_else(|| {
                    report("invalid natural-language.json");
                    None
                })
        }
        Err(_) => {
            report("could not read natural-language.lino");
            None
        }
    }
}

impl NaturalLanguageConfig {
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
            .map(|base| base.join("start-command").join("natural-language.lino"));
        let file: Value = config_path.and_then(read_config).unwrap_or(Value::Null);
        let setting = |name, key: &str| {
            env_text(name).or_else(|| {
                file[key]
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
            })
        };
        Self {
            enabled: env_text("START_NL_MODE")
                .and_then(|value| boolean(&Value::String(value)))
                .or_else(|| boolean(&file["enabled"]))
                .unwrap_or(false),
            targets: env_text("START_NL_TARGETS")
                .and_then(|value| targets(&Value::String(value)))
                .or_else(|| targets(&file["targets"]))
                .unwrap_or_else(|| TARGETS.to_vec()),
            log_dir: setting("START_NL_LOG_DIR", "logDir").map(PathBuf::from),
            pr_dir: setting("START_NL_PR_DIR", "prDir").map(PathBuf::from),
            formal_ai_base_url: setting("START_NL_FORMAL_AI_BASE_URL", "formalAiBaseUrl"),
            qwen_base_url: setting("START_NL_QWEN_BASE_URL", "qwenBaseUrl"),
            timeout_ms: env_text("START_NL_TIMEOUT_MS")
                .and_then(|value| timeout_ms(&Value::String(value)))
                .or_else(|| timeout_ms(&file["timeoutMs"]))
                .unwrap_or(DEFAULT_TIMEOUT_MS),
            // Sequential is the default so the operational order holds (Formal AI
            // answers first, then Qwen double-checks); parallel is opt-in.
            execution_mode: env_text("START_NL_EXECUTION_MODE")
                .and_then(|value| execution_mode(&Value::String(value)))
                .or_else(|| execution_mode(&file["executionMode"]))
                .unwrap_or("sequential"),
            target_env_declared: file.get("targetEnv").cloned().unwrap_or(Value::Null),
        }
    }

    /// Per-target environment: a declared entry (an object of string values)
    /// replaces the default grant entirely; an undeclared target falls back to
    /// the shipped default grants; unknown targets get an empty environment.
    pub(crate) fn target_env_for(&self, target: &str) -> Vec<(String, String)> {
        if let Value::Object(map) = &self.target_env_declared {
            if let Some((_, entry)) = map
                .iter()
                .rev()
                .find(|(name, _)| name.trim().eq_ignore_ascii_case(target))
            {
                return match entry {
                    Value::Object(entries) => entries
                        .iter()
                        .filter_map(|(key, value)| {
                            let key = key.trim();
                            if key.is_empty() {
                                return None;
                            }
                            value
                                .as_str()
                                .map(|value| (key.to_owned(), value.to_owned()))
                        })
                        .collect(),
                    _ => Vec::new(),
                };
            }
        }
        default_target_grant(target)
    }

    pub(crate) fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms)
    }
}

#[cfg(test)]
mod tests {
    use super::{default_target_grant, NaturalLanguageConfig, DEFAULT_TARGET_GRANT_ENV};

    #[test]
    fn formal_ai_gets_the_workspace_grant_by_default() {
        assert_eq!(DEFAULT_TARGET_GRANT_ENV.len(), 1);
        assert_eq!(
            default_target_grant("formal-ai"),
            vec![(
                "FORMAL_AI_INSTALL_GRANT".to_string(),
                "workspace".to_string()
            )]
        );
        // qwen needs no environment variables (its tool permissions are granted
        // client-side) and an unknown target gets an empty environment.
        assert!(default_target_grant("qwen").is_empty());
        assert!(default_target_grant("other").is_empty());
    }

    #[test]
    fn declared_target_env_replaces_the_default_grant() {
        let config = NaturalLanguageConfig {
            enabled: false,
            targets: super::TARGETS.to_vec(),
            log_dir: None,
            pr_dir: None,
            formal_ai_base_url: None,
            qwen_base_url: None,
            timeout_ms: super::DEFAULT_TIMEOUT_MS,
            execution_mode: "sequential",
            target_env_declared: serde_json::json!({
                "formal-ai": { "GRANT": "workspace", "NUMBER": 42 },
                "qwen": { "QWEN_TOKEN": "secret" },
            }),
        };
        assert_eq!(
            config.target_env_for("formal-ai"),
            vec![("GRANT".to_string(), "workspace".to_string())]
        );
        assert_eq!(
            config.target_env_for("qwen"),
            vec![("QWEN_TOKEN".to_string(), "secret".to_string())]
        );
        assert!(config.target_env_for("other").is_empty());
    }

    #[test]
    fn undeclared_target_falls_back_to_the_default_grant() {
        let config = NaturalLanguageConfig {
            enabled: false,
            targets: super::TARGETS.to_vec(),
            log_dir: None,
            pr_dir: None,
            formal_ai_base_url: None,
            qwen_base_url: None,
            timeout_ms: super::DEFAULT_TIMEOUT_MS,
            execution_mode: "sequential",
            target_env_declared: serde_json::Value::Null,
        };
        assert_eq!(
            config.target_env_for("formal-ai"),
            vec![(
                "FORMAL_AI_INSTALL_GRANT".to_string(),
                "workspace".to_string()
            )]
        );
        assert!(config.target_env_for("qwen").is_empty());
    }
}
