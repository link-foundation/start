//! Both stores must see stop intent before signaling, including across a restart.
use serde_json::{json, Value};
use start_command::execution_recovery::{recover_killed_execution, RecoveryFacts};
use start_command::{
    control_execution_with_runner, CommandRunOutput, CommandRunner, ControlAction, ExecutionRecord,
    ExecutionStore, ExecutionStoreOptions,
};
use std::{fs, path::Path};

fn open(dir: &Path, links: bool) -> ExecutionStore {
    ExecutionStore::with_options(ExecutionStoreOptions {
        app_folder: Some(dir.to_owned()),
        use_links: Some(links),
        ..Default::default()
    })
}

fn fixture() -> (ExecutionRecord, Value) {
    let contracts: Value =
        serde_json::from_str(include_str!("../../parity/fixtures/contracts.json")).unwrap();
    let f = &contracts["stop-intent"];
    (
        ExecutionRecord::from_json(&f["record"]).unwrap(),
        f["batch"].clone(),
    )
}

#[test]
fn replay_is_attempt_scoped_and_survives_a_stale_watcher_save() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path(), false);
    let (mut record, batch) = fixture();
    store.save(&record).unwrap();
    let file = dir.path().join("observations/1.json");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, batch.to_string()).unwrap();
    let read = || store.get("box").unwrap().options;
    assert_eq!(read()["stopRequestedAt"], batch[0]["stop"]["at"]);
    store.save(&ExecutionRecord::new("unrelated")).unwrap();
    assert!(!file.exists());
    record.complete(137);
    store.save(&record).unwrap();
    assert_eq!(read()["stopRequestedAt"], batch[0]["stop"]["at"]);
    record.attempt.as_mut().unwrap().number += 1;
    store.save(&record).unwrap();
    fs::write(file, batch.to_string()).unwrap();
    assert!(!read().contains_key("stopRequestedAt"));
}

struct Runner<'a>(&'a Path, &'a str);
impl CommandRunner for Runner<'_> {
    fn run(&self, command: &str, args: &[String]) -> CommandRunOutput {
        assert_eq!(command, "docker");
        if args[0] != "inspect" {
            assert_eq!(args, ["stop", "box"]);
        }
        let record = open(self.0, false).get("box").unwrap();
        assert!(record.options["stopRequestedAt"].is_string());
        assert!(!self.0.join("executions.links").exists());
        CommandRunOutput {
            success: self.1.is_empty(),
            status: Some(i32::from(!self.1.is_empty())),
            stderr: self.1.to_string(),
            ..Default::default()
        }
    }
}

#[test]
fn stop_does_not_rewrite_history_or_wait_for_links() {
    for reply in ["", "unexpected EOF", "permission denied"] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let (mut record, _) = fixture();
        record.options.insert("paused".into(), json!(true));
        open(path, false).save(&record).unwrap();
        let before = fs::read(path.join("executions.lino")).unwrap();
        let runner = Runner(path, reply);
        let result = control_execution_with_runner(
            Some(&open(path, true)),
            "box",
            ControlAction::Stop,
            &runner,
        );
        assert_eq!(result.success, reply.is_empty(), "{:?}", result.error);
        assert_eq!(fs::read(path.join("executions.lino")).unwrap(), before);
        let store = open(path, false);
        let opts = store.get("box").unwrap().options;
        assert_eq!(opts["paused"], !reply.is_empty());
        assert_eq!(
            opts.contains_key("stopRequestedAt"),
            reply != "permission denied"
        );
        if reply == "unexpected EOF" {
            let facts = RecoveryFacts {
                exit_code: "137".into(),
                ..Default::default()
            };
            let outcome =
                recover_killed_execution(&store, &record.uuid, &facts, &runner, &|_, _, _| {
                    panic!("must not restart")
                });
            assert_eq!(outcome.reason, "stop-requested");
        }
    }
}

#[cfg(unix)]
#[test]
fn cli_skips_clink_and_keeps_intent_after_sigterm() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path(), false);
    store.save(&fixture().0).unwrap();
    let output = std::process::Command::new("/bin/sh")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../experiments/issue-321/control.sh"
        ))
        .arg(dir.path())
        .arg(env!("CARGO_BIN_EXE_start"))
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&output.stdout), "docker stop box\n");
    assert!(output.status.success(), "{output:?}");
    assert!(store.get("box").unwrap().options["stopRequestedAt"].is_string());
}

#[test]
fn lost_reply_during_inspection_cancels_recovery() {
    struct Inspect<'a>(&'a Path);
    impl CommandRunner for Inspect<'_> {
        fn run(&self, _: &str, args: &[String]) -> CommandRunOutput {
            assert_eq!(args[0], "inspect", "must not restart");
            let result = control_execution_with_runner(
                Some(&open(self.0, false)),
                "box",
                ControlAction::Stop,
                &Runner(self.0, "unexpected EOF"),
            );
            assert!(!result.success);
            CommandRunOutput::default()
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path(), false);
    let record = fixture().0;
    store.save(&record).unwrap();
    let facts = RecoveryFacts {
        exit_code: "137".into(),
        ..Default::default()
    };
    let outcome = recover_killed_execution(
        &store,
        &record.uuid,
        &facts,
        &Inspect(dir.path()),
        &|_, _, _| panic!("must not start a new watcher"),
    );
    assert_eq!(outcome.reason, "stop-requested");
    let current = store.get(&record.uuid).unwrap();
    assert_eq!(current.attempt.unwrap().number, 2);
    assert!(current.options.contains_key("stopRequestedAt"));
}

#[test]
fn a_stale_reservation_cannot_erase_a_stop() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path(), false);
    let record = fixture().0;
    store.save(&record).unwrap();
    let result = control_execution_with_runner(
        Some(&store),
        "box",
        ControlAction::Stop,
        &Runner(dir.path(), "unexpected EOF"),
    );
    assert!(!result.success);
    assert!(store.reserve_launch(&record, &record).is_err());
    assert!(store
        .get(&record.uuid)
        .unwrap()
        .options
        .contains_key("stopRequestedAt"));
}
