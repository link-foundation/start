//! Per-task natural-language prompts and target receipts. Mirrors js/src/lib/natural-language-mode.js.
use crate::natural_language_config::NaturalLanguageConfig;
use chrono::Utc;
use serde_json::json;
use std::{
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::mpsc::Receiver,
    thread,
};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use uuid::Uuid;

const MAX_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;
const SEPARATOR: &str = "==================================================";
const SLUG_BYTE_LIMIT: usize = 255;
const TRUNCATION_MARKER: &str = "-_-";

fn timestamp() -> String {
    Utc::now().format("%Y-%m-%d %H:%M:%S%.3f").to_string()
}

fn slugify_request(request: &str) -> String {
    let slug = request
        .to_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    if slug.is_empty() {
        return "task".to_owned();
    }
    let reserved = matches!(slug.as_str(), "con" | "prn" | "aux" | "nul")
        || (slug.len() == 4
            && (slug.starts_with("com") || slug.starts_with("lpt"))
            && matches!(slug.as_bytes()[3], b'1'..=b'9'));
    if reserved {
        return format!("task-{slug}");
    }
    if slug.len() <= SLUG_BYTE_LIMIT {
        return slug;
    }
    slug_truncated(&slug)
}

/// Shorten an over-long slug to the 255-byte filename limit by keeping the
/// leading and trailing words and omitting the middle, marked with '-_-'.
fn slug_truncated(slug: &str) -> String {
    let words: Vec<&str> = slug.split('-').collect();
    let mut keep = (words.len() / 2).min(SLUG_BYTE_LIMIT.div_ceil(4));
    while keep > 0 {
        let candidate = format!(
            "{}{TRUNCATION_MARKER}{}",
            words[..keep].join("-"),
            words[words.len() - keep..].join("-")
        );
        if candidate.len() <= SLUG_BYTE_LIMIT {
            return candidate;
        }
        keep -= 1;
    }
    let limit = SLUG_BYTE_LIMIT - TRUNCATION_MARKER.len();
    let mut end = limit.min(slug.len());
    while end > 0 && !slug.is_char_boundary(end) {
        end -= 1;
    }
    slug[..end].to_owned()
}

fn log_dir(config: &NaturalLanguageConfig) -> io::Result<PathBuf> {
    match (&config.pr_dir, &config.log_dir) {
        (Some(pr), Some(log)) if !log.is_absolute() => Ok(pr.join(log)),
        (_, Some(log)) => Ok(log.clone()),
        (Some(pr), None) => Ok(pr.clone()),
        (None, None) => Ok(env::current_dir()?.join(".start-nl")),
    }
}

fn publish_new_file(dir: &Path, file_name: &str, text: &str) -> io::Result<()> {
    // tempfile 3.27 passes both paths directly to Win32 when persisting
    // (Stebalien/tempfile#444). Use the existing directory's extended-length
    // path for both names, even when only the destination exceeds MAX_PATH.
    #[cfg(windows)]
    let dir = &fs::canonicalize(dir)?;
    let mut temporary = tempfile::NamedTempFile::new_in(dir)?;
    temporary.write_all(text.as_bytes())?;
    temporary
        .persist_noclobber(dir.join(file_name))
        .map_err(|error| error.error)?;
    Ok(())
}

