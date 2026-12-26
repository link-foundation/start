//! Prepares logs and issue text for publication with
//! @link-foundation/sensitive-data-sanitizer, the sanitizer shared by
//! start-command, gh-upload-log and hive-mind (issue #250).
//!
//! The library CLI runs with `--credentials-only`, `--env-secrets` and
//! `--gh-config`; it streams the log from stdin, keeps invalid UTF-8 bytes and
//! writes a new private file atomically (`--output`). Its error messages are
//! value-free and only their `ERR_*` code is kept here. Both logs and issue
//! text allow NUL bytes (`--allow-binary`).
//!
//! Both runtimes preserve Authorization schemes, URL usernames and log bytes
//! outside redacted credentials. See js/src/lib/log-sanitizer.js.

use regex::bytes::Regex;
use std::ffi::OsString;
use std::fs::{self, DirBuilder, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::OnceLock;

pub const BLOCK_SIZE: usize = 64 * 1024;
const MARKER: &[u8] = b"[REDACTED]";
const COMMAND: &str = "sensitive-data-sanitizer";
/// The library version the JavaScript package depends on.
pub const PACKAGE: &str = "@link-foundation/sensitive-data-sanitizer@^2.3.2";
/// Requires the same verification engine as the JavaScript package.
pub const MINIMUM_VERSION: (u64, u64, u64) = (2, 3, 2);
/// Path of the library CLI to use instead of the one on PATH.
pub const OVERRIDE: &str = "START_SENSITIVE_DATA_SANITIZER";
const OPTIONS: [&str; 4] = [
    "--credentials-only",
    "--env-secrets",
    "--gh-config",
    "--allow-binary",
];

/// Value-free failure message: `code` is a fixed ERR_* name, never content.
pub(crate) fn blocked(code: &str, subject: &str) -> String {
    let action = if subject == "Log" {
        "upload"
    } else {
        "publication"
    };
    format!(
        "{} sanitization failed ({}); {} blocked.",
        subject, code, action
    )
}

/// The environment the library runs with: inherited, or exactly the given
/// variables (so tests control which credential-named values it masks).
enum Environment {
    Inherit,
    Explicit(Vec<(String, String)>),
}

impl Environment {
    fn get(&self, name: &str) -> Option<OsString> {
        match self {
            Self::Inherit => std::env::var_os(name),
            Self::Explicit(values) => values
                .iter()
                .find(|(key, _)| {
                    if cfg!(windows) {
                        key.eq_ignore_ascii_case(name)
                    } else {
                        key == name
                    }
                })
                .map(|(_, value)| value.into()),
        }
    }

    fn apply(&self, command: &mut Command) {
        if let Self::Explicit(values) = self {
            command.env_clear().envs(values.iter().cloned());
        }
    }
}

fn is_executable(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    metadata.is_file()
}

fn resolve(env: &Environment) -> Option<PathBuf> {
    if let Some(command) = env.get(OVERRIDE).filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(command));
    }
    // npm installs a .cmd shim on Windows next to a POSIX script of the bare
    // name; Rust runs .exe/.cmd/.bat files, with argument escaping for batch.
    let names: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat"]
    } else {
        &[""]
    };
    let path = env.get("PATH")?;
    std::env::split_paths(&path).find_map(|directory| {
        names
            .iter()
            .map(|extension| directory.join(format!("{}{}", COMMAND, extension)))
            .find(|candidate| is_executable(candidate))
    })
}

/// The library CLI: START_SENSITIVE_DATA_SANITIZER, else sensitive-data-sanitizer on PATH.
pub fn find_sanitizer() -> Option<PathBuf> {
    resolve(&Environment::Inherit)
}

/// `major.minor.patch` from `--version` output such as `0.12.1`.
pub fn parse_version(text: &str) -> Option<(u64, u64, u64)> {
    let mut parts = text.trim().split(['.', '-', '+']);
    let mut next = || parts.next()?.parse().ok();
    Some((next()?, next()?, next()?))
}

