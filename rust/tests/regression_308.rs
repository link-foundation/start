//! Both packages must ship the same one-shot Docker entrypoint.
#[test]
fn identical_setup_entrypoints() {
    assert_eq!(
        include_str!("../docker-setup.sh"),
        include_str!("../../js/docker-setup.sh")
    );
}

#[cfg(target_os = "linux")]
#[test]
fn detached_setup_survives_contention_and_disconnected_callers() {
    let result = std::process::Command::new("python3")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../experiments/issue-308/probe.py"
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
