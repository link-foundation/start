//! Offline Docker readiness and single-launch contract shared with JavaScript.
#[cfg(target_os = "linux")]
#[test]
fn docker_readiness_before_launch() {
    let output = std::process::Command::new("python3")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../experiments/issue-318/probe.py"
        ))
        .arg(env!("CARGO_BIN_EXE_start"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}
