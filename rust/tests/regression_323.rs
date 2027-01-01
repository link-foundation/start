//! The public Rust formatters and argv relay share the embedding contract.
use start_command::{
    create_finish_block, create_start_block, FinishBlockOptions, StartBlockOptions,
};

fn contract() -> serde_json::Value {
    let fixtures: serde_json::Value =
        serde_json::from_str(include_str!("../../parity/fixtures/contracts.json")).unwrap();
    fixtures["embedded-timeline"].clone()
}

#[test]
fn embedded_timeline_matches_the_exported_javascript_blocks() {
    let fixture = contract();
    let start = create_start_block(&StartBlockOptions {
        session_id: "embed",
        timestamp: "now",
        command: "model run",
        extra_lines: None,
        style: None,
        width: None,
        defer_command: false,
    });
    let finish = create_finish_block(&FinishBlockOptions {
        session_id: "embed",
        timestamp: "now",
        exit_code: 7,
        log_path: "test.log",
        duration_ms: None,
        result_message: None,
        extra_lines: None,
        style: None,
        width: None,
    });
    assert_eq!(fixture["start"], start);
    assert_eq!(fixture["finish"], finish);
}

#[cfg(unix)]
#[test]
fn relay_preserves_model_argument_child_environment_and_status() {
    use start_command::command_stream_relay::run_command_stream;

    let fixture = contract();
    let model = fixture["model"].as_str().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("output");
    // The script is constant. The model path is a separate argument.
    let status = run_command_stream(
        "/bin/sh",
        vec![
            "-c",
            r#"printf '%s:%s' "$START_323_CHILD" "$1"; exit 7"#,
            "model",
            model,
        ],
        vec![("START_323_CHILD".into(), "child".into())],
        &log,
    )
    .unwrap();
    assert_eq!(status.code(), Some(7));
    assert_eq!(
        std::fs::read_to_string(log).unwrap(),
        format!("child:{model}")
    );
}
