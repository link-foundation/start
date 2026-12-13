use serde_json::{json, Value};
use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

fn command(root: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_start"));
    for (key, _) in env::vars_os() {
        if key.to_string_lossy().starts_with("START_") {
            command.env_remove(key);
        }
    }
    command
        .current_dir(root)
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("START_LOG_DIR", root.join("execution-logs"))
        .env("START_DISABLE_TRACKING", "1")
        .env("START_DISABLE_SUBSTITUTIONS", "1")
        .env("START_DISABLE_AUTO_ISSUE", "1")
        .env("START_DISABLE_LOG_UPLOAD", "1")
        .stdin(Stdio::null());
    command
}

fn capture_call(stream: &mut TcpStream) -> (String, Value) {
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    reader.read_line(&mut request_line).unwrap();
    let mut length = 0;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
            break;
        }
        if let Some((header, value)) = line.split_once(':') {
            if header.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().unwrap();
            }
        }
    }
    assert!(length < 4096);
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes).unwrap();
    (
        request_line.trim_end().to_owned(),
        serde_json::from_slice(&bytes).unwrap(),
    )
}

fn reply_to_calls(
    listener: TcpListener,
    endpoints: Value,
    observed: PathBuf,
    collection: PathBuf,
    finished: mpsc::Receiver<()>,
) -> Vec<(String, Value)> {
    let mut calls = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    let poll = Duration::from_millis(25);
    listener.set_nonblocking(true).unwrap();
    while Instant::now() < deadline {
        let mut stream = match listener.accept() {
            Ok((stream, _)) => stream,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if finished.recv_timeout(poll).is_ok() {
                    break;
                }
                continue;
            }
            Err(error) => panic!("mock listener: {error}"),
        };
        stream.set_nonblocking(false).unwrap();
        let call = capture_call(&mut stream);
        let expected = &endpoints[call.1["model"].as_str().unwrap()];
        // A synchronous mirror would wait for this receipt before running cat.
        let until = Instant::now() + Duration::from_secs(5);
        while !observed.exists() && Instant::now() < until {
            thread::sleep(poll);
        }
        let (status, body) = if !observed.exists() {
            (504, "primary command did not run")
        } else if collection.exists() {
            (500, "shadow wrote before command completion")
        } else {
            (
                expected["status"].as_u64().unwrap(),
                expected["body"].as_str().unwrap(),
            )
        };
        write!(
            stream,
            "HTTP/1.1 {status} Fixture\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        calls.push(call);
    }
    calls
}