fn version_of(program: &Path) -> Option<(u64, u64, u64)> {
    let output = Command::new(program)
        .arg("--version")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_version(&String::from_utf8_lossy(&output.stdout))
}

/// A CLI that understands every option used here; an explicit override is
/// used as it is.
fn current_sanitizer() -> bool {
    if std::env::var_os(OVERRIDE).is_some_and(|value| !value.is_empty()) {
        return true;
    }
    find_sanitizer()
        .and_then(|program| version_of(&program))
        .is_some_and(|version| version >= MINIMUM_VERSION)
}

/// Install the library CLI with an available JavaScript package manager when
/// it is missing or older than MINIMUM_VERSION.
pub fn ensure_sanitizer_available() -> Result<(), String> {
    if current_sanitizer() {
        return Ok(());
    }
    let state = if find_sanitizer().is_some() {
        "is older than the required version"
    } else {
        "not found"
    };
    let npm = if cfg!(windows) { "npm.cmd" } else { "npm" };
    for command in ["bun", npm] {
        let available = Command::new(command)
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if !available {
            continue;
        }
        let args = ["install", "-g", PACKAGE];
        println!(
            "{} {}; installing with: {} {}",
            COMMAND,
            state,
            command,
            args.join(" ")
        );
        let installed = Command::new(command)
            .args(args)
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if installed && current_sanitizer() {
            return Ok(());
        }
    }
    let (major, minor, patch) = MINIMUM_VERSION;
    Err(format!(
        "{} {}.{}.{} or later is not installed and automatic installation did not make it available on PATH.",
        COMMAND, major, minor, patch
    ))
}

pub(crate) fn error_code(stderr: &[u8]) -> String {
    static CODE: OnceLock<Regex> = OnceLock::new();
    CODE.get_or_init(|| Regex::new(r"\bERR_[A-Z_]+\b").expect("static code rule"))
        .find(stderr)
        .map(|code| String::from_utf8_lossy(code.as_bytes()).into_owned())
        .unwrap_or_else(|| "ERR_SANITIZER".to_string())
}

fn sanitizer_command(env: &Environment, subject: &str) -> Result<Command, String> {
    let program = resolve(env).ok_or_else(|| blocked("ERR_UNAVAILABLE", subject))?;
    let mut command = Command::new(program);
    env.apply(&mut command);
    command.arg("redact").arg("-");
    Ok(command)
}

fn text_with(text: &str, env: &Environment) -> Result<String, String> {
    let fail = |code: &str| blocked(code, "Text");
    let input = text.as_bytes().to_vec();
    let mut child = sanitizer_command(env, "Text")?
        .args(OPTIONS)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| fail("ERR_UNAVAILABLE"))?;
    let Some(mut stdin) = child.stdin.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(fail("ERR_SANITIZER"));
    };
    let writer = std::thread::spawn(move || stdin.write_all(&input));
    let output = child.wait_with_output();
    let written = writer.join().map(|result| result.is_ok()).unwrap_or(false);
    let output = output.map_err(|_| fail("ERR_SANITIZER"))?;
    if !output.status.success() {
        return Err(fail(&error_code(&output.stderr)));
    }
    if !written {
        return Err(fail("ERR_SANITIZER"));
    }
    String::from_utf8(output.stdout).map_err(|_| fail("ERR_SANITIZER"))
}

/// Sanitize a short text, such as the failing command quoted in an issue.
pub fn sanitize_text(text: &str) -> Result<String, String> {
    text_with(text, &Environment::Inherit)
}

pub fn sanitize_text_with_env(
    text: &str,
    env: impl IntoIterator<Item = (String, String)>,
) -> Result<String, String> {
    text_with(text, &Environment::Explicit(env.into_iter().collect()))
}

#[derive(serde::Serialize)]
pub(crate) struct LogSource {
    pub path: String,
    pub header: Option<String>,
}

