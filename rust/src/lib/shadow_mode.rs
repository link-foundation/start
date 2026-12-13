//! Per-task shadow prompts and target receipts. Mirrors js/src/lib/shadow-mode.js.
use crate::shadow_config::ShadowConfig;
use chrono::Utc;
use serde_json::json;
use std::{
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::mpsc::Receiver,
    thread,
    time::Duration,
};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use uuid::Uuid;

const MAX_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;
const SEPARATOR: &str = "==================================================";

fn timestamp() -> String {
    Utc::now().format("%Y-%m-%d %H:%M:%S%.3f").to_string()
}

fn slugify_request(request: &str) -> String {
    let folded = request.to_lowercase();
    let mut slug = folded
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    slug.truncate(60);
    slug.truncate(slug.trim_end_matches('-').len());
    let reserved = matches!(slug.as_str(), "con" | "prn" | "aux" | "nul")
        || (slug.len() == 4
            && (slug.starts_with("com") || slug.starts_with("lpt"))
            && matches!(slug.as_bytes()[3], b'1'..=b'9'));
    if reserved {
        return format!("task-{slug}");
    }
    match slug.len() {
        0 => "task".to_owned(),
        1 | 2 => {
            slug.insert_str(1, "-_-");
            slug
        }
        _ => slug,
    }
}

fn log_dir(config: &ShadowConfig) -> io::Result<PathBuf> {
    match (&config.pr_dir, &config.log_dir) {
        (Some(pr), Some(log)) if !log.is_absolute() => Ok(pr.join(log)),
        (_, Some(log)) => Ok(log.clone()),
        (Some(pr), None) => Ok(pr.clone()),
        (None, None) => Ok(env::current_dir()?.join(".start-shadow")),
    }
}

fn publish_new_file(dir: &Path, path: &Path, text: &str) -> io::Result<()> {
    let mut temporary = tempfile::NamedTempFile::new_in(dir)?;
    temporary.write_all(text.as_bytes())?;
    temporary
        .persist_noclobber(path)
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
            format!("{base}-{suffix}")
        };
        let dir = root.join(&name);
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
            match publish_new_file(&dir, &prompt_path, &markdown) {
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
) -> Result<(u16, String), ureq::Error> {
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(30)))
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
    let payload = json!({"model": target, "messages": [{"role": "user", "content": request}]});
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

struct ShadowRun<'a> {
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
}

fn receive_target<'a>(
    target: &'a str,
    endpoint: Option<&'a str>,
    request: &str,
) -> TargetReceipt<'a> {
    let text = match endpoint {
        None => "Error: endpoint not configured\n".to_owned(),
        Some(url) => {
            eprintln!("[shadow] {target}: {url}");
            match post_chat_completion(url, target, request) {
                Ok((status, body)) if body.is_empty() => format!("Status: {status}\n"),
                Ok((status, body)) => format!("Status: {status}\n\n{body}\n"),
                Err(error) => format!("Error: {error}\n"),
            }
        }
    };
    TargetReceipt {
        target,
        endpoint,
        text,
    }
}

impl ShadowRun<'_> {
    fn save_target_log(&self, receipt: TargetReceipt<'_>) -> io::Result<()> {
        let TargetReceipt {
            target,
            endpoint,
            text,
        } = receipt;
        let target_dir = self.task_dir.join(target);
        fs::create_dir_all(&target_dir)?;
        let path = target_dir.join(format!("{}.log", self.stamp));
        let task = self.task_name;
        let request = self.request;
        let started_at = &self.started_at;
        let url = endpoint.unwrap_or("(not configured)");
        let log = format!(
            "=== Start Command Shadow Log ===\nTimestamp: {started_at}\nTask: {task}\nTarget: {target}\nRequest: {request}\nEndpoint: {url}\n{SEPARATOR}\n\n{text}\n{SEPARATOR}\nFinished: {}\n",
            timestamp()
        );
        publish_new_file(&target_dir, &path, &log)
    }
}

pub(crate) fn run_shadow_mode(
    config: &ShadowConfig,
    request: &str,
    wait_for_command: Receiver<()>,
) -> io::Result<()> {
    let started_at = timestamp();
    let stamp = format!(
        "{}-{}",
        Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ"),
        Uuid::new_v4()
    );
    let receipts: Vec<_> = thread::scope(|scope| {
        let handles: Vec<_> = config
            .targets
            .iter()
            .map(|&target| {
                let endpoint = match target {
                    "formal-ai" => config.formal_ai_base_url.as_deref(),
                    "qwen" => config.qwen_base_url.as_deref(),
                    _ => None,
                };
                thread::Builder::new()
                    .spawn_scoped(scope, move || receive_target(target, endpoint, request))
            })
            .collect();
        handles
            .into_iter()
            .filter_map(|handle| {
                let result = handle.and_then(|worker| {
                    worker
                        .join()
                        .map_err(|_| io::Error::other("shadow target worker stopped unexpectedly"))
                });
                if let Err(error) = &result {
                    eprintln!("[shadow] could not get target receipt: {error}");
                }
                result.ok()
            })
            .collect()
    });

    // Keep the command's workspace free of shadow writes until it finishes.
    if wait_for_command.recv().is_err() {
        return Ok(());
    }
    let root = log_dir(config)?;
    fs::create_dir_all(&root)?;
    let (task_dir, task_name) = claim_task_dir(&root, request)?;
    let run = ShadowRun {
        task_dir: &task_dir,
        task_name: &task_name,
        request,
        started_at,
        stamp,
    };
    let mut saved = 0;
    for receipt in receipts {
        match run.save_target_log(receipt) {
            Ok(()) => saved += 1,
            Err(error) => eprintln!("[shadow] could not write target log: {error}"),
        }
    }
    println!(
        "[shadow] logged {saved} target(s) into {}",
        task_dir.display()
    );
    Ok(())
}