#[test]
fn shadow_cli_matches_shared_contract() {
    let contracts: Value =
        serde_json::from_str(include_str!("../../parity/fixtures/contracts.json")).unwrap();
    let contract = &contracts["shadow-mode"];
    let argv: Vec<_> = contract["argv"]
        .as_array()
        .unwrap()
        .iter()
        .map(|arg| arg.as_str().unwrap())
        .collect();
    let request = argv.join(" ");
    let contents = contract["fileContents"].as_str().unwrap();
    for case in contract["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let sandbox = tempfile::tempdir().unwrap();
        let root = sandbox.path();
        fs::write(root.join("fixture.txt"), contents).unwrap();
        let config_dir = root.join("config/start-command");
        fs::create_dir_all(&config_dir).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        fs::write(
            config_dir.join("shadow.json"),
            r#"{"enabled":true,"targets":["formal-ai"]}"#,
        )
        .unwrap();
        let mut settings = case["config"]
            .as_str()
            .unwrap()
            .replace("@BASE@", &base)
            .into_bytes();
        if let Some(bytes) = case["trailingBytes"].as_array() {
            settings.extend(
                bytes
                    .iter()
                    .map(|byte| u8::try_from(byte.as_u64().unwrap()).unwrap()),
            );
        }
        if !settings.is_empty() {
            fs::write(config_dir.join("shadow.lino"), settings).unwrap();
        }
        let observed = root.join("observed.txt");
        let observed_by_server = observed.clone();
        let collection = root.join(case["expectedRoot"].as_str().unwrap());
        let endpoints = contract["endpoints"].clone();
        let (finished, done) = mpsc::channel();
        let server = thread::spawn(move || {
            reply_to_calls(listener, endpoints, observed_by_server, collection, done)
        });
        let mut start = command(root);
        if let Some(mode) = case["mode"].as_str() {
            start.env("START_SHADOW_MODE", mode);
        }
        if let Some(targets) = case["envTargets"].as_str() {
            start.env("START_SHADOW_TARGETS", targets);
        }
        if case["verbose"] == true {
            start.env("START_VERBOSE", "1");
        }
        if case["flag"] == true {
            start.arg("--shadow");
        }
        let output = start.arg("--").args(&argv).output().unwrap();
        let _ = finished.send(());
        let mut calls = server.join().unwrap();
        assert!(
            output.status.success(),
            "{name}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            String::from_utf8_lossy(&output.stdout).contains(contents),
            "{name}"
        );
        let stderr = String::from_utf8_lossy(&output.stderr);
        for diagnostic in [
            "[shadow] invalid shadow.lino; expected a shadow: definition",
            "[shadow] could not read shadow.lino",
        ] {
            assert_eq!(
                stderr.contains(diagnostic),
                case["expectedDiagnostic"].as_str() == Some(diagnostic),
                "{name}"
            );
        }
        assert!(observed.exists(), "{name}");
        calls.sort_by(|a, b| a.0.cmp(&b.0));
        let targets = case["expectedTargets"].as_array().unwrap();
        assert_eq!(calls.len(), targets.len(), "{name}");
        let task = root
            .join(case["expectedRoot"].as_str().unwrap())
            .join(contract["taskName"].as_str().unwrap());
        if targets.is_empty() {
            assert!(!task.exists(), "{name}");
            continue;
        }
        assert_eq!(
            fs::read_to_string(task.join("prompt.md")).unwrap(),
            format!("# {request}\n\n```text\n{request}\n```\n")
        );
        for (target, (line, body)) in targets.iter().zip(calls) {
            let target = target.as_str().unwrap();
            assert_eq!(line, format!("POST /{target}/chat/completions HTTP/1.1"));
            assert_eq!(
                body,
                json!({"model": target, "messages": [{"role": "user", "content": request}]})
            );
            let files: Vec<_> = fs::read_dir(task.join(target))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(files.len(), 1);
            let log_path = files[0].path();
            assert_eq!(log_path.extension().unwrap(), "log");
            let log = fs::read_to_string(log_path).unwrap();
            let expected = &contract["endpoints"][target];
            assert!(
                log.contains(&format!(
                    "Status: {}\n\n{}",
                    expected["status"],
                    expected["body"].as_str().unwrap()
                )),
                "{name}: {log}"
            );
        }
    }
}

#[test]
fn shadow_library_skips_a_nested_command() {
    assert!(start_command::shadow_cli::start_shadow(true, true, &[]).is_none());
}

#[test]
fn shadow_filesystem_failure_preserves_exit_status() {
    let sandbox = tempfile::tempdir().unwrap();
    let root = sandbox.path();
    let blocked = root.join("blocked");
    fs::write(&blocked, "regular file").unwrap();
    let mut child = command(root)
        .env("START_SHADOW_MODE", "1")
        .env("START_SHADOW_LOG_DIR", &blocked)
        .args(["--", "exit 7"])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while child.try_wait().unwrap().is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            child.wait().unwrap();
            panic!("start did not finish after a rejected shadow directory");
        }
        thread::sleep(Duration::from_millis(25));
    }
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(7));
    assert!(String::from_utf8_lossy(&output.stderr).contains("[shadow] could not save logs:"));
}

#[test]
fn overlapping_launches_keep_each_receipt_for_colliding_slugs() {
    let sandbox = tempfile::tempdir().unwrap();
    let root = sandbox.path();
    let children: Vec<_> = ["echo wow", "echo wow", "echo wow!"]
        .into_iter()
        .map(|task| {
            command(root)
                .env("START_SHADOW_MODE", "1")
                .env("START_SHADOW_TARGETS", "qwen")
                .args(["--", task])
                .stdout(Stdio::null())
                .spawn()
                .unwrap()
        })
        .collect();
    for mut child in children {
        assert!(child.wait().unwrap().success());
    }
    let collection = root.join(".start-shadow");
    assert_eq!(fs::read_dir(&collection).unwrap().count(), 2);
    let mut counts = std::collections::BTreeMap::new();
    for name in ["echo-wow", "echo-wow-2"] {
        let task = collection.join(name);
        let prompt = fs::read_to_string(task.join("prompt.md")).unwrap();
        let logs: Vec<_> = fs::read_dir(task.join("qwen"))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(fs::read_to_string(logs[0].path())
            .unwrap()
            .contains("Error: endpoint not configured"));
        counts.insert(prompt.lines().next().unwrap().to_owned(), logs.len());
    }
    assert_eq!(counts.get("# echo wow"), Some(&2));
    assert_eq!(counts.get("# echo wow!"), Some(&1));
}
