# Changelog

All notable changes to the Rust package will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this package adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

<!-- changelog-insert-here -->
## [1.3.9] - 2027-01-01

Manual patch release.

## [1.3.8] - 2027-01-01

Verify the public timeline formatters and literal argument relay against the Node and Bun embedding contract.

## [1.3.7] - 2026-12-31

Manual patch release.

## [1.3.6] - 2026-12-31

Persist stop intent before signaling without waiting for the Links mirror. Keep recovery suppressed when the backend reply is lost.

## [1.3.5] - 2026-12-31

Manual patch release.

## [1.3.4] - 2026-12-31

Distinguish Docker access denial, connection failure, timeout, and unknown readiness errors. Report when execution did not start, omit private endpoints, and retry only transient read probes once.

## [1.3.3] - 2026-12-30

Record a deterministic plain-text failure status line when a natural-language run has targets whose receipts did not complete, naming every target that did not complete exactly once, mirroring the JavaScript summary behavior.

## [1.3.2] - 2026-12-30

Manual patch release.

## [1.3.1] - 2026-12-30

Persist the verified Docker start time when status or list recovers an abandoned launch. Verify surviving completion watchers and report failed watcher starts in `--resume-all`.

## [1.3.0] - 2026-12-29

Verify ownership before adopting abandoned Docker exits in status and list. Add opt-in detached Docker setup with durable readiness, release, abort and status queries.

Update command-stream to 3.1.0 and verify detached Docker setup through completion during testing.

## [1.2.2] - 2026-12-27

Manual patch release.

## [1.2.1] - 2026-12-27

Update Tokio and verify the same Bun toolchain across the Rust and JavaScript checks.

## [1.2.0] - 2026-12-27

Manual minor release.

## [1.1.0] - 2026-12-27

Route requests to Formal AI, Qwen or both with `start --natural-language`,
`START_NL_MODE` or global `natural-language.lino` settings. Record each
target response in a task directory and optionally a review checkout. Use
ordered anonymous substitution rules and retain support for legacy tables.

Keep status polling and clink off the launch lock, retry contended saves and recover terminal Docker reservations.

Refresh the sanitizer, links-notation and ureq, and keep native macOS release checks running during ARM runner shortages.

## [1.0.5] - 2026-12-19

Manual patch release.

## [1.0.4] - 2026-12-19

Require applicable Rust checks before reporting CI success and improve Rust analysis coverage.

## [1.0.3] - 2026-12-19

Keep live and unverified detached Docker tasks out of stale cleanup. Recover cgroup OOM evidence for the current and previous attempts in status and list output while preserving stop and Docker restart evidence.

## [1.0.2] - 2026-12-17

Detect isolation tool versions directly even when the which utility is absent. Use the maintained sad-chrono fork for timestamps.

Read the final log footer after checking detached session liveness so status retains the exit code when a session finishes during the check.

## [1.0.1] - 2026-12-14

Ignore fatal error text quoted in Codex and Claude tool events. Attribute SIGTERM and SIGKILL exits to a timely operator stop when there is no evidence of a main-process OOM kill.

## [1.0.0] - 2026-12-13

Read global shadow settings and natural language aliases from indented Links Notation. Migrate `shadow.json` to `shadow.lino` and use indented `rule` links for custom aliases. Ship default substitutions inside the installed executable.

Run recursive isolation stacks using flat Links Notation groups for backends, images, endpoints, and session names. Existing bare values still work. Run the user script in the final layer and give each layer its own log.

Wait for attached tmux commands when the caller has no terminal, including through an SSH hop. Preserve the pane output and command exit code. Keep detached Docker containers interactive when launched with `--keep-alive`.

Verify stored execution properties against their linked copies after saving and keep those copies in sync during stale execution cleanup.

Run direct commands with piped input or output and detached or headless Screen and tmux launches through command-stream when selected by the flag or environment variable.

Pass `--` and every later argument to the child when the child command name precedes the separator.

Keep newly created isolation accounts available until detached Screen and tmux commands finish. Report the full account name in the start and finish metadata.

## [0.45.0] - 2026-12-13

Manual minor release.

## [0.44.0] - 2026-12-13

Add global Formal AI and Qwen shadow mode, matching JavaScript configuration,
per-task receipts, pull request folders and the `--shadow` override.

## [0.43.0] - 2026-12-13

Manual minor release.

## [0.42.0] - 2026-12-13

Keep the creation environment on in-place Docker resume and support explicit `--force-snapshot`. Report requested stops consistently across status and kept-container logs. Relay interactive Unix terminals at the caller's size and retain their final alternate-screen frame.

Persist the first Docker container removal observation reported by `--list` so later listings keep the same timestamp.

## [0.41.0] - 2026-12-03

Manual minor release.

## [0.40.0] - 2026-12-03

Add Docker launch hardening, environment passthrough without values in execution records, wall-clock deadlines, and bounded uploads for logs with oversized records.

## [0.39.0] - 2026-11-23

### Added

