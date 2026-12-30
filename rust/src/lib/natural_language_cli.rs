//! CLI natural-language launch and completion. Mirrors js/src/lib/natural-language-cli.js.
use crate::natural_language_config::NaturalLanguageConfig;
use crate::natural_language_mode::{run_natural_language_mode, NaturalLanguageSummary};
use std::{
    sync::mpsc::{self, Sender},
    thread::{self, JoinHandle},
};

/// A pending natural-language run and the signal that allows it to publish receipts.
pub struct NaturalLanguageWorker {
    publish: Sender<()>,
    worker: JoinHandle<()>,
}

fn report_summary(summary: &NaturalLanguageSummary) {
    if let Some(task_dir) = &summary.task_dir {
        println!(
            "[natural-language] logged {} target(s) into {}",
            summary.outcomes.len(),
            task_dir.display()
        );
    }
}

/// Start an optional mirror alongside a --use-formal-ai run (which bypasses
/// the shell itself), publishing receipts once the run finishes.
pub fn start_natural_language(
    force: bool,
    nested: bool,
    raw_command: &[String],
) -> Option<NaturalLanguageWorker> {
    if nested {
        return None;
    }
    let config = NaturalLanguageConfig::load();
    if !force && !config.enabled {
        return None;
    }
    let request = raw_command.join(" ");
    let (publish, wait_for_command) = mpsc::channel();
    match thread::Builder::new()
        .name("start-natural-language".into())
        .spawn(
            move || match run_natural_language_mode(&config, &request, wait_for_command) {
                Ok(summary) => report_summary(&summary),
                Err(error) => eprintln!("[natural-language] could not save logs: {error}"),
            },
        ) {
        Ok(worker) => Some(NaturalLanguageWorker { publish, worker }),
        Err(error) => {
            eprintln!("[natural-language] could not start run: {error}");
            None
        }
    }
}

/// Decide whether this invocation runs in natural language mode and run it as
/// the command's execution: no shell, no substitutions. Returns the exit code
/// when the mode handled the task, None when the mode is off (the caller keeps
/// the shell contract).
pub fn maybe_run_natural_language_task(
    force: bool,
    nested: bool,
    raw_command: &[String],
) -> Option<i32> {
    if nested {
        return None;
    }
    let config = NaturalLanguageConfig::load();
    if !force && !config.enabled {
        return None;
    }
    Some(run_natural_language_task(&config, &raw_command.join(" ")))
}

/// Finish writing the receipts before the CLI returns the original exit status.
pub fn finish_natural_language(worker: Option<NaturalLanguageWorker>) {
    if let Some(NaturalLanguageWorker { publish, worker }) = worker {
        let _ = publish.send(());
        if worker.join().is_err() {
            eprintln!("[natural-language] worker stopped unexpectedly");
        }
    }
}

/// Run the task through the configured natural-language targets as the command's
/// execution: no shell, no substitutions. Prints each target's response and logs
/// a receipt per target. Returns the process exit code: 0 when the task was
/// logged, 1 when logging failed.
pub(crate) fn run_natural_language_task(config: &NaturalLanguageConfig, request: &str) -> i32 {
    let (publish, wait_for_command) = mpsc::channel();
    let _ = publish.send(());
    match run_natural_language_mode(config, request, wait_for_command) {
        Ok(summary) => {
            for (target, response) in &summary.outcomes {
                if !response.is_empty() {
                    println!("[natural-language] {target}: {response}");
                }
            }
            // Deterministic failure status line: when any target receipt did
            // not complete, the run states that it failed and names every
            // target that did not complete, exactly once, so a failed run is
            // never reported as fully confirmed. Mirrors the JavaScript
            // failure status line in js/src/lib/natural-language-summary.js.
            if !summary.failed.is_empty() {
                println!(
                    "[natural-language] Run failed: {} did not complete",
                    summary.failed.join(", ")
                );
            }
            report_summary(&summary);
            if summary.outcomes.is_empty() {
                1
            } else {
                0
            }
        }
        Err(error) => {
            eprintln!("[natural-language] could not save logs: {error}");
            1
        }
    }
}
