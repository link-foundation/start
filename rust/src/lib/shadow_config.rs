//! Global shadow-mode configuration. Mirrors js/src/lib/shadow-config.js.
use links_notation::{parse_lino_to_links_with_config, LiNo, ParserConfig};
use std::{collections::HashMap, env, fs, path::PathBuf};

pub(crate) const TARGETS: [&str; 2] = ["formal-ai", "qwen"];

pub(crate) struct ShadowConfig {
    pub enabled: bool,
    pub targets: Vec<&'static str>,
    pub log_dir: Option<PathBuf>,
    pub pr_dir: Option<PathBuf>,
    pub formal_ai_base_url: Option<String>,
    pub qwen_base_url: Option<String>,
}

fn boolean(value: &str) -> Option<bool> {
    match value.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "on" | "yes" | "enabled" => Some(true),
        "0" | "false" | "off" | "no" | "disabled" => Some(false),
        _ => None,
    }
}

fn text(value: &LiNo<String>) -> Option<&str> {
    match value {
        LiNo::Ref(value) => Some(value),
        _ => None,
    }
}

fn split_targets(value: &str) -> impl Iterator<Item = &str> {
    value.split(|c: char| c == ',' || c.is_whitespace())
}

fn targets(values: impl IntoIterator<Item = impl AsRef<str>>) -> Option<Vec<&'static str>> {
    let mut result = Vec::new();
    for item in values {
        if let Some(target) = TARGETS
            .iter()
            .copied()
            .find(|target| item.as_ref().trim().eq_ignore_ascii_case(target))
        {
            if !result.contains(&target) {
                result.push(target);
            }
        }
    }
    (!result.is_empty()).then_some(result)
}

fn parse_config(source: &str) -> Option<HashMap<String, LiNo<String>>> {
    let config = ParserConfig::new().with_max_depth(8);
    let mut links = parse_lino_to_links_with_config(source, &config).ok()?;
    if links.len() != 1 {
        return None;
    }
    let LiNo::Link {
        id: Some(id),
        values,
    } = links.pop()?
    else {
        return None;
    };
    if id != "shadow" {
        return None;
    }
    let mut settings = HashMap::new();
    for child in values {
        let LiNo::Link { id, mut values } = child else {
            return None;
        };
        let (key, value) = match id {
            Some(key) if key == "targets" && values.iter().all(|value| text(value).is_some()) => {
                (key, LiNo::Link { id: None, values })
            }
            None if matches!(values.as_slice(), [LiNo::Ref(_), LiNo::Ref(_)]) => {
                let value = values.pop()?;
                let LiNo::Ref(key) = values.pop()? else {
                    return None;
                };
                (key, value)
            }
            _ => return None,
        };
        if settings.insert(key, value).is_some() {
            return None;
        }
    }
    Some(settings)
}

fn read_config(path: &std::path::Path, verbose: bool) -> HashMap<String, LiNo<String>> {
    let source = match fs::read_to_string(path) {
        Ok(source) => source,
        Err(error) => {
            if verbose && error.kind() != std::io::ErrorKind::NotFound {
                eprintln!("[shadow] could not read shadow.lino");
            }
            return HashMap::new();
        }
    };
    if let Some(settings) = parse_config(&source) {
        return settings;
    }
    if verbose {
        eprintln!("[shadow] invalid shadow.lino; expected a shadow: definition");
    }
    HashMap::new()
}

impl ShadowConfig {
    pub(crate) fn load() -> Self {
        let verbose = env::var("START_VERBOSE").is_ok_and(|value| value == "1" || value == "true");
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
        let file = |key| fields.get(key).and_then(text);
        let setting = |name, key| {
            env_text(name).or_else(|| {
                file(key)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
            })
        };
        Self {
            enabled: env_text("START_SHADOW_MODE")
                .as_deref()
                .and_then(boolean)
                .or_else(|| file("enabled").and_then(boolean))
                .unwrap_or(false),
            targets: env_text("START_SHADOW_TARGETS")
                .and_then(|value| targets(split_targets(&value)))
                .or_else(|| match fields.get("targets")? {
                    LiNo::Ref(value) => targets(split_targets(value)),
                    LiNo::Link { values, .. } => targets(values.iter().filter_map(text)),
                })
                .unwrap_or_else(|| TARGETS.to_vec()),
            log_dir: setting("START_SHADOW_LOG_DIR", "logDir").map(PathBuf::from),
            pr_dir: setting("START_SHADOW_PR_DIR", "prDir").map(PathBuf::from),
            formal_ai_base_url: setting("START_SHADOW_FORMAL_AI_BASE_URL", "formalAiBaseUrl"),
            qwen_base_url: setting("START_SHADOW_QWEN_BASE_URL", "qwenBaseUrl"),
        }
    }
}
