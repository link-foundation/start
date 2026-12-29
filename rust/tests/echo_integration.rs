//! Issue #55. Exercise the binary Cargo built, even with a custom target directory.
//! Linux CI runs the isolated cases explicitly after provisioning all three tools.

use std::process::Command;
use uuid::Uuid;

fn run_cli(args: &[&str]) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_start"))
        .args(args)
        .env("START_DISABLE_AUTO_ISSUE", "1")
        .env("START_DISABLE_TRACKING", "1")
        .output()
        .expect("launch start");
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(
        output.status.success(),
        "{args:?} exited with {}\n{stdout}\n{}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(stdout.contains("│ start "), "{stdout}");
    Uuid::parse_str(field(&stdout, "session")).unwrap();
    stdout
}

fn field<'a>(output: &'a str, name: &str) -> &'a str {
    let prefix = format!("│ {name} ");
    output
        .lines()
        .find_map(|line| line.strip_prefix(&prefix).map(str::trim))
        .unwrap_or_else(|| panic!("missing {name} in {output}"))
}

fn verify_attached(output: &str, text: &str) {
    // The command banner also includes the text, so require its own output line.
    assert!(output.lines().any(|line| line.trim() == text), "{output}");
    assert!(output.contains("│ finish "), "{output}");
    assert_eq!(field(output, "exit"), "0");
    assert!(field(output, "log").ends_with(".log"), "{output}");
}

fn direct(text: &str) -> String {
    let output = run_cli(&["echo", text]);
    verify_attached(&output, text);
    output
}

#[test]
fn test_echo_hi_works_correctly() {
    direct("hi");
}

#[test]
fn test_echo_with_quotes() {
    direct("hello world");
}

#[test]
fn test_exit_code_formatting() {
    assert!(direct("hi").contains("│ exit      0"));
}

#[test]
fn test_timing_information() {
    assert!(field(&direct("hi"), "duration").ends_with('s'));
}

#[test]
fn test_log_paths_not_truncated() {
    let output = direct("hi");
    assert!(field(&output, "log").ends_with(&format!("{}.log", field(&output, "session"))));
}

#[test]
fn test_session_ids_in_both_blocks() {
    let output = direct("hi");
    let (start, finish) = output.split_once("│ finish ").unwrap();
    assert_eq!(field(start, "session"), field(finish, "session"));
}

fn isolated(backend: &str, mode: &str, text: &str) -> String {
    let name = format!("echo-{}", Uuid::new_v4().simple());
    let mut args = vec!["--isolated", backend, "--session", &name];
    if backend == "docker" {
        args.extend(["--image", "alpine:latest"]);
    }
    if mode == "detached" {
        args.push("--detached");
    }
    args.extend(["--", "echo", text]);
    let output = run_cli(&args);
    assert_eq!(field(&output, "isolation"), backend);
    assert_eq!(field(&output, "mode"), mode);
    if backend == "docker" {
        assert_eq!(field(&output, "image"), "alpine:latest");
    }
    if mode == "attached" {
        verify_attached(&output, text);
    } else {
        // A short-lived echo can already have exited. Its launch record must
        // still give the caller the complete name needed to reattach.
        assert!(output.contains(&name), "{output}");
    }
    output
}

#[test]
#[ignore = "requires screen"]
fn test_echo_hi_in_attached_screen_mode() {
    isolated("screen", "attached", "hi");
}

#[test]
#[ignore = "requires screen"]
fn test_echo_with_quotes_in_attached_screen() {
    isolated("screen", "attached", "hello world");
}

#[test]
#[ignore = "requires screen"]
fn test_echo_hi_in_detached_screen_mode() {
    isolated("screen", "detached", "hi");
}

#[test]
#[ignore = "requires screen"]
fn test_reattach_instructions_in_detached_screen() {
    assert!(isolated("screen", "detached", "hi").contains("│ screen "));
}

#[test]
#[ignore = "requires tmux"]
fn test_echo_hi_in_detached_tmux_mode() {
    isolated("tmux", "detached", "hi");
}

#[test]
#[ignore = "requires tmux"]
fn test_reattach_instructions_in_detached_tmux() {
    assert!(isolated("tmux", "detached", "hi").contains("│ tmux "));
}

#[test]
#[ignore = "requires tmux"]
fn test_echo_with_quotes_in_detached_tmux() {
    isolated("tmux", "detached", "hello world");
}

#[test]
#[ignore = "requires Linux Docker"]
fn test_echo_hi_in_attached_docker_mode() {
    isolated("docker", "attached", "hi");
}

#[test]
#[ignore = "requires Linux Docker"]
fn test_echo_with_quotes_in_attached_docker() {
    isolated("docker", "attached", "hello world");
}

#[test]
#[ignore = "requires Linux Docker"]
fn test_exit_code_in_attached_docker() {
    assert!(isolated("docker", "attached", "hi").contains("│ exit      0"));
}

#[test]
#[ignore = "requires Linux Docker"]
fn test_echo_hi_in_detached_docker_mode() {
    isolated("docker", "detached", "hi");
}

#[test]
#[ignore = "requires Linux Docker"]
fn test_reattach_instructions_in_detached_docker() {
    assert!(isolated("docker", "detached", "hi").contains("│ container "));
}
