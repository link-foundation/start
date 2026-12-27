//! Both native test matrices must use the same macOS availability policy.
#[test]
fn release_checks_use_intel_and_weekly_checks_keep_arm_coverage() {
    for workflow in [
        include_str!("../../.github/workflows/js.yml"),
        include_str!("../../.github/workflows/rust.yml"),
    ] {
        assert!(
            workflow.contains("github.event_name == 'schedule' && 'macos-26' || 'macos-26-intel'")
        );
        assert!(workflow.contains("fail-fast: false"));
    }
    let recovery = include_str!("../../.github/workflows/recover-runners.yml");
    assert!(recovery.contains("ref: ${{ github.sha }}"));
    assert!(!recovery.contains("workflow_run.head_sha"));
    assert!(recovery.contains("bun scripts/recover-runners.mjs"));
}