- Configurable grace period between SIGTERM and SIGKILL for Docker executions (#265), mirroring the JavaScript implementation. Previously `--stop` always used Docker's default of 10 seconds, so a graceful-shutdown handler that needed longer was killed with exit 137.
  - `--stop <id> --stop-timeout <s>` runs `docker stop -t <s>` for that stop.
  - `--isolated docker --stop-timeout <s>` runs `docker run --stop-timeout <s>`; the value is recorded with the execution, shown as `[Isolation] Stop timeout: <s>s` and reused by `--resume`.
  - `START_DOCKER_STOP_TIMEOUT=<s>` sets the default for both.
  - `--stop` uses the flag, then the value recorded at launch, then the environment, then Docker's 10 seconds; without any of them the docker call is unchanged (`docker stop <name>`).
  - The stop report says `Requested graceful stop for detached docker container: <name> (SIGTERM, SIGKILL after <s>s)`, and Links Notation output adds `stopTimeout <s>`.
  - Invalid values, `--stop-timeout` without `--stop` or a docker launch, and `--stop-timeout` on screen/tmux executions are rejected. `--terminate` is unchanged.
  - New public API: `docker_stop_timeout`, `get_control_command_with_options`, `control_execution_with_options`, `control_execution_with_runner_and_options` and `ControlOptions`.

Require and install sensitive-data-sanitizer ^0.22.5, adopting the 0.22.x output
for published logs and issue text: Authorization schemes and URL usernames
remain visible while their secrets become [REDACTED]. Preserve NUL bytes and
following text in both paths with --allow-binary, including the upstream 0.22.4
fix for truncated logs (#267).

Stream verified stored execution logs and continuation chains directly to a
private GitHub repository in bounded UTF-8-safe parts. Publish the index after
all parts are confirmed. Use the same credential sanitizer as JavaScript,
upgraded to 2.1.0, without staging the logs locally (#269).

## [0.38.0] - 2026-11-14

### Changed

- `--pause <id>` / `--unpause <id>` freeze and thaw a detached Docker execution in place (#263), mirroring the JavaScript implementation:
  - `docker pause`/`docker unpause` keep the same container, process (PID), execution UUID, record and log; no new execution or recovery is created. Docker calls use argument arrays and a 30 second timeout.
  - CPU is released while memory and disk stay allocated (`--stop` frees RAM). The record keeps `paused`, `pausedAt`, `pauseCount`, `pausedBy` and `pauseReason` (`--pause-reason`, `--paused-by`), and unpause records `pauseEndedBy`.
  - Repeated pause/unpause is a no-op; stopped or removed containers fail with a pointer to `--status` and `--resume`; screen and tmux are refused.
  - `--status` reports `dockerState`, `paused` and `pausedAt`, a paused execution stays `executing`, and `--list --running` includes it. The recorded pause is reconciled with `docker inspect` after daemon restarts, reboots or external changes, and a removed container shows `removed`.
  - Paused executions are never attached to, resumed, resumed by `--resume-all`, cleaned up or completed by the watcher; `--stop`/`--terminate` clear the pause as an intentional stop, so `--on-kill-resume` does not restart it.
  - Pause/unpause reports, errors, docker calls and saved records are held to the same shared golden contracts as JavaScript (`pause-control` in `parity/fixtures/contracts.json`).

### Fixed

- Links Notation reports of `--pause`, `--unpause`, `--stop` and `--terminate` list `processIds` (`wrapperPid`, `containerId`, `containerPid`, …) and `resources` (`cpu`, `memory`, `disk`) in the same order as JavaScript instead of alphabetically.

## [0.37.0] - 2026-11-04

Manual minor release.

## [0.36.0] - 2026-11-04

### Changed

- `--use-formal-ai` bounded typed source edits (#261), mirroring the JavaScript implementation:
  - `edit` and `write` of an existing file are bound to the complete bytes `read` returned for that path in the same task, and stale or concurrently changed targets are refused. `read` returns the numbered frame Formal AI decodes back to the exact text.
  - Only the owned byte regions change. Each change keeps a mutation receipt (preimage, postimage, byte matches, readback) and is verified byte for byte against it by readback.
  - A failed file or `bash` change stays unresolved until a verified change of the same target resolves it, and the run then ends `incomplete` with the original failure.
  - `SourcePreimageUnavailable` gaps, other JSON gap records and Links Notation `obligation_gap` answers end `incomplete` with exit 65, unless they only repeat tool output.
- Log sanitization now requires `@link-foundation/sensitive-data-sanitizer` 0.14.0 or later (the installer and version check ask for the same release as the JavaScript package).

## [0.35.0] - 2026-11-02

Manual minor release.

## [0.34.0] - 2026-11-02

### Changed

- `--use-formal-ai`:
  - HTTP errors from the Formal AI runtime keep a sanitized, bounded cause: error type, message, body preview, body length and attempts. The cause is in the final message and under `outcome.diagnostics` in the evidence, including after retries. Authorization values and the environment are never recorded, and the exit status stays 70 (#257).
  - Formal AI is offered structured `read`, `edit` and `write` tools under the workspace path policy, with readback verification and a new `START_FORMAL_AI_MAX_FILE_BYTES` bound. `edit` and `write` are offered only in workspace-write mode (#258).
  - Known capability-gap answers are reported as incomplete with exit 65 and keep their obligations. Plain answers still exit 0 (#258, #259).

## [0.33.0] - 2026-11-01

Manual minor release.

## [0.32.0] - 2026-11-01

Added the experimental `--use-formal-ai` mode (#255), mirroring the JavaScript edition: `$ --use-formal-ai -- <request>` sends a natural-language request to a qualified local Formal AI runtime and runs the tool calls it chooses. These calls are limited to a small read-only tool set, need explicit opt-in for workspace changes, and are bounded. The mode never falls back to aliases, a shell or an LLM, and it writes inspectable evidence to the log.

Also updated `lino-objects-codec` to 0.9.3.

## [0.31.0] - 2026-10-24

Manual minor release.

## [0.30.0] - 2026-10-24

Upgrade every crate to its latest release: `lino-objects-codec` 0.9.2, `dirs` 7, `sha2` 0.11, `chrono`, `regex`, `serde`, `serde_json`, `uuid`, `libc`, `tempfile`. CI now rejects pull requests whose `Cargo.lock` is behind (#253).

- **Store format:** the execution store is now written in lino-objects-codec 0.9's readable format. It is byte-identical to the JavaScript output. Older stores are still read, but older releases of start cannot read a store written by this one.
- **Links database:** the store had stayed empty, because clink 4.x rejected every query it sent. It now writes one record-scoped link per property and verifies the writes.
- **Sanitizer:** uploads require `sensitive-data-sanitizer` 0.12.2 or later. An older or missing CLI on PATH is upgraded or installed with bun or npm before the upload. This preserves Authorization placeholders, bracketed tokens and following control bytes, avoids quadratic scanning of dense credentials, and lets a NUL byte through (`--allow-binary`). The built-in `Authorization` masking pass is removed because the dependency now handles it.

Keep the property-notation helper aligned with JavaScript’s preserved `recordToLinksNotation()` API and test that the query builder uses the same format.

## [0.29.4] - 2026-10-23

Manual patch release.

## [0.29.3] - 2026-10-23

Sanitize `--upload-log` logs and auto-reported issue text with the `sensitive-data-sanitizer` CLI from `@link-foundation/sensitive-data-sanitizer` (#250) instead of the built-in rules, which removed content that is not secret (#249): the rest of a line after `Authorization:`, every URL with a port, and words containing `sk-`. The CLI is found via `START_SENSITIVE_DATA_SANITIZER` or on PATH. A manual upload installs it with bun or npm if it is missing. Without it, an automatic upload is blocked with `Log sanitization failed (ERR_UNAVAILABLE); upload blocked.` Requires Node.js 22.13 or later.

## [0.29.2] - 2026-10-23

Manual patch release.

## [0.29.1] - 2026-10-23

Stop the Docker cgroup sampler when the counters can never be read (#247): exit 3 (unreadable counters, no delegated `memory` controller) from the long-lived stream or from the per-round read records the reason and stops, as exit 126/127 already did, instead of one `docker exec` and one `docker inspect -f {{.State.Running}}` per interval for the whole run. Other failed rounds back off exponentially, up to 60 s or the interval if longer; a sample restores the interval.

Attached screen isolation no longer reports a failed command as exit 0 when `screen -dmS` returns before `screen -ls` lists the new session: a missing session counts as finished only once its exit-code file is written, or after 20 polls (about 2 s) without it.

## [0.29.0] - 2026-10-22

Manual minor release.

## [0.28.0] - 2026-10-22

CI/CD no longer reports false results (#234). `Cargo.lock` follows each release bump. Rust releases wait for every check of the Rust stage. A failing test in the tarpaulin run is reported as a failed test rather than as low coverage. Every snapshot-resume test takes its own snapshot lock instead of the host-wide one. Release step outputs reach `run:` blocks through `env`, and the workflow invariants test that path-filtered workflows re-run when their scripts change and that release pull requests are opened with a token that triggers their checks.

Support Docker `--memory-reservation` with sizes, daemon percentages and percentage ranges. Validate the soft cap against the effective hard memory limit, record it in status, and preserve or override it across resumes and recovery.

Reduce Docker cgroup sampler polling with a configurable five-second default, one namespace lookup per sampler, and local cgroup liveness checks. Set `START_COMMAND_CGROUP_SAMPLE_INTERVAL_SECONDS` to a positive whole number of seconds to override the default for attached and detached runs.

Main pushes publish again (#240). Since #234 Auto Release was skipped on every push to `main`: at job level the wildcard `needs.*.result` list also saw the deliberately skipped changelog check behind `test`/`coverage`. Auto Release now compares each needed job by name, and the Rust Stage prints every term of the release condition and fails a main push whose release was skipped although all of its needs succeeded.

Attribute a Docker daemon restart without the host journal (#241). With a mounted `docker.sock` (Docker-outside-of-Docker) or a remote daemon, an exit-137 task is now reported as `killed (docker daemon restart)` when another container finished within the 15 s shutdown window with exit 137/143, or was started again after it, and was not OOM-killed. `exitEvidence.daemonRestartSource` records whether the host journal or the Docker API supported the attribution, and `--status` collects the evidence itself when the detached watcher died with the daemon before it could log any.

Sample Docker cgroup counters through one long-lived `docker exec -i` per run when the cgroup is only readable through the daemon (a mounted `docker.sock`). The host paces it with one tick per interval on stdin, so the container runs only shell builtins and the stream ends with the sampler; the per-round exec stays as a fallback. Docker is asked for `{{.State.Running}}` only after a round without a sample, and `START_COMMAND_CGROUP_SAMPLE_INTERVAL_SECONDS=off` disables sampling.

`$ --status` and `$ --list` cost far less with many records (#243). The store is decoded once per content within a process, and a JSON copy of the decoded records next to `executions.lino` (tagged with the store's SHA-256) lets the next process skip the decode entirely. One `docker inspect --type container` now answers every docker probe of a query instead of one or two processes per record, and records whose container is already marked removed are no longer probed. Output is unchanged; probes the batch cannot answer (an old or stubbed `docker`) run one by one as before.

`--init` / `--no-init` run Docker's bundled tini (`docker run --init`) as PID 1 for docker isolation, so orphaned processes of a long-running task are reaped instead of piling up as zombies (#244). The default stays off; `START_COMMAND_DOCKER_INIT=1` turns it on for every docker launch on a host, and `--no-init` overrides that. The choice is stored with the record, shown as an `init` row in the start block and in `--status`, and carried into `--resume` snapshots and stacked launches; records from before keep running without it. Exit codes and OOM evidence are unchanged, but `--stop` (`docker stop`) now ends a command without a SIGTERM handler with 143 at once instead of 137 after the grace period.

## [0.27.0] - 2026-10-19

Manual minor release.

## [0.26.0] - 2026-10-19

Mirror the JavaScript execution identity work: an existing explicit `--session-id` is refused unless `--append-attempt` appends a new attempt to the same record and log (#229); every backend exports `START_EXECUTION_ID`, `START_SESSION_NAME` and `START_ATTEMPT` (#230); `--alias`, `--rename` and `--continues` name executions and link them into chains that `--status` reports and `--upload-log` uploads as one log (#231).

## [0.25.10] - 2026-10-19

Manual patch release.

## [0.25.9] - 2026-10-19

`start --status` renders nested option values (`launchOwner`, `exitEvidence`, `resolvedLimits`, `resourceLimitSpecs`) as nested links notation instead of quoted JSON strings, matching the JavaScript edition byte for byte (#226).

`start --status` reports `containerState removed` and `containerRemovedObservedAt` for a finished detached docker execution whose container was removed, by the cleanup policy or later by hand, as in the JavaScript edition (#225).

Docker snapshot resumes can now be supervised: `--snapshot-wait <seconds>` (or `START_SNAPSHOT_LOCK_WAIT`) waits for the host snapshot lock and names its holder, `--snapshot-disk-wait <seconds>` (or `START_SNAPSHOT_DISK_WAIT`) re-checks free disk, and a busy lock or short disk now exits 75 (EX_TEMPFAIL) so callers can retry. `--remove-original-after <seconds>` removes the stopped original only when the replacement still runs after the delay, `--snapshot-size-hint <bytes>` skips the `docker inspect --size` walk, `--snapshot-prepare <command>` runs a command in the original before `docker commit`, the commit writes elapsed-time progress lines to the log, and `$ --cleanup <uuid-or-session-name>` removes one execution's containers and their `start-command.snapshot-image` images without forcing anything (#224).

## [0.25.8] - 2026-10-14

Manual patch release.

## [0.25.7] - 2026-10-14

A closed stdout/stderr pipe no longer panics with "failed printing to stdout: Broken pipe" and exit code 101: `start --version | head -1` exits 0, and a command run through such a pipe keeps running and exits with its own exit code, as in the JavaScript edition (#222).

## [0.25.6] - 2026-10-14

Manual patch release.

## [0.25.5] - 2026-10-14

`--cpu-penalty`: a graceful stop (SIGTERM/SIGINT) lifts the cap within a fraction of a second instead of waiting out the monitor tick of up to 30 s (#219), and `penalizedMs` keeps the time since the last tick when a graceful stop or a supervisor override ends a penalty (#218).

## [0.25.4] - 2026-10-13

Manual patch release.

## [0.25.3] - 2026-10-13

CI/CD: crates.io publishing tries trusted publishing (OIDC) first and falls back to the CARGO_REGISTRY_TOKEN / CARGO_TOKEN secret when it is unavailable.

## [0.25.2] - 2026-10-13

Manual patch release.

## [0.25.1] - 2026-10-13

Release automation bumps past versions crates.io already has, verifies the version commit reached main before publishing, and fails when a git command in the release script fails (#211).

## [0.25.0] - 2026-10-13

Manual minor release. First crates.io release with the changes listed under 0.24.0 (#211).

## [0.24.0] - 2026-10-13

> **Not on crates.io.** crates.io already had a `start-command@0.24.0` built from an older tree (2026-10-10), so this entry was never published under 0.24.0. These changes first ship in 0.25.0 (#211).

Match JavaScript Docker command handoff, snapshot safety, task labels, wrapper
help, private sanitized log uploads, and shell argument boundaries. Gate native
checks behind the complete JavaScript stage and verify shared feature contracts.

Observe post-launch Docker CPU quotas and preserve the base across penalty lifts and resume. Supervise CPU monitors, reclaim zombie/reused-PID locks, retry failed ticks and restore owned quotas on graceful stop.

Use recent Docker OOM events to attribute exit 137 after the last cgroup sample. Preserve daemon restart and ordinary-exit safeguards, apply attributed evidence to recovery memory limits, and recompute archived attempts from their own stored evidence and bounded log ranges.

Release automation: the version commit is pushed with the release deploy key again, and a rejected push fails the release (#211).

Pass the crates.io token through CARGO_REGISTRY_TOKEN instead of the deprecated `cargo publish --token` flag, and pin GitHub runner images.

Publish to crates.io through trusted publishing (OIDC) instead of the long-lived CARGO_TOKEN / CARGO_REGISTRY_TOKEN secrets.

## [0.23.0] - 2026-10-09

Add Docker launch/recovery limits with daemon percentages and random ranges, opt-in delayed CPU penalties, remote/DinD memory diagnostics, durable launch reservations and atomic store writes. Require exit-time OOM evidence and recognize attributed Docker daemon restarts in attached/detached status.

## [0.22.4] - 2026-10-06

Scope explicit resume status, memory evidence and log reads to execution attempts; preserve earlier evidence in attempt history and report launch, watcher, output and terminal lifecycle separately, matching JavaScript.

## [0.22.3] - 2026-10-05

Report OOM kill scope as unknown when only cgroup memory counters are available. Allocation events and killed processes have different units, so their comparison cannot establish container, parent or host scope. Preserve raw counters and the exit-code guard for earlier child OOM kills.

## [0.22.2] - 2026-10-05

Stop reporting `exitReason: memory-exhaustion (cgroup-oom-killer)` and `memoryExhausted: true` (`Docker reported State.OOMKilled=true`) for executions that exited 0, 1 or any other ordinary code while Docker's sticky `OOMKilled` flag was set. The flag is container-wide (moby/moby#43564): it turns on when *any* process in the container is OOM-killed, such as a `rustc` child under `cargo test`, and stays on until the next start. It now counts as the exit reason only when the command itself died by SIGKILL (exit 137) or its exit code is unknown, the same rule `--on-kill-resume` uses since #178. `oomKilled: true` is still reported. A stale cgroup reason stored by an older version is dropped by `--status`. An attached container kept after a child OOM kill now says `Docker reports a process in it was OOM-killed`.

Add `--on-kill-resume-delay <min[-max]>` for `--on-kill-resume`/`--recovery-command`: wait a uniformly random number of seconds (e.g. `30-90`; one number is a fixed delay, the default `0` resumes at once) before each recovery, so executions killed by the same host-wide OOM event do not all restart in the same second and trigger the next one. The chosen delay is printed in the `[Recovery k/N]` line, stored as `delayMs` in `recoveryHistory` and as `lastRecoveryDelayMs`, and shown in the `[Isolation] On kill:` line. A `--stop` or `--terminate` during the wait cancels the pending resume; `--terminate` of the already exited container now reports `recovery-cancelled` instead of failing.

Record the container's cgroup v2 memory counters for detached Docker executions: the completion watcher samples `memory.max`, `memory.peak` and the `memory.events` `oom`/`oom_kill` counters every second (and once more after the container exits, since the cgroup disappears with it). They are written as a `Memory:` line after the container post-mortem, stored as `cgroupMemory` (`limitBytes`, `peakBytes`, `oomEvents`, `oomKills`) and shown by `--status` as `Cgroup Memory:` with a note telling a container-limit OOM (`oom_kill == oom`) from a host-wide or parent-cgroup OOM (`oom_kill > oom`). A non-zero `oomKills` explains a SIGKILL or unknown exit as a cgroup OOM kill, and each `--on-kill-resume` `recoveryHistory` entry notes `oomEvents`/`oomKills` of the killed run. Hosts without cgroup v2 or with a remote `DOCKER_HOST` record nothing.

## [0.22.1] - 2026-10-03

Do not resume `--on-kill-resume` executions whose main process exited 0–127 on its own while Docker's sticky `OOMKilled` flag was set. Docker sets `OOMKilled` when *any* process in the container was OOM-killed (a compiler, a test runner, a child `node`) and keeps it until the next start, so a run that survived that and later exited 0 or 1 was resumed as if it had been killed. A run now counts as killed only on exit 137, or on `OOMKilled` without a usable exit code; `oomKilled: true` is still reported in `--status` and the post-mortem.

## [0.22.0] - 2026-10-02

Keep Docker resource limits across `--resume <id> -- <command>`, and add `--on-kill-resume <N>` / `--recovery-command <cmd>`. `docker commit` does not capture HostConfig, so the snapshot resume now reads the stopped container's limits with `docker inspect` (including ones applied later with `docker update`) and re-applies the non-default ones (`--memory`, `--memory-swap`, `--memory-reservation`, `--cpus`/`--cpu-quota`/`--cpu-period`, `--cpu-shares`, `--cpuset-cpus`, `--cpuset-mems`, `--pids-limit`, `--shm-size`, `--storage-opt`, `--ulimit`) to the `-resume-N` container, prints them as `[Isolation] Resource limits: ...` and stores them as `resourceLimits`. With `--on-kill-resume <N>` a detached Docker execution whose main process is killed (exit 137 or `OOMKilled`) is resumed in the same container up to N times, running `--recovery-command` (or the original command) with `START_COMMAND_RECOVERY_ATTEMPT` set. The UUID and log file are kept, each attempt is separated by a `[Recovery k/N]` line, and `--status` shows `recoveryAttempts` and `recoveryHistory`. `--stop` cancels further recovery.

## [0.21.1] - 2026-09-28

Never finalize a still-running detached Docker container as a success. `docker logs -f` also returns when its own write to the log fails (ENOSPC) or when dockerd restarts, so the completion watcher now asks `docker inspect -f '{{.State.Running}}'` and keeps waiting with `docker wait` until the container really exits. If the watcher still sees a running container, it notes this in the log and leaves the container and the execution record alone: no `docker rm -f`, no `Exit Code: 0` footer, and no `executed` status (the finalizer refuses with `still-running`). A zero `FinishedAt` (`0001-01-01T00:00:00Z`) combined with an exit code of 0 is recorded as `-1` with `exit_reason: watcher-lost-container`, not as a success.

## [0.21.0] - 2026-09-16

Persist the terminal state of a detached Docker execution and record the container post-mortem. The completion watcher now writes `status`, `exitCode`, `oomKilled` and a real `endTime` back into the store instead of leaving the record `executing` forever, so `--status` stops calling the clock at query time and reporting a different "finish" on every call. `endTime` carries its provenance in `endTimeSource` (`docker-finished-at`, `log-footer`, `observed-at`); a stale record keeps `endTime` empty and records `staleDetectedAt` instead of a fabricated finish time. The single `docker inspect` now also collects `StartedAt`, `FinishedAt` and `State.Error`, and both the detached and the attached path write a post-mortem block for a kept container and a one-line note for a removed one. Signal decoding (`128+n`) is shared by the log and `--status`, so `137` reads as `137 (SIGKILL - 128+9)` everywhere.

## [0.20.0] - 2026-09-03

Add `--attach`, `--resume`, `--resume-all` and `--list --running` so a detached isolated session can be re-entered, continued, or repaired after a supervisor restart, and surface an `exitReason` hint when a log shows memory exhaustion.

Keep argument boundaries when rebuilding the command from `argv`: `start node -e "console.log('hi')"` and `start echo "a  b"` now reach the shell with their quoting intact instead of being re-split by the inner `bash -c`. A single argument still runs verbatim as a shell script, so `start 'ls | wc -l'` keeps working; in the multi-argument form a quoted operator such as `start echo a '&&' echo b` is now a literal word.

Surface `memoryExhausted` and `memoryExhaustedReason` in `--status` when the log shows the runtime aborted on its own memory limit: a Node/V8 heap-limit abort dies below the container limit, so `oomKilled` stays `false` and the only evidence is the `FATAL ERROR` line the runtime printed. The log tail is now scanned with a 64 KiB window (V8 prints a long native stack trace after the marker), the observation covers attached sessions too, and the kept-container footer no longer asserts a bare `oomKilled=false` next to a fatal marker for exit codes 134/139.

### Added

- `tests/ci_workflow_invariants.rs`: six new invariants mirroring the JavaScript
  suite - the workflows are linted and audited by a workflow of their own,
  untrusted context is never interpolated into a `run:` block, read-only
  checkouts do not persist credentials, third-party actions are pinned to a
  commit hash, both dependency graphs are audited for advisories, and the
  repository-level `scripts/` directory is linted.

### Fixed

- `user_manager`: isolation usernames are drawn from the operating system's
  CSPRNG (`Uuid::new_v4`, with rejection sampling for a uniform base36 suffix)
  instead of a time-seeded xorshift generator, which produced identical
  suffixes for processes started in the same millisecond.
- `failure_handler::create_issue` no longer escapes quotes and newlines before
  handing the title and body to `gh`. No shell is involved, so the escaping
  only put backslashes into the reported issue and flattened its newlines into
  the two characters `\n`.
- `failure_handler` no longer gates the npm `bugs.url` fallback on a
  `contains("github.com")` substring test; `parse_git_url` anchors on the host
  itself.
- `scripts/check-file-size.mjs` now normalises paths to forward slashes before
  matching its exclusion list and reporting violations, so the exclusions apply
  on Windows as well as on Linux.
- Tests no longer interpolate generated usernames, session names or UUIDs into
  their assertion messages. CodeQL's `rust/cleartext-logging` treats such a
  value reaching a panic (which the harness writes to its log) as a leak, and
  each assertion is about the shape rather than the value.

## [0.19.2] - 2026-08-10

Keep Docker multi-network regression coverage hermetic while verifying the default bridge route.

## [0.19.1] - 2026-08-10

Make the Docker multi-network integration test hermetic and add opt-in
`START_DEBUG` tracing to the Docker network lifecycle helpers.

## [0.19.0] - 2026-08-10

Allow Docker isolation to join multiple networks before starting the command.

## [0.18.0] - 2026-08-09

Add `--network` and repeatable `--network-alias` options for Docker-isolated commands.

## [0.17.5] - 2026-08-04

Stop `--status` from fabricating a detached session exit code out of the command's own output: the terminal exit code is now read from the anchored three-line footer `start` writes (separator / `Finished:` / `Exit Code:`) in the tail of the log only, and Docker's own `.State.ExitCode` takes precedence over the log text.

## [0.17.4] - 2026-08-04

Treat Docker OOMKilled as an observation rather than a verdict in `--status` / `--list`: a detached session whose container is still running stays `executing` (with `oomKilled true` alongside), a stopped container reports its real `.State.ExitCode`, and `137` is used only when the container is gone and neither a log footer nor an exit code can be recovered.

## [0.17.3] - 2026-07-05

Treat detached Docker sessions with OOMKilled as terminal in status output, using Docker's exit code when available and 137 as the OOM fallback.

## [0.17.2] - 2026-06-26

Surface detached Docker OOMKilled status and preserve abnormal containers under the default cleanup policy.

## [0.17.1] - 2026-06-24

Use `docker stop` for detached Docker `--stop` control so Docker isolation containers stop reliably while `--terminate` remains immediate.

## [0.17.0] - 2026-06-24

Clean up Docker isolation containers by default after completion, preserve host log files, and add explicit `--keep-container`, `--always-cleanup-container`, and `--keep-container-on-fail` cleanup policy flags.

## [0.16.2] - 2026-06-19

Record the docker image-preparation phase in the session log (issue #138). When a `--isolated docker` run needs to `docker pull` an image, each line of pull output is now teed into the session-log file in real time and bracketed with `Preparing image <name>…` / `Image ready (<duration>)` markers (or `Image preparation failed` on error). Previously the time spent pulling a (potentially multi-GB) image left no trace in the log, so operators tailing the session log during startup saw only the header. The single session-log file is now a gap-free record of the run, including the longest, most failure-prone phase.

## [0.16.1] - 2026-06-17

Fixed detached `--status` resurrecting a killed (exit 137) record back to `executing`. The `alive && executed` branch in `enrich_detached_status` now consults the recorded exit code and the `Exit Code:` log footer before flipping, so a lingering shell that outlives a `SIGKILL`ed command no longer reports a completed command as still running.

Fixed detached docker `--status`/`--list` reporting a terminal status (`executed`) with the `-1` sentinel while the container is still running (or not visible yet on a slow Docker-in-Docker host). `is_detached_session_alive` now treats a failed `docker inspect` as "unknown" (`None`) instead of "stopped", so a session whose container has not appeared yet stays `executing` rather than being marked finished. When a container has genuinely stopped, `enrich_detached_status` resolves the real exit code from the `Exit Code:` log footer and then `docker inspect .State.ExitCode`, only falling back to `-1` when no real code can be obtained.

## [0.16.0] - 2026-06-09

Add Docker isolation runtime controls: `--volume`/`-v`, `--mount`, `--env`/`-e`, and `--privileged`. These are threaded into the underlying `docker run` invocation and recorded in `--status`/`--list` metadata, allowing callers to mount tool credentials, pass environment variables, and run Docker-in-Docker images without wrapping `docker run` themselves.

## [0.15.1] - 2026-06-07

Add `--isolation` as an alias for `--isolated` and fail fast on unknown wrapper options.

## [0.15.0] - 2026-05-21

Add `--upload-log <id>` to upload a stored execution log with `gh-upload-log`, installing the uploader on demand when it is missing.

## [0.14.3] - 2026-05-12

Fix Links Notation indentation for nested process ID arrays in status and control output, and update direct Rust dependencies.

## [0.14.2] - 2026-05-03

Publish Rust crates to crates.io before creating the Rust GitHub Release.


## [0.14.1] - 2026-05-02

fix: correct license field from MIT to Unlicense (public domain)

Updated `Cargo.toml` to correctly reflect the Unlicense (public domain) license instead of MIT. The project's `LICENSE` file has always contained the Unlicense text; this change aligns the metadata with the actual license.

Fixes #99

fix: support --session name lookups in --status and track detached session lifecycle

`--status` now accepts session names in addition to UUIDs. When using `--isolated screen --detached --session my-session`, you can query status with `--status my-session` instead of needing to extract the internal UUID.

Detached mode no longer incorrectly reports immediate completion. The status is determined at query time by checking if the actual screen/tmux/docker session is still running.

Also fixed missing execution tracking in Rust's `run_with_isolation()` — isolation executions are now properly tracked and queryable.

Fixes #101

fix: Record detached isolation output in the tracked log path in real time.

feat: Add currentTime to --status output for executing commands

When `--status <uuid-or-session>` is called for a command whose status is `executing`, the output now includes a `currentTime` field right after `startTime` in all three output formats (links-notation, JSON, text). This makes it trivial to compute how long a command has been running by comparing `startTime` and `currentTime`. Completed executions are unchanged; `endTime` already reflects completion.

Fixes #105

fix: unblock Rust releases and add language prefixes for GitHub releases

Three independent bugs prevented Rust releases from ever being published:

- `.github/workflows/rust.yml` `auto-release` job was silently skipped on
  every push to `main` because its `if:` condition lacked the
  `always() && !cancelled()` guard that upstream jobs with `always()`
  require. Adopted the guard from the upstream
  `rust-ai-driven-development-pipeline-template`.
- `scripts/create-github-release.mjs` dropped the `--prefix` argument on
  the floor, so every Rust release would have been created with tag
  `v<version>` and collided with the JavaScript release of the same
  number. The script now reads `--prefix`, uses `${prefix}v${version}`
  as the tag (`rust-v0.14.0`) and `[Rust] ${version}` as the release
  title.
- `scripts/format-github-release.mjs` had the same missing `--prefix`,
  so the formatter could not find the release it just created.

Also adds `rust/README.md` with crates.io / docs.rs / CI / license badges,
a complementary `js/README.md` with npm / CI / license badges, and a
`docs/case-studies/issue-108/` case-study folder with the full
investigation.

Fixes #108

feat: Add --list for tracked command executions

Added `start --list` to show every execution record stored for `--status` lookups. The default output is Links Notation, with JSON and text available through `--output-format`.

Fixes #110

feat: Add `--stop` and `--terminate` controls for detached isolated executions and include best-effort process IDs in status output.

Fix Rust release automation so changelog-based and manual releases use Cargo versioning, language-prefixed GitHub Releases, and exact-version badges.

feat: Improve command output formatting with human-readable timestamps and duration

- Changed timestamp format from `[timestamp] Starting:` to `Starting at timestamp:`
- Changed finish message from `[timestamp] Finished` to `Finished at timestamp in X.XXX seconds`
- Added performance metric showing command execution duration
- Added `format_duration` helper function for consistent duration formatting

fix: Use piped stdout/stderr with threads for reliable real-time output capture

- Changed from `Stdio::inherit()` with `.output()` to `Stdio::piped()` with `.spawn()`
- Added threads to read stdout/stderr in real-time while also capturing for the log file
- Ensures both immediate output display and proper log file capture on macOS
- Fixes Issue #57: Commands like `echo hi` now show output and finish block reliably

feat: Add signal handling and cleanup for stale execution records

- Added signal handlers for SIGINT, SIGTERM, and SIGHUP to properly update
  execution status when a command is interrupted
- Added --cleanup and --cleanup-dry-run CLI options to clean up stale
  "executing" records (processes that crashed or were killed)
- Stale detection based on: process no longer running, or age > 24 hours
- Exit codes follow convention: 128 + signal number (e.g., 130 for SIGINT)
- Cleaned records marked as "executed" with exit code -1

Fixes #60

feat: Use OS-matched default Docker image when --image is not specified

- Docker isolation no longer requires --image option; a default is used
- Default image is selected based on host OS:
  - macOS/Windows: alpine:latest (lightweight, portable)
  - Ubuntu: ubuntu:latest
  - Debian: debian:latest
  - Arch Linux: archlinux:latest
  - Fedora: fedora:latest
  - CentOS/RHEL: centos:latest
  - Other Linux: alpine:latest (fallback)

Fixes #62

feat: Replace fixed-width box output with status spine format

- Replaced box-style output format with spine format using `|`, `$`, `✓`, and `✗` symbols
- Removed all legacy BoxStyle, get_box_style(), and box-drawing functions
- Added new spine format functions: create_spine_line, create_empty_spine_line, create_command_line
- Added get_result_marker function returning success/failure symbols
- Added IsolationMetadata struct and parsing for isolation environment info
- Updated create_start_block and create_finish_block to use spine format
- Format is width-independent, lossless, and portable across all terminal environments

fix: Always display session/container name in isolation output

When using isolation backends (screen, docker, tmux), the output now always displays
the actual session/container name that users need to reconnect to sessions. Previously,
the session name was only shown if explicitly provided via `--session` flag.

This allows users to:
- Reconnect to detached screen sessions: `screen -r <name>`
- Attach to tmux sessions: `tmux attach -t <name>`
- View Docker container logs: `docker logs <name>`
- Remove containers: `docker rm -f <name>`

Fixes #67

feat: Rename spine to timeline, add virtual command visualization for Docker

- Renamed "spine" terminology to "timeline" throughout the codebase
  - `SPINE` constant → `TIMELINE_MARKER` (old name deprecated)
  - `create_spine_line()` → `create_timeline_line()` (old name deprecated)
  - `create_empty_spine_line()` → `create_empty_timeline_line()` (old name deprecated)
- Added virtual command visualization for Docker image pulls
  - When Docker isolation requires pulling an image, it's shown as `$ docker pull <image>`
  - Pull output is streamed in real-time with result markers (✓/✗)
  - Only displayed when image actually needs to be pulled (conditional display)
- New API additions:
  - `create_virtual_command_block()` - for formatting virtual commands
  - `create_virtual_command_result()` - for result markers
  - `docker_image_exists()` - check if image is available locally
  - `docker_pull_image()` - pull with streaming output
  - `StartBlockOptions.defer_command` - defer command display for multi-step execution
- All deprecated items have backward-compatible aliases for smooth migration

Fixes #70

fix: Complete visual continuity fix for docker isolation mode

- Fixed empty line placement in docker isolation output
- Empty line is now correctly placed AFTER the command (`$ docker pull alpine:latest`)
- Added empty line BEFORE the result marker (`✓` or `✗`) for visual separation
- Ensures consistent visual formatting around all commands

Expected format:
```
│
$ docker pull alpine:latest

latest: Pulling from library/alpine
...

✓
│
$ echo hi

hi

✓
```

Fixes #73

feat: Add shell auto-detection and --shell option for isolation environments

In docker and ssh isolation environments, the shell is now automatically
selected in order of preference: bash, zsh, sh (auto mode). A new `--shell`
option allows explicitly specifying the shell to use.

- Auto mode (default): probes the docker image or SSH host for the best available shell
- `--shell bash/zsh/sh`: forces a specific shell
- `--shell auto`: explicitly selects auto-detection mode
- For SSH in auto mode, command is passed directly to preserve the remote user's login shell

This enables tools like `nvm` to work correctly in Docker containers where
bash is available but sh does not source the necessary profile scripts.

Fixes #79

feat: Use interactive shell mode in isolation environments to source startup files

In docker and ssh isolation environments, bash and zsh are now invoked with
the `-i` (interactive) flag when executing commands. This ensures that startup
files like `.bashrc` and `.zshrc` are sourced, making environment-dependent
tools like `nvm`, `rbenv`, `pyenv`, and similar version managers available
in isolated commands.

Previously, even though bash was correctly detected and used over sh, running
`nvm --version` in a Docker container would fail with "command not found"
because bash was started in non-interactive mode and did not source `.bashrc`.

With this fix:
- Docker: `docker run <image> bash -i -c "nvm --version"` sources `.bashrc`
- SSH: `ssh <host> bash -i -c "nvm --version"` sources `.bashrc` on the remote host
- `zsh` also gets the `-i` flag for the same reason
- `sh` does not get `-i` as it is used as a fallback for minimal containers

Fixes #79

feat: Sync Rust version with JavaScript version - add missing tests and CI parity checks

Added comprehensive tests and CI/CD enforcement to keep Rust and JavaScript implementations in sync:

**New Rust tests (161 → 455+ test cases):**
- `sequence_parser` module: new module mirroring JS `sequence-parser.js` for isolation stacking
- `regression_84`: shell-inside-shell prevention tests (issue #84)
- `regression_91`: shell-with-c-flag double-wrapping prevention tests (issue #91)
- `args_parser_shell`: shell option parsing tests (--shell flag)
- `args_parser`: comprehensive args parser tests covering all options
- `isolation_unit`: unit tests for isolation utilities (wrap_command_with_user, detect_shell, etc.)
- `output_blocks_extended`: extended output blocks formatting tests
- `execution_store`: execution store CRUD and statistics tests
- `sequence_parser`: sequence parsing, formatting, distribution tests

**New public API functions in isolation module:**
- `is_interactive_shell_command()`: detects bare interactive shell commands (e.g., "bash", "zsh")
- `is_shell_invocation_with_args()`: detects shell invocations with -c flag (e.g., "bash -c cmd")
- `build_shell_with_args_cmd_args()`: builds argv for shell-with-c commands without double-wrapping

**New sequence_parser module:**
- `parse_sequence()`: parse space-separated sequences with underscore placeholders
- `format_sequence()`: format sequence back to string
- `shift_sequence()`: remove first element from sequence
- `is_sequence()`: check if value is multi-level sequence
- `distribute_option()`: distribute option across isolation levels
- `get_value_at_level()`: get value at specific isolation level
- `format_isolation_chain()`: human-readable isolation chain description

**New CI/CD checks:**
- Test count parity: fails if Rust has ≥10% fewer tests than JavaScript
- Code coverage: fails if test coverage drops below 80% (using cargo-tarpaulin)
- New `scripts/check-test-parity.mjs` script for parity enforcement

**Documentation updates:**
- `ARCHITECTURE.md`: added dual-language implementation section with sync requirements
- `REQUIREMENTS.md`: added section on dual-language sync requirements and coverage thresholds

Fixes #93

fix: capture output from quick-completing commands in screen isolation (issue #96)

When running a short-lived command like `agent --version` through screen isolation,
the output was silently lost because GNU Screen's internal log buffer flushes every
10 seconds by default. For commands that complete faster than this, the buffer may
not be flushed to the log file before the screen session terminates.

**Fix:** A temporary screenrc file with `logfile flush 0` is passed to screen via
the `-c` option. This forces screen to flush the log buffer after every write,
eliminating the 10-second flush delay for quick-completing commands.

A retry mechanism is also added for the tee fallback path (older screen < 4.5.1)
to handle the TOCTOU race where the log file appears empty when first read
immediately after session completion.

The screen-related functions have also been extracted from `isolation.rs` into a
new `isolation_screen.rs` module to keep file sizes under the 1000-line limit.

Fixes #96

fix: use screenrc-based logging for all screen versions (issue #96)

Replace the version-dependent logging approach (native -Logfile for screen >= 4.5.1,
tee fallback for older versions) with a unified screenrc-based approach that works on
ALL screen versions including macOS bundled 4.00.03.

The screenrc uses `logfile`, `logfile flush 0`, and `deflog on` directives available
since early screen versions, eliminating both the tee fallback and version detection
for logging strategy.

Additional improvements:
- Exit code capture via sidecar file ($? saved after command completes)
- Enhanced retry logic with 3 retries and increasing delays (50/100/200ms)
- Better debug output responding to both START_DEBUG and START_VERBOSE
- New tests for exit code capture and stderr output capture

Fixes #96