fn library_entry(program: &Path) -> Option<PathBuf> {
    let installed = fs::canonicalize(program).ok();
    let cli_package = installed
        .as_deref()
        .filter(|file| {
            file.file_name()
                .is_some_and(|name| name == "sensitive-data-sanitizer.js")
        })
        .and_then(Path::parent)
        .and_then(Path::parent)
        .map(Path::to_path_buf);
    let directory = program.parent()?;
    // npm's Windows shim is next to node_modules. Local .bin shims are
    // one level below it. Bun's global packages live under install/global.
    let package = "@link-foundation/sensitive-data-sanitizer";
    let bun = std::env::var_os("BUN_INSTALL")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".bun")))
        .map(|root| root.join("install/global/node_modules").join(package));
    [
        cli_package,
        Some(directory.join("node_modules").join(package)),
        directory.parent().map(|parent| parent.join(package)),
        bun,
    ]
    .into_iter()
    .flatten()
    .find_map(|root| {
        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(root.join("package.json")).ok()?).ok()?;
        let entry = root.join("src/index.js");
        (manifest["name"] == package
            && parse_version(manifest["version"].as_str()?)? >= MINIMUM_VERSION
            && entry.is_file())
        .then_some(entry)
    })
}

// Read source descriptors first, then open logs on demand. The same credential
// policy and record limit are used by sanitizeLogStream in JavaScript.
const STREAM_DRIVER: &str = r#"
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { open, stat } from 'node:fs/promises';
async function* readSources(sources) {
  for (const { path, header } of sources) {
    if (header !== null) yield Buffer.from(header);
    let handle;
    try {
      if (!path || !(await stat(path)).isFile()) throw new Error();
      handle = await open(path, 'r');
      yield* handle.createReadStream({ autoClose: false });
    } catch (error) {
      if (header !== null && (!path || error.code === 'ENOENT')) {
        yield Buffer.from(`Log file not found: ${path}\n`);
      } else {
        throw Object.assign(new Error(), { code: 'ERR_SOURCE' });
      }
    } finally {
      await handle?.close();
    }
  }
}
async function main() {
  const library = await import(pathToFileURL(process.argv[1]).href);
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const sources = JSON.parse(Buffer.concat(chunks).toString());
  const sanitizerOptions = {
    profile: 'publication',
    credentialsOnly: true,
    knownSecrets: [
      ...library.knownSecretsFromEnv(),
      ...await library.knownSecretsFromGitHubConfig(),
    ],
  };
  for await (const text of library.sanitizeStream(readSources(sources), {
    sanitizerOptions,
    allowBinary: true,
    maxTotalBytes: Number.MAX_SAFE_INTEGER,
    maxRecordBytes: 8 * 1024 * 1024,
    oversizedRecords: 'redact',
  })) {
    if (!process.stdout.write(library.encodeLogText(text))) {
      await once(process.stdout, 'drain');
    }
  }
}
main().catch(error => {
  const code = error?.code;
  process.stderr.write(/^ERR_[A-Z_]+$/.test(code) ? code : 'ERR_SANITIZER');
  process.exitCode = 1;
});
"#;

pub(crate) fn spawn_log_sanitizer(sources: &[LogSource]) -> Result<Child, String> {
    let unavailable = || blocked("ERR_UNAVAILABLE", "Log");
    let program = find_sanitizer().ok_or_else(unavailable)?;
    let entry = library_entry(&program).ok_or_else(unavailable)?;
    let input = serde_json::to_vec(sources).map_err(|_| blocked("ERR_SOURCE", "Log"))?;
    let launch = |runtime: &str| {
        Command::new(runtime)
            .args(["--input-type=module", "-e", STREAM_DRIVER])
            .arg(&entry)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
    };
    let mut child = launch("bun")
        .or_else(|_| launch("node"))
        .map_err(|_| unavailable())?;
    if child.stdin.take().unwrap().write_all(&input).is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return Err(unavailable());
    }
    Ok(child)
}

