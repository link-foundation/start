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
fn detached_tmux_launch_recovers_from_a_dropped_server_connection() {
    if !available("python3", "--version") || !available("tmux", "-V") {
        eprintln!("Skipping tmux startup probe: python3 or tmux unavailable");
        return;
    }
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../experiments/issue-280/tmux_startup_race.py");
    let output = Command::new("python3")
        .arg("-B")
        .arg(fixture)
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
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn attached_tmux_waits_for_output_and_exit_without_a_caller_terminal() {
    if !available("tmux", "-V") {
        eprintln!("Skipping headless tmux probe: tmux unavailable");
        return;
    }
    let root = tempfile::Builder::new()
        .prefix("start-tmux-headless-")
        .tempdir_in("/tmp")
        .unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_start"))
        .args([
            "-i",
            "tmux",
            "--",
            "test -t 1 || exit 13; echo headless-tmux-child; exit 7",
        ])
        .env("START_APP_FOLDER", root.path().join("app"))
        .env("START_LOG_DIR", root.path().join("logs"))
        .env("START_DISABLE_AUTO_ISSUE", "1")
        .env("START_DISABLE_LOG_UPLOAD", "1")
        .env("TMUX_TMPDIR", root.path())
        .env_remove("TMUX")
        .output()
        .unwrap();
    let _ = Command::new("tmux")
        .arg("kill-server")
        .env("TMUX_TMPDIR", root.path())
        .env_remove("TMUX")
        .output();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(
        output.status.code(),
        Some(7),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(stdout.lines().any(|line| line == "headless-tmux-child"));
    let log_path = stdout
        .lines()
        .find_map(|line| line.strip_prefix("│ log ").map(str::trim))
        .unwrap();
    assert!(fs::read_to_string(log_path)
        .unwrap()
        .lines()
        .any(|line| line == "headless-tmux-child"));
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
    for (mode, enabled) in [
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
    ] {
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
            .env("START_APP_FOLDER", root.path().join("app"))
            .env("START_LOG_DIR", root.path().join("logs"))
            .env("START_DISABLE_AUTO_ISSUE", "1")
            .env("START_DISABLE_LOG_UPLOAD", "1")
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
    }
}
