//! CLI shadow launch and completion. Mirrors js/src/lib/shadow-cli.js.
use crate::{shadow_config::ShadowConfig, shadow_mode::run_shadow_mode};
use std::{
    sync::mpsc::{self, Sender},
    thread::{self, JoinHandle},
};

/// A pending mirror and the signal that allows it to publish receipts.
pub struct ShadowWorker {
    publish: Sender<()>,
    worker: JoinHandle<()>,
}

/// Start an optional mirror alongside the caller's command.
pub fn start_shadow(
    force: bool,
    nested: bool,
    verbose: bool,
    raw_command: &[String],
) -> Option<ShadowWorker> {
    if nested {
        return None;
    }
    let config = ShadowConfig::load(verbose);
    if !force && !config.enabled {
        return None;
    }
    let request = raw_command.join(" ");
    let (publish, wait_for_command) = mpsc::channel();
    match thread::Builder::new()
        .name("start-shadow".into())
        .spawn(move || {
            if let Err(error) = run_shadow_mode(&config, &request, wait_for_command) {
                eprintln!("[shadow] could not save logs: {error}");
            }
        }) {
        Ok(worker) => Some(ShadowWorker { publish, worker }),
        Err(error) => {
            eprintln!("[shadow] could not start mirror: {error}");
            None
        }
    }
}

/// Finish writing the receipts before the CLI returns the original exit status.
pub fn finish_shadow(shadow: Option<ShadowWorker>) {
    if let Some(ShadowWorker { publish, worker }) = shadow {
        let _ = publish.send(());
        if worker.join().is_err() {
            eprintln!("[shadow] mirror worker stopped unexpectedly");
        }
    }
}
