#[cfg(target_os = "linux")]
#[test]
fn resume_all_recognizes_the_completion_shell_and_replaces_a_stale_watcher() {
    let result = std::process::Command::new("python3")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../experiments/issue-314/probe.py"
        ))
        .arg(env!("CARGO_BIN_EXE_start"))
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}
