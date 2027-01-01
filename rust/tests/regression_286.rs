use serde_json::{json, Value};
use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    process::Command,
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
        .stdin(std::process::Stdio::null());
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
        let (status, body) = (
            expected["status"].as_u64().unwrap(),
            expected["body"].as_str().unwrap(),
        );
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
fn natural_language_cli_matches_shared_contract() {
    let contracts: Value =
        serde_json::from_str(include_str!("../../parity/fixtures/contracts.json")).unwrap();
    let contract = &contracts["natural-language-mode"];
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
        let mut bytes = case["config"]
            .as_str()
            .unwrap()
            .replace("@BASE@", &base)
            .into_bytes();
        if let Some(trailing) = case["trailingBytes"].as_array() {
            bytes.extend(
                trailing
                    .iter()
                    .map(|byte| u8::try_from(byte.as_u64().unwrap()).unwrap()),
            );
        }
        let file = if case["json"] == true {
            "natural-language.json"
        } else {
            "natural-language.lino"
        };
        fs::write(config_dir.join(file), bytes).unwrap();
        let observed = root.join("observed.txt");
        let endpoints = contract["endpoints"].clone();
        let (finished, done) = mpsc::channel();
        let server = thread::spawn(move || reply_to_calls(listener, endpoints, done));
        let mut start = command(root);
        if let Some(mode) = case["mode"].as_str() {
            start.env("START_NL_MODE", mode);
        }
        if let Some(targets) = case["envTargets"].as_str() {
            start.env("START_NL_TARGETS", targets);
        }
        if case["verbose"] == true {
            start.env("START_VERBOSE", "1");
        }
        if case["flag"] == true {
            start.arg("--natural-language");
        }
        let output = start.arg("--").args(&argv).output().unwrap();
        let _ = finished.send(());
        let mut calls = server.join().unwrap();
        assert!(
            output.status.success(),
            "{name}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        if let Some(message) = case["expectedDiagnostic"].as_str() {
            assert!(
                String::from_utf8_lossy(&output.stderr).contains(message),
                "{name}"
            );
        }
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let targets = case["expectedTargets"].as_array().unwrap();
        let task = root
            .join(case["expectedRoot"].as_str().unwrap())
            .join(contract["taskName"].as_str().unwrap());
        if targets.is_empty() {
            // Mode off: the input runs as a real shell command (default mode).
            assert!(stdout.contains(contents), "{name}");
            assert!(observed.exists(), "{name}");
            assert_eq!(calls.len(), 0, "{name}");
            assert!(!task.exists(), "{name}");
            continue;
        }
        // Mode on: the input is natural language; the shell contract does not run.
        assert!(!observed.exists(), "{name}");
        calls.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(calls.len(), targets.len(), "{name}");
        assert_eq!(
            fs::read_to_string(task.join("prompt.md")).unwrap(),
            format!("# {request}\n\n```text\n{request}\n```\n")
        );
        for (target, (line, body)) in targets.iter().zip(calls) {
            let target = target.as_str().unwrap();
            assert_eq!(line, format!("POST /{target}/chat/completions HTTP/1.1"));
            // The shipped default per-target env grants (mirrored from
            // js/src/lib/natural-language-config.js DEFAULT_TARGET_GRANTS): formal-ai
            // carries the workspace install grant in the request body; qwen and
            // unknown targets carry none.
            let mut expected_body =
                json!({"model": target, "messages": [{"role": "user", "content": request}]});
            if target == "formal-ai" {
                expected_body["env"] = case
                    .get("grant")
                    .cloned()
                    .unwrap_or_else(|| json!({"FORMAL_AI_INSTALL_GRANT": "workspace"}));
            }
            assert_eq!(body, expected_body);
            let expected = &contract["endpoints"][target];
            assert!(
                stdout.contains(expected["body"].as_str().unwrap()),
                "{name}: {stdout}"
            );
            let files: Vec<_> = fs::read_dir(task.join(target))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(files.len(), 1);
            let log_path = files[0].path();
            assert_eq!(log_path.extension().unwrap(), "log");
            let log = fs::read_to_string(log_path).unwrap();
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
fn natural_language_failure_preserves_a_clean_exit_status() {
    let sandbox = tempfile::tempdir().unwrap();
    let root = sandbox.path();
    let blocked = root.join("blocked");
    fs::write(&blocked, "regular file").unwrap();
    let mut child = command(root)
        .env("START_NL_MODE", "1")
        .env("START_NL_LOG_DIR", &blocked)
        .args(["--", "exit 7"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while child.try_wait().unwrap().is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            child.wait().unwrap();
            panic!("start did not finish after a rejected natural-language directory");
        }
        thread::sleep(Duration::from_millis(25));
    }
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("[natural-language] could not save logs:")
    );
}

#[test]
fn overlapping_launches_keep_each_receipt_for_colliding_slugs() {
    let sandbox = tempfile::tempdir().unwrap();
    let root = sandbox.path();
    let children: Vec<_> = ["echo wow", "echo wow", "echo wow!"]
        .into_iter()
        .map(|task| {
            command(root)
                .env("START_NL_MODE", "1")
                .env("START_NL_TARGETS", "qwen")
                .args(["--", task])
                .stdout(std::process::Stdio::null())
                .spawn()
                .unwrap()
        })
        .collect();
    for mut child in children {
        assert!(child.wait().unwrap().success());
    }
    let collection = root.join(".start-nl");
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

#[test]
fn long_slug_collisions_reserve_suffix_space_in_both_collections() {
    let sandbox = tempfile::tempdir().unwrap();
    let root = sandbox.path();
    let slug = "a".repeat(255);
    for task in [&slug, &format!("{slug}!"), &slug] {
        let output = command(root)
            .env("START_NL_MODE", "1")
            .env("START_NL_TARGETS", "qwen")
            .env("START_NL_LOG_DIR", root.join("local"))
            .env("START_NL_PR_DIR", root.join("dataset"))
            .args(["--", task])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "could not publish full-length task: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    for collection in ["local", "dataset"] {
        for (name, count) in [(&slug, 2), (&format!("{}-2", "a".repeat(253)), 1)] {
            let folder = root.join(collection).join(name);
            assert!(folder.join("prompt.md").is_file());
            assert_eq!(fs::read_dir(folder.join("qwen")).unwrap().count(), count);
        }
    }
}

#[test]
fn natural_language_target_log_records_model_thinking() {
    let sandbox = tempfile::tempdir().unwrap();
    let root = sandbox.path();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    // A reasoning-model reply: the thinking rides in reasoning_content, and
    // the Formal AI structured thinking in thinking_steps.
    let body = json!({
        "choices": [{
            "message": {
                "role": "assistant",
                "content": "checked the note",
                "reasoning_content": "qwen thought about the note",
                "thinking_steps": [{ "step": "dispatch_handler", "detail": "read_file" }],
            },
            "finish_reason": "stop",
        }]
    });
    let endpoints = json!({"qwen": {"status": 200, "body": body.to_string()}});
    let (finished, done) = mpsc::channel();
    let server = thread::spawn(move || reply_to_calls(listener, endpoints, done));
    let output = command(root)
        .env("START_NL_MODE", "1")
        .env("START_NL_TARGETS", "qwen")
        .env("START_NL_QWEN_BASE_URL", &base)
        .args(["--", "double-check the note"])
        .output()
        .unwrap();
    let _ = finished.send(());
    server.join().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let task = root.join(".start-nl").join("double-check-the-note");
    let files: Vec<_> = fs::read_dir(task.join("qwen"))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(files.len(), 1);
    let log = fs::read_to_string(files[0].path()).unwrap();
    // The model's thinking is recorded in the per-target log, never lost.
    assert!(log.contains("qwen thought about the note"));
    assert!(log.contains("thinking_steps"));
}
