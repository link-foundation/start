//! Tests for isolation module
//!
//! Tests for command isolation utilities and default Docker image detection.

use start_command::{docker_pull_image, get_default_docker_image, is_command_available};

#[cfg(unix)]
#[test]
fn preserves_ssh_input_arguments_and_launch_errors() {
    let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../experiments/issue-289/ssh-argv.mjs");
    if !fixture.is_file() || !is_command_available("bun") {
        eprintln!("Skipping the shared SSH experiment because Bun or the checkout is unavailable");
        return;
    }
    for args in [&[][..], &["--use-command-stream"][..]] {
        for scenario in ["attached", "detached", "denied", "failed"] {
            let output = std::process::Command::new("bun")
                .env("START_SSH_FIXTURE_CASE", scenario)
                .arg(&fixture)
                .arg(env!("CARGO_BIN_EXE_start"))
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{scenario} {args:?}: {}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }
}

#[cfg(unix)]
#[test]
fn records_a_failed_detached_ssh_launch_with_the_client_exit_status() {
    use std::{env, fs, os::unix::fs::PermissionsExt, process::Command};

    let temp = tempfile::tempdir().unwrap();
    let ssh = temp.path().join("ssh");
    fs::write(&ssh, "#!/bin/sh\nexit 255\n").unwrap();
    fs::set_permissions(ssh, fs::Permissions::from_mode(0o700)).unwrap();
    let path = env::join_paths(
        [temp.path().to_path_buf()]
            .into_iter()
            .chain(env::split_paths(&env::var_os("PATH").unwrap())),
    )
    .unwrap();
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_start"))
            .args(args)
            .current_dir(temp.path())
            .env("PATH", &path)
            .env("START_APP_FOLDER", temp.path().join("app"))
            .env("START_LOG_DIR", temp.path().join("logs"))
            .env("START_DISABLE_AUTO_ISSUE", "1")
            .env("START_DISABLE_LOG_UPLOAD", "1")
            .env("START_SHADOW_MODE", "0")
            .env_remove("START_EXECUTION_ID")
            .env_remove("START_ATTEMPT")
            .output()
            .unwrap()
    };
    let output = run(&[
        "--isolated",
        "ssh",
        "--detached",
        "--endpoint",
        "user@127.0.0.1",
        "--session",
        "offline-ssh",
        "--shell",
        "sh",
        "--",
        "echo",
        "hello",
    ]);
    assert_eq!(output.status.code(), Some(255));
    assert!(!String::from_utf8_lossy(&output.stdout)
        .contains("Command started in detached SSH session"));
    let output = run(&["--list", "--running", "--output-format", "json"]);
    assert!(output.status.success());
    let list: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(list["executions"], serde_json::json!([]));
    let output = run(&["--status", "offline-ssh", "--output-format", "json"]);
    assert!(output.status.success());
    let record: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(record["status"], "executed");
    assert_eq!(record["exitCode"], 255);
}

#[test]
fn test_get_default_docker_image() {
    // The function should return a valid Docker image string
    let image = get_default_docker_image();

    // Should not be empty
    assert!(!image.is_empty());

    // Should contain :latest or a version tag
    assert!(image.contains(':'), "Image should have a tag");

    // Should be a valid image name (alphanumeric, dashes, underscores, slashes)
    let valid_chars =
        |c: char| c.is_alphanumeric() || c == '-' || c == '_' || c == '/' || c == ':' || c == '.';
    assert!(
        image.chars().all(valid_chars),
        "Image name should contain valid characters"
    );
}

#[test]
fn test_get_default_docker_image_returns_known_images() {
    let image = get_default_docker_image();

    // The function should return one of the known base images
    let known_images = [
        "alpine:latest",
        "ubuntu:latest",
        "debian:latest",
        "archlinux:latest",
        "fedora:latest",
        "centos:latest",
    ];

    assert!(
        known_images.contains(&image.as_str()),
        "Image '{}' should be one of the known base images: {:?}",
        image,
        known_images
    );
}

/// Regression test for issue #138: the image-preparation phase (docker pull)
/// must be recorded in the session log. An invalid reference fails fast without
/// any network access, so this exercises the marker + teed-output behavior even
/// in environments without registry access.
#[test]
fn test_docker_pull_image_records_prep_phase_in_log() {
    if !is_command_available("docker") {
        eprintln!("  Skipping: docker not installed");
        return;
    }

    let log_path = std::env::temp_dir().join(format!(
        "start-138-rust-{}-{}.log",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::write(&log_path, "=== Start Command Log ===\n").unwrap();

    let (success, _output) = docker_pull_image("invalid..badname", Some(&log_path));
    let contents = std::fs::read_to_string(&log_path).unwrap();
    let _ = std::fs::remove_file(&log_path);

    assert!(!success, "pull of an invalid reference must fail");
    assert!(
        contents.contains("Preparing image invalid..badname"),
        "log must contain the \"Preparing image …\" start marker, got:\n{}",
        contents
    );
    assert!(
        contents.contains("Image preparation failed"),
        "log must contain the failure marker with elapsed duration, got:\n{}",
        contents
    );
}

/// Issue #138: without a log path, docker_pull_image must not panic and must
/// return the (success, output) contract unchanged (backward compatibility).
#[test]
fn test_docker_pull_image_without_log_path() {
    if !is_command_available("docker") {
        eprintln!("  Skipping: docker not installed");
        return;
    }

    let (success, output) = docker_pull_image("invalid..badname", None);
    assert!(!success);
    let _ = output; // output is a String; just ensure the call returns
}