/// Private temporary copy; dropping it removes its file and directory.
pub struct PreparedLog {
    pub path: PathBuf,
    directory: PathBuf,
}

impl Drop for PreparedLog {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}

fn count_markers(path: &Path) -> std::io::Result<u64> {
    let mut file = File::open(path)?;
    let mut buffer = vec![0; BLOCK_SIZE];
    let mut text = Vec::new();
    let mut count = 0;
    loop {
        let length = file.read(&mut buffer)?;
        text.extend_from_slice(&buffer[..length]);
        let mut next = 0;
        while let Some(index) = text[next..]
            .windows(MARKER.len())
            .position(|window| window == MARKER)
        {
            count += 1;
            next += index + MARKER.len();
        }
        if length == 0 {
            return Ok(count);
        }
        let keep = next.max(text.len().saturating_sub(MARKER.len() - 1));
        text.drain(..keep);
    }
}

fn private_directory() -> Result<PathBuf, String> {
    let directory = std::env::temp_dir().join(format!("start-sanitized-{}", uuid::Uuid::new_v4()));
    let builder = DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = builder;
        builder.mode(0o700);
        builder
    };
    builder
        .create(&directory)
        .map_err(|_| blocked("ERR_PRIVATE_FILE", "Log"))?;
    Ok(directory)
}

fn log_with(source_path: &Path, env: &Environment, verbose: bool) -> Result<PreparedLog, String> {
    // Static messages keep paths and system error details out of the output.
    let directory = private_directory()?;
    let prepared = PreparedLog {
        path: directory.join("execution.log"),
        directory,
    };
    let target = prepared.path.clone();
    let source_error = |_| blocked("ERR_SOURCE", "Log");
    let source = File::open(source_path).map_err(source_error)?;
    let metadata = source.metadata().map_err(source_error)?;
    if !metadata.is_file() {
        return Err(blocked("ERR_SOURCE", "Log"));
    }
    let bytes = metadata.len();
    let output = sanitizer_command(env, "Log")?
        .arg("--stream")
        .args(OPTIONS)
        .arg("--max-bytes")
        .arg(bytes.max(1).to_string())
        .arg("--output")
        .arg(&target)
        .stdin(Stdio::from(source))
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|_| blocked("ERR_UNAVAILABLE", "Log"))?;
    if !output.status.success() {
        return Err(blocked(&error_code(&output.stderr), "Log"));
    }
    let metadata = fs::symlink_metadata(&target).map_err(|_| blocked("ERR_OUTPUT", "Log"))?;
    #[cfg(unix)]
    let private = {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o077 == 0
    };
    #[cfg(not(unix))]
    let private = true;
    if !metadata.is_file() || !private {
        return Err(blocked("ERR_OUTPUT", "Log"));
    }
    if verbose {
        let redactions = count_markers(&target)
            .unwrap_or(0)
            .saturating_sub(count_markers(source_path).unwrap_or(0));
        println!(
            "Prepared private sanitized log: {} bytes scanned, {} redactions.",
            bytes, redactions
        );
    }
    Ok(prepared)
}

fn report(result: Result<PreparedLog, String>, verbose: bool) -> Result<PreparedLog, String> {
    if let (Err(message), true) = (&result, verbose) {
        eprintln!("{}", message);
    }
    result
}

/// Create a private sanitized copy of a log. The source is never modified;
/// any failure removes the copy and returns a value-free message.
pub fn sanitize_log_to_temp(source_path: &Path, verbose: bool) -> Result<PreparedLog, String> {
    report(
        log_with(source_path, &Environment::Inherit, verbose),
        verbose,
    )
}

pub fn sanitize_log_to_temp_with_env(
    source_path: &Path,
    env: impl IntoIterator<Item = (String, String)>,
    verbose: bool,
) -> Result<PreparedLog, String> {
    let env = Environment::Explicit(env.into_iter().collect());
    report(log_with(source_path, &env, verbose), verbose)
}
