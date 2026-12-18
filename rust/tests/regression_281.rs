#![cfg(unix)]

use std::fs;
use std::os::unix::fs::DirBuilderExt;
use std::path::Path;
use std::process::Command;

fn available(binary: &str, version: &str) -> bool {
    Command::new(binary)
        .arg(version)
        .output()
        .is_ok_and(|output| output.status.success())
}

#[test]
fn interactive_tmux_launcher_diagnostic_uses_caller_stderr() {
    if !available("python3", "--version") || !available("tmux", "-V") {
        return;
    }
    let output = Command::new("python3")
        .arg("-B")
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../experiments/issue-280/tmux-stderr.py"))
        .arg(env!("CARGO_BIN_EXE_start"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn detached_tmux_launch_recovers_from_a_dropped_server_connection() {
    if !available("python3", "--version") || !available("tmux", "-V") {
        eprintln!("Skipping tmux startup probe: python3 or tmux unavailable");
        return;
    }
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../experiments/issue-280/tmux_startup_race.py");
    for setting in ["0", "1"] {
        let output = Command::new("python3")
            .arg("-B")
            .arg(&fixture)
            .args([
                "--expect-log",
                env!("CARGO_BIN_EXE_start"),
                "-i",
                "tmux",
                "--detached",
                "--keep-alive",
                "--session",
                "startup-probe",
                "--",
            ])
            .env("START_USE_COMMAND_STREAM", setting)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[test]
fn attached_multiplexers_preserve_output_and_exit_in_both_launch_modes() {
    let contracts: serde_json::Value =
        serde_json::from_str(include_str!("../../parity/fixtures/contracts.json")).unwrap();
    let contract = &contracts["command-stream"]["multiplexers"];
    let script = contract["script"].as_str().unwrap();
    let expected_output = contract["output"].as_str().unwrap();
    let expected_exit = contract["exitCode"].as_i64().unwrap() as i32;
    let diagnostic = contract["diagnosticPrefix"].as_str().unwrap();
    for backend in contract["backends"].as_array().unwrap() {
        let backend = backend.as_str().unwrap();
        let version = if backend == "screen" { "-v" } else { "-V" };
        if !available(backend, version) {
            eprintln!("Skipping headless {backend} probe: multiplexer unavailable");
            continue;
        }
        let root = tempfile::Builder::new()
            .prefix("start-mux-headless-")
            .tempdir_in("/tmp")
            .unwrap();
        let screen = root.path().join("screen-sockets");
        fs::DirBuilder::new().mode(0o700).create(&screen).unwrap();
        for case in contract["cases"].as_array().unwrap() {
            let output = Command::new(env!("CARGO_BIN_EXE_start"))
                .args(
                    case["options"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|arg| arg.as_str().unwrap()),
                )
                .args(["-i", backend, "--attached", "--", script])
                .env("START_APP_FOLDER", root.path().join("app"))
                .env("START_LOG_DIR", root.path().join("logs"))
                .env("START_TEMP_ROOT", root.path().join("temp"))
                .env("START_DISABLE_AUTO_ISSUE", "1")
                .env("START_DISABLE_LOG_UPLOAD", "1")
                .env("START_DEBUG", "1")
                .env(
                    "START_USE_COMMAND_STREAM",
                    case["environment"].as_str().unwrap(),
                )
                .env("TMUX_TMPDIR", root.path())
                .env("SCREENDIR", &screen)
                .env_remove("TMUX")
                .env_remove("STY")
                .output()
                .unwrap();
            if backend == "tmux" {
                let _ = Command::new("tmux")
                    .arg("kill-server")
                    .env("TMUX_TMPDIR", root.path())
                    .env_remove("TMUX")
                    .output();
            }
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert_eq!(
                output.status.code(),
                Some(expected_exit),
                "{stdout}\n{stderr}"
            );
            assert_eq!(
                stderr.contains(&format!("{diagnostic}{backend}")),
                case["selected"].as_bool().unwrap(),
                "{stderr}"
            );
            assert!(
                stdout.lines().any(|line| line == expected_output),
                "{stdout}"
            );
            let log_path = stdout
                .lines()
                .find_map(|line| line.strip_prefix("│ log ").map(str::trim))
                .unwrap();
            assert!(fs::read_to_string(log_path)
                .unwrap()
                .lines()
                .any(|line| line == expected_output));
        }
    }
}

#[test]
fn interactive_commands_preserve_viewport_input_and_final_frame() {
    if !available("python3", "--version") {
        eprintln!("Skipping PTY probe: python3 unavailable");
        return;
    }
    let experiment = Path::new(env!("CARGO_MANIFEST_DIR")).join("../experiments/issue-280");
    let app = experiment.join("tui.sh");
    let docker = Command::new("docker")
        .args(["run", "--rm", "alpine:3.23", "true"])
        .output()
        .is_ok_and(|output| output.status.success());
    let contracts: serde_json::Value =
        serde_json::from_str(include_str!("../../parity/fixtures/contracts.json")).unwrap();
    let contract = &contracts["command-stream"]["multiplexers"];
    let cases = contract["cases"].as_array().unwrap();
    let diagnostic = contract["diagnosticPrefix"].as_str().unwrap();
    let modes = [
        ("direct", true),
        (
            "screen",
            Command::new("screen")
                .arg("-v")
                .output()
                .is_ok_and(|output| {
                    [&output.stdout, &output.stderr]
                        .iter()
                        .any(|bytes| String::from_utf8_lossy(bytes).contains("Screen version"))
                }),
        ),
        ("tmux", available("tmux", "-V")),
        ("docker", docker),
    ];
    let launches = modes.into_iter().flat_map(|(mode, enabled)| {
        let is_multiplexer = matches!(mode, "screen" | "tmux");
        let cases = if is_multiplexer { cases } else { &cases[..1] };
        cases
            .iter()
            .map(move |case| (mode, enabled, is_multiplexer, case))
    });
    for (mode, enabled, is_multiplexer, case) in launches {
        if !enabled {
            eprintln!("Skipping {mode} PTY probe: backend unavailable");
            continue;
        }
        let root = tempfile::Builder::new()
            .prefix("start-pty-")
            .tempdir_in("/tmp")
            .unwrap();
        let screen = root.path().join("screen");
        fs::DirBuilder::new().mode(0o700).create(&screen).unwrap();
        let transcript = root.path().join("transcript.log");
        let mut probe = Command::new("python3");
        probe
            .arg("-B")
            .arg(experiment.join("probe.py"))
            .arg("--transcript")
            .arg(&transcript);
        if mode == "docker" {
            probe.arg("--delay-docker-resize");
        }
        probe
            .args(["--", env!("CARGO_BIN_EXE_start")])
            .args(
                case["options"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|arg| arg.as_str().unwrap()),
            )
            .env("START_APP_FOLDER", root.path().join("app"))
            .env("START_LOG_DIR", root.path().join("logs"))
            .env("START_DISABLE_AUTO_ISSUE", "1")
            .env("START_DISABLE_LOG_UPLOAD", "1")
            .env("START_DEBUG", if is_multiplexer { "1" } else { "0" })
            .env(
                "START_USE_COMMAND_STREAM",
                case["environment"].as_str().unwrap(),
            )
            .env("TMUX_TMPDIR", root.path())
            .env("SCREENDIR", screen)
            .env_remove("TMUX")
            .env_remove("STY");
        if mode != "direct" {
            probe.args(["-i", mode]);
        }
        if mode == "tmux" {
            std::os::unix::fs::symlink(
                experiment.join("tmux-delayed-cat.py"),
                root.path().join("cat"),
            )
            .unwrap();
            let path = std::env::var_os("PATH").unwrap_or_default();
            let paths =
                std::iter::once(root.path().to_path_buf()).chain(std::env::split_paths(&path));
            probe.env("PATH", std::env::join_paths(paths).unwrap());
        }
        if mode == "docker" {
            probe
                .args([
                    "--image",
                    "alpine:3.23",
                    "--always-cleanup-container",
                    "--volume",
                ])
                .arg(format!(
                    "{}:/fixture:ro",
                    experiment.canonicalize().unwrap().display()
                ));
        }
        let output = probe
            .args(["--", "env", "sh"])
            .arg(if mode == "docker" {
                Path::new("/fixture/tui.sh")
            } else {
                &app
            })
            .output()
            .unwrap();
        if mode == "tmux" {
            let _ = Command::new("tmux")
                .arg("kill-server")
                .env("TMUX_TMPDIR", root.path())
                .env_remove("TMUX")
                .output();
        }
        let bytes = fs::read(&transcript).unwrap_or_default();
        assert!(
            output.status.success(),
            "{mode}: {}\n{}",
            String::from_utf8_lossy(&output.stderr),
            String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(4000)..])
        );
        if is_multiplexer {
            assert_eq!(
                String::from_utf8_lossy(&bytes).contains(&format!("{diagnostic}{mode}")),
                case["selected"].as_bool().unwrap()
            );
        }
    }
}