fn claim_task_dir(root: &Path, request: &str) -> io::Result<(PathBuf, String)> {
    let base = slugify_request(request);
    let markdown = format!("# {request}\n\n```text\n{request}\n```\n");
    for suffix in 1..=u64::MAX {
        let name = if suffix == 1 {
            base.clone()
        } else {
            let ending = format!("-{suffix}");
            let stem = &base[..base.len().min(SLUG_BYTE_LIMIT - ending.len())];
            format!("{stem}{ending}")
        };
        let dir = root.join(&name);
        if fs::symlink_metadata(&dir).is_ok_and(|item| !item.is_dir()) {
            continue;
        }
        let prompt_path = dir.join("prompt.md");
        loop {
            match fs::symlink_metadata(&prompt_path) {
                Ok(metadata) if metadata.is_file() => match fs::read(&prompt_path) {
                    Ok(existing) if existing == markdown.as_bytes() => return Ok((dir, name)),
                    Ok(_) => break,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                    Err(error) => return Err(error),
                },
                Ok(_) => break,
                Err(error) if error.kind() == io::ErrorKind::NotADirectory => {
                    // A suffix helps only when this candidate is occupied.
                    fs::symlink_metadata(&dir)?;
                    break;
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            fs::create_dir_all(&dir)?;
            // Publish a complete prompt without replacing another process's claim.
            match publish_new_file(&dir, "prompt.md", &markdown) {
                Ok(()) => return Ok((dir, name)),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
    }
    Err(io::Error::other("no available task folder"))
}

fn post_chat_completion(
    base_url: &str,
    target: &str,
    request: &str,
    config: &NaturalLanguageConfig,
) -> Result<(u16, String), ureq::Error> {
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(config.timeout()))
        .http_status_as_error(false)
        .max_redirects(20)
        .proxy(None)
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .build()
        .new_agent();
    let url = format!("{}/chat/completions", base_url.trim_end_matches('/'));
    let mut payload = json!({"model": target, "messages": [{"role": "user", "content": request}]});
    let target_env: std::collections::BTreeMap<_, _> =
        config.target_env_for(target).into_iter().collect();
    if !target_env.is_empty() {
        payload["env"] = json!(target_env);
    }
    let body = payload.to_string();
    let mut response = agent
        .post(url)
        .content_type("application/json")
        .send(body.as_bytes())?;
    let status = response.status().as_u16();
    let mut bytes = Vec::new();
    response
        .body_mut()
        .with_config()
        .limit(MAX_RESPONSE_BYTES)
        .reader()
        .read_to_end(&mut bytes)?;
    let utf8_bom = [0xef, 0xbb, 0xbf];
    let bytes = bytes.strip_prefix(&utf8_bom).unwrap_or(&bytes);
    Ok((status, String::from_utf8_lossy(bytes).into_owned()))
}

/// Display text for a target response: the chat message content when the body
/// is an OpenAI-shaped JSON reply, otherwise the raw body text.
fn response_text(body: &str) -> String {
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(body) {
        if let Some(content) = value["choices"][0]["message"]["content"].as_str() {
            return content.trim().to_owned();
        }
    }
    body.trim().to_owned()
}

/// What one natural-language run produced, for the caller to report.
pub(crate) struct NaturalLanguageSummary {
    pub task_dir: Option<PathBuf>,
    pub outcomes: Vec<(String, String)>,
    /// Targets whose receipt did not complete (empty response), so a failed
    /// run is never reported as fully confirmed. Mirrors the JavaScript
    /// failure status line in js/src/lib/natural-language-summary.js.
    pub failed: Vec<String>,
}

struct NaturalLanguageRun<'a> {
    task_dir: &'a Path,
    task_name: &'a str,
    request: &'a str,
    started_at: String,
    stamp: String,
}

struct TargetReceipt<'a> {
    target: &'a str,
    endpoint: Option<&'a str>,
    text: String,
    response: String,
}

fn endpoint_for<'a>(target: &str, config: &'a NaturalLanguageConfig) -> Option<&'a str> {
    match target {
        "formal-ai" => config.formal_ai_base_url.as_deref(),
        "qwen" => config.qwen_base_url.as_deref(),
        _ => None,
    }
}

fn receive_target<'a>(
    target: &'a str,
    endpoint: Option<&'a str>,
    request: &str,
    config: &NaturalLanguageConfig,
) -> TargetReceipt<'a> {
    let (text, response) = match endpoint {
        None => ("Error: endpoint not configured\n".to_owned(), String::new()),
        Some(url) => {
            eprintln!("[natural-language] contacting {target}");
            match post_chat_completion(url, target, request, config) {
                Ok((status, body)) if body.is_empty() => {
                    (format!("Status: {status}\n"), String::new())
                }
                Ok((status, body)) => (
                    format!("Status: {status}\n\n{body}\n"),
                    response_text(&body),
                ),
                Err(error) => (format!("Error: {error}\n"), String::new()),
            }
        }
    };
    TargetReceipt {
        target,
        endpoint,
        text,
        response,
    }
}

