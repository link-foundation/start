//! Preserve the two language suites' push and failure semantics.
#[test]
fn both_stages_check_the_cumulative_push_and_preserve_failed_measurements() {
    for workflow in [
        include_str!("../../.github/workflows/js.yml"),
        include_str!("../../.github/workflows/rust.yml"),
    ] {
        assert!(workflow.contains("compare-base: ${{ steps.changes.outputs.compare-base }}"));
        assert!(
            workflow.contains("PARITY_BASE_SHA: ${{ needs.detect-changes.outputs.compare-base }}")
        );
        let (_, threshold) = workflow
            .split_once("- name: Enforce coverage threshold")
            .unwrap();
        let (gate, upload) = threshold.split_once("- name: Preserve").unwrap();
        assert!(!gate.contains("if:"));
        assert!(upload.contains("!cancelled() && steps.coverage.outcome != 'skipped'"));
    }
}