impl NaturalLanguageRun<'_> {
    fn save_target_log(&self, receipt: &TargetReceipt<'_>) -> io::Result<()> {
        let TargetReceipt {
            target,
            endpoint,
            text,
            ..
        } = receipt;
        let target_dir = self.task_dir.join(target);
        fs::create_dir_all(&target_dir)?;
        if !fs::symlink_metadata(&target_dir)?.is_dir() {
            return Err(io::Error::other("invalid target log directory"));
        }
        let task = self.task_name;
        let request = self.request;
        let started_at = &self.started_at;
        let url = endpoint.unwrap_or("(not configured)");
        let log = format!(
            "=== Start Command Natural Language Log ===\nTimestamp: {started_at}\nTask: {task}\nTarget: {target}\nRequest: {request}\nEndpoint: {url}\n{SEPARATOR}\n\n{text}\n{SEPARATOR}\nFinished: {}\n",
            timestamp()
        );
        publish_new_file(&target_dir, &format!("{}.log", self.stamp), &log)
    }
}

pub(crate) fn run_natural_language_mode(
    config: &NaturalLanguageConfig,
    request: &str,
    wait_for_command: Receiver<()>,
) -> io::Result<NaturalLanguageSummary> {
    let started_at = timestamp();
    let stamp = format!(
        "{}-{}",
        Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ"),
        Uuid::new_v4()
    );
    let receipts: Vec<TargetReceipt<'_>> = if config.execution_mode == "parallel" {
        thread::scope(|scope| {
            let handles: Vec<_> = config
                .targets
                .iter()
                .map(|&target| {
                    let endpoint = endpoint_for(target, config);
                    thread::Builder::new().spawn_scoped(scope, move || {
                        receive_target(target, endpoint, request, config)
                    })
                })
                .collect();
            handles
                .into_iter()
                .filter_map(|handle| {
                    let result = handle.and_then(|worker| {
                        worker.join().map_err(|_| {
                            io::Error::other("natural-language target worker stopped unexpectedly")
                        })
                    });
                    if let Err(error) = &result {
                        eprintln!("[natural-language] could not get target receipt: {error}");
                    }
                    result.ok()
                })
                .collect()
        })
    } else {
        // Sequential is the default: each target answers in order (Formal AI
        // first, then Qwen double-checks), so the operational order always holds.
        let mut receipts = Vec::new();
        for &target in &config.targets {
            let endpoint = endpoint_for(target, config);
            receipts.push(receive_target(target, endpoint, request, config));
        }
        receipts
    };

    // Keep the command's workspace free of natural-language writes until it finishes.
    if wait_for_command.recv().is_err() {
        return Ok(NaturalLanguageSummary {
            task_dir: None,
            outcomes: Vec::new(),
            failed: Vec::new(),
        });
    }
    let root = log_dir(config)?;
    fs::create_dir_all(&root)?;
    let (task_dir, task_name) = claim_task_dir(&root, request)?;
    let run = NaturalLanguageRun {
        task_dir: &task_dir,
        task_name: &task_name,
        request,
        started_at,
        stamp,
    };
    let dataset = if let Some(pr) = &config.pr_dir {
        fs::create_dir_all(pr)?;
        if fs::canonicalize(pr)? != fs::canonicalize(&root)? {
            Some(claim_task_dir(pr, request)?)
        } else {
            None
        }
    } else {
        None
    };
    let mut outcomes = Vec::new();
    let mut failed = Vec::new();
    for receipt in receipts {
        run.save_target_log(&receipt)?;
        if let Some((dir, name)) = &dataset {
            NaturalLanguageRun {
                task_dir: dir,
                task_name: name,
                started_at: run.started_at.clone(),
                stamp: run.stamp.clone(),
                request,
            }
            .save_target_log(&receipt)?;
        }
        if receipt.response.trim().is_empty() {
            failed.push(receipt.target.to_owned());
        }
        outcomes.push((receipt.target.to_owned(), receipt.response));
    }
    if outcomes.len() != config.targets.len() {
        return Err(io::Error::other("incomplete natural-language receipts"));
    }
    Ok(NaturalLanguageSummary {
        task_dir: Some(task_dir),
        outcomes,
        failed,
    })
}
