# start-command

## 1.3.0

### Minor Changes

- ce8991e: Expose the CLI timeline formatters and a cancellable, streaming command runner for Node and Bun at `start-command/timeline`.

## 1.2.5

### Patch Changes

- f309dad: Persist stop intent before signaling without waiting for the Links mirror. Keep recovery suppressed when the backend reply is lost.

## 1.2.4

### Patch Changes

- 8795397: Distinguish Docker access denial, connection failure, timeout, and unknown readiness errors. Report when execution did not start, omit private endpoints, and retry only transient read probes once.

## 1.2.3

### Patch Changes

- df68f96: Record a deterministic plain-text failure status line in the natural-language summary when any agent verdict is failed or any agent receipt is not ok, naming every target that did not complete exactly once, and sanitize timeline spine bar characters and code fence markers from the recorded summary text before it is stored and rendered.

## 1.2.2

### Patch Changes

- f4465fc: Preserve the verified Docker start time when status or list recovers an abandoned launch. Verify surviving completion watchers and report unconfirmed watcher starts in `--resume-all`.

## 1.2.1

### Patch Changes

- 0520221: Update command-stream to 4.1.0 and verify detached Docker setup through completion during testing.

## 1.2.0

### Minor Changes

- 0d7748c: Verify ownership before adopting abandoned Docker exits in status and list. Add opt-in detached Docker setup with durable readiness, release, abort and status queries.

## 1.1.2

### Patch Changes

- 28af81b: Refresh the JavaScript lockfiles and make CI resilient to hosted test runner and Bun setup failures.

## 1.1.1

### Patch Changes

- 59b60ea: Refresh dependencies and recover CI checks when GitHub cannot assign a hosted runner.

## 1.1.0

### Minor Changes

- Use `--natural-language`, `START_NL_MODE` or a global `natural-language.lino`
  definition to send tasks directly to Formal AI, Qwen or both. The JavaScript
  package exposes `$`, `s` and `start`. Normal shell execution and substitutions
  remain the default when the mode is off.

  Select `agentTargets` to enable tool execution, agent-commander dispatch and
  automatic cleanup. Configure request and task budgets, optional round limits,
  handoff traces and summaries. Save per-target receipts and task logs for
  offline replay. Migrate the former shadow settings to the new filename,
  `natural-language:` root and `START_NL_` prefix. The draft
  `natural-language.json` is read only when the Links Notation file is absent.

  Use ordered anonymous substitution rules and retain support for legacy tables.

  Keep status polling and clink off the launch lock, retry contended saves and recover terminal Docker reservations.

## 1.0.4

### Patch Changes

- 9c5d797: Improve CI dependency review, change detection and stage checks.

## 1.0.3

### Patch Changes

- 4ff6d12: Keep live and unverified detached Docker tasks out of stale cleanup. Recover cgroup OOM evidence for the current and previous attempts in status and list output while preserving stop and Docker restart evidence.

## 1.0.2

### Patch Changes

- 29d6265: Detect isolation tool versions even when the which utility is absent. Refresh dependencies and reduce instrumentation overhead in the Windows coverage regression test.

  Read the final log footer after checking detached session liveness so status retains the exit code when a session finishes during the check.

## 1.0.1

### Patch Changes

- 33313c1: Ignore fatal error text quoted in Codex and Claude tool events. Attribute SIGTERM and SIGKILL exits to a timely operator stop when there is no evidence of a main-process OOM kill.

## 1.0.0

### Major Changes

- 074c36d: Read global shadow settings and natural language aliases from indented Links Notation. Migrate shadow.json to shadow.lino and use indented rule links for custom aliases.

  Accept flat Links Notation groups for isolation backends, session names, images, and endpoints. Existing bare values and whitespace-separated stacks still work. Nested commands preserve their shell syntax and share an execution ID while writing separate logs.

  Wait for attached tmux commands when the caller has no terminal, including through an SSH hop. Preserve the pane output and command exit code.

  Verify stored execution properties against their linked copies after saving and keep those copies in sync during stale execution cleanup.

  Pass `--` and every later argument to the child when the child command name precedes the separator.

  Keep newly created isolation accounts available until detached Screen and tmux commands finish. Report the full account name in the start and finish metadata.

## 0.48.0

### Minor Changes

- e15abc9: Add global shadow-mode configuration and per-task mirror folders. `$` can mirror
  every task through configured AI targets (`formal-ai` and/or `qwen`) via a global
  config (config file and/or `START_SHADOW_*` environment), writing each task into
  its own auto-named subfolder with `prompt.md` plus a timestamped log per target.
  Use a pull request checkout as the collection folder to review and commit
  the logs. The `--shadow` flag enables mirroring for one invocation.

## 0.47.0

### Minor Changes

- Keep the creation environment when resuming a Docker container in place, and allow explicit environment refresh with `--force-snapshot`. Report requested stops and attribute exit-time OOM evidence consistently. Give attached terminal applications the caller's live viewport and preserve their final alternate-screen frame in scrollback.

  Persist the first Docker container removal observation reported by `--list` so later listings keep the same timestamp.

## 0.46.0

### Minor Changes

- f2d4dda: Add Docker launch hardening, environment passthrough without values in execution records, wall-clock deadlines, and bounded uploads for logs with oversized records.

## 0.45.0

### Minor Changes

- Configurable grace period between SIGTERM and SIGKILL for Docker executions (#265). Previously `--stop` always used Docker's default of 10 seconds, so a graceful-shutdown handler that needed longer was killed with exit 137.

  - **`--stop <id> --stop-timeout <s>`** runs `docker stop -t <s>` for that stop.
  - **`--isolated docker --stop-timeout <s>`** runs `docker run --stop-timeout <s>` (the container's own `StopTimeout`, so a plain `docker stop` and daemon shutdown honour it too). The value is recorded with the execution, shown as `[Isolation] Stop timeout: <s>s`, reused by `--resume` and forwarded to nested docker levels of an isolation stack.
  - **`START_DOCKER_STOP_TIMEOUT=<s>`** sets the default for both.
  - `--stop` uses the flag, then the value recorded at launch, then the environment, then Docker's 10 seconds; without any of them the docker call is unchanged (`docker stop <name>`).
  - The stop report says how long the container has: `Requested graceful stop for detached docker container: <name> (SIGTERM, SIGKILL after <s>s)`, and Links Notation output adds `stopTimeout <s>`.
  - Values are whole seconds (`0` stops immediately). Invalid values, `--stop-timeout` without `--stop` or a docker launch, and `--stop-timeout` on screen/tmux executions are rejected with a clear error. `--terminate` is unchanged.

  Upgrade sensitive-data-sanitizer to ^0.22.5, adopting the 0.22.x output for
  published logs and issue text: Authorization schemes and URL usernames remain
  visible while their secrets become [REDACTED]. Preserve NUL bytes and following
  text in both paths with --allow-binary, including the upstream 0.22.4 fix for
  truncated logs. Remove the obsolete dependency freshness blocker (#267).

  Stream verified stored execution logs and continuation chains directly to a
  private GitHub repository in bounded UTF-8-safe parts. Publish the index after
  all parts are confirmed. This removes local upload staging and upgrades the
  shared credential sanitizer to 2.1.0 (#269).

## 0.44.0

### Minor Changes

- 76efaf3: `--pause <id>` / `--unpause <id>` freeze and thaw a detached Docker execution in place (#263).

  - **Same execution:** `docker pause` (cgroup freezer) keeps the container, its process (same PID), the execution UUID, record and log; `docker unpause` lets the same process continue. No new execution, attempt or recovery is created. Docker is called with argument arrays and a 30 second timeout.
  - **Resources:** CPU is released while memory and disk stay allocated; `--stop` frees the RAM. Reports include the resource state and container PID.
  - **Record:** `paused`, `pausedAt`, `pauseCount`, `pausedBy` and `pauseReason` (`--pause-reason`, `--paused-by`); unpause clears the pause and records `pauseEndedBy`. Pausing an already paused container or unpausing a running one is a no-op; stopped or removed containers fail with a pointer to `--status` and `--resume`. screen and tmux sessions are refused.
  - **Status:** `--status` reports `dockerState`, `paused` and `pausedAt`; a paused execution stays `executing` and `--list --running` includes it. The recorded pause is reconciled with `docker inspect`, so a daemon restart, reboot or external `docker unpause`/`docker rm` never leaves a stale `paused: true`, and a removed container shows `removed`.
  - **Guards:** a paused execution is never attached to, resumed (no snapshot), resumed by `--resume-all` (skipped with a reason), cleaned up or completed by the watcher. `--stop`/`--terminate` clear the pause and count as an intentional stop, so `--on-kill-resume` does not restart it.
  - **Parity:** the JavaScript and Rust pause/unpause paths are held to shared golden contracts (`pause-control` in `parity/fixtures/contracts.json`) covering reports in every output format, errors, docker calls and the saved record.

## 0.43.0

### Minor Changes

- 8567804: `--use-formal-ai`: bounded typed source edits (#261).

  - **Bound preimage:** an `edit` or `write` of an existing file is bound to the complete bytes the `read` tool returned for that exact path in the same task. `cat`, a directory listing or a stale read is not enough, and a change of the target while start writes is refused. `read` returns the text as the numbered frame Formal AI binds as a whole-file Read and decodes back exactly.
  - **Owned change only:** `old_string` must occur exactly once (or `replace_all` is set), and only those byte regions change. Unicode, CRLF, a byte order mark and a missing final newline are preserved, and symlinks are followed only inside the working directory.
  - **Receipt and verification:** each change keeps a mutation receipt (`tool`, `target`, `preimage`, `postimage`, byte `matches`, `readback`) in the evidence and returns it to Formal AI. The readback is verified byte for byte against the preimage and the matches, independently of fingerprints; any other byte change ends the run with 70.
  - **Unresolved failures:** a failed `read`, `edit`, `write` or `bash` change stays open until a verified change of the same target (or the same command) resolves it. A later read, a `cp`/`mv` over the file or Formal AI's answer does not resolve it, and the run ends `incomplete` with the original failure and its exit status.
  - **Gap records:** `SourcePreimageUnavailable` is a known `workspace-change-verification-gap/v1` reason. Other JSON gap records and Formal AI's Links Notation `obligation_gap` answers end `incomplete` with exit 65 instead of success, unless they only repeat tool output (including a read frame's text). There is still no shell or vendor fallback.
  - **Dependency:** log sanitization now depends on `@link-foundation/sensitive-data-sanitizer` ^0.14.0, its current release.

## 0.42.0

### Minor Changes

- 5ebb7ec: `--use-formal-ai`: keep the cause of Formal AI server errors, offer structured file tools, and report capability gaps as incomplete (#257, #258, #259).

  - **Server errors (#257):** an HTTP error from the Formal AI runtime now keeps its sanitized, bounded cause: the error type (100 chars), the message (300), a body preview (500), the body length and the number of attempts. The cause appears in the final message (`Formal AI returned HTTP 500: formal_ai_error: Aborted(...) (after 1 retry)`) and under `outcome.diagnostics` in the evidence. Authorization values, credentials, control characters and the environment are never recorded. There is still no fallback, the exit status is still 70, and 4xx responses are not retried.
  - **File tools (#258):** next to `bash`, Formal AI is offered a structured `read` tool, plus `edit` (one literal replacement) and `write` (replace a file it has read) in `START_FORMAL_AI_EFFECTS=workspace-write` mode. The tools follow the workspace path policy: no paths outside the working directory, and a change only to a file read in the same task that has not changed since. They keep comments, whitespace, line endings, a byte order mark, the file mode and all unrelated content. Each change is checked by reading the file back, and the evidence records its hashes and effects. Files over `START_FORMAL_AI_MAX_FILE_BYTES` (1 MiB by default, at most 16 MiB) are refused, and interpreters are still not offered.
  - **Capability gaps (#258):** an answer that matches one of Formal AI's known capability-gap records (`workspace-edit-capability-gap/v1` or `workspace-change-verification-gap/v1`, with `complete` and `verified` both `false`) is now reported as `capability-gap` with exit 65. Its remaining obligations are kept. Plain answers to questions still exit 0.

## 0.41.0

### Minor Changes

- 65ce70c: Add the experimental `--use-formal-ai` mode: `$ --use-formal-ai -- <request>` sends a natural-language request to a local Formal AI runtime and runs the tool calls it chooses (#255).

  - **Opt-in only:** without the flag nothing changes. The request after `--` is never read by a shell or the alias table. Without a qualified runtime (Formal AI 0.355.27 or newer, from `START_FORMAL_AI_ROOT` or an explicit `START_FORMAL_AI_URL`), start exits 69 and runs nothing. There is no fallback to aliases, a shell or an LLM.
  - **Tools:** a small read-only set of programs, run without a shell. It includes `ls`, `cat`, `head`, `tail`, `wc`, `find`, `grep`, `sort`, `diff`, `stat`, `tree`, `du` and read-only `git` (see docs/formal-ai.md). Changes (`mkdir`, `touch`, `rmdir`, `rm`, `cp`, `mv`) need `START_FORMAL_AI_EFFECTS=workspace-write`; a change may only name targets observed before it and is verified by readback. Shell syntax, other programs and paths outside the working directory are refused (exit 77).
  - **Bounds:** steps, retries, total time, per-tool time, output bytes and request length (`START_FORMAL_AI_*`). Exhausted budgets exit 124 and unsupported requests exit 65. A cancelled run ends with the signal status.
  - **Evidence:** the log records the runtime identity, every response, tool decision, exit status and file-system effect. The log stays local: this mode never uploads logs or creates issues. Tool output appears in the evidence only as a short preview, and the environment is not recorded.
  - **Dependencies:** `lino-objects-codec` 0.9.4 and `eslint` 10.14.0; CI runs on Node.js 26.

## 0.40.0

### Minor Changes

- 47a9dd8: Upgrade every dependency to its latest release, and let CI reject pull requests that fall behind (#253).

  - **Upgrades:** `@link-foundation/sensitive-data-sanitizer` 0.12.2, `command-stream` 2.6.0, `lino-objects-codec` 0.9.3, the lint tools, the GitHub Actions, the runners (`ubuntu-26.04`, `macos-26`) and the .NET 10 SDK that clink 4.x needs.
  - **Store format:** the execution store is now written in lino-objects-codec 0.9's readable format. Stores written by older releases are still read, but older releases of start cannot read a store written by this one.
  - **Links database:** the store had stayed empty, because clink 4.x rejected every query it sent. It now writes one record-scoped link per property and verifies the writes. The existing `recordToLinksNotation()` helper remains available with the corrected format.
  - **`--use-command-stream`:** command output is appended to the log again. command-stream 2.x returns it as snapshots.
  - **Sanitizer:** start's own `Authorization` masking pass is gone, because the sanitizer now masks only the scheme and token itself. A NUL byte in a log no longer blocks the upload (`--allow-binary`).
  - **Dependency fixes:** preserve Authorization placeholders, bracketed tokens and following control bytes; avoid quadratic scanning of dense credentials. Load command-stream's lightweight `core` entry for command execution.
  - **CI:** `scripts/check-dependency-freshness.mjs` fails a pull request when any npm package, crate, action, CI tool, runtime, runner or translator pin is not its latest release. The one exception is a version that links an open blocking issue.

## 0.39.2

### Patch Changes

- 328fa0c: Sanitize `--upload-log` logs and auto-reported issue text with `@link-foundation/sensitive-data-sanitizer` (#250) instead of start-command's own rules, which removed content that is not secret (#249). Before, `Authorization:` was masked to the end of the line, which dropped the rest of one-line JSON request bodies. Every URL with a port was masked, and `sk-` matched inside words such as `disk-baseline-`. Now only credentials are masked (`--credentials-only`): values of credential-named environment variables, the gh `hosts.yml` tokens, and `Authorization` schemes with their token. The rest of the line, account details and URLs with ports stay. The log streams through the library CLI from stdin into a private `0600` copy, and invalid UTF-8 bytes are kept. Any failure blocks the upload with a value-free code such as `Log sanitization failed (ERR_BINARY); upload blocked.` `START_SENSITIVE_DATA_SANITIZER` selects another CLI, and `--no-sanitize` is unchanged.

## 0.39.1

### Patch Changes

- 55c57b0: Stop the Docker cgroup sampler when the counters can never be read (#247). On hosts whose containers have no `memory.events` (the `memory` controller is not delegated, e.g. a root `cgroup.subtree_control` of `cpuset cpu pids`) and whose local cgroup is hidden, the sampler started one `docker exec` and one `docker inspect -f {{.State.Running}}` every interval for the whole life of the task without ever recording a sample. Exit 3 (unreadable counters) from the long-lived stream or from the per-round read now records the reason and stops sampling, as a missing `sh` (exit 126/127) already did; the post-mortem reports `Memory:     unavailable (local cgroup unavailable; Docker exec exit=3: private cgroup v2 counters unreadable)` instead of the last round's error. Other failed rounds are still retried, but each one doubles the wait, up to 60 s (or the interval, if longer); a sample restores the interval. The completion watcher (`docker wait`) still finishes the run.

  Attached `--isolated screen` runs no longer report a failed command as exit 0 when `screen -dmS` returns before `screen -ls` lists the new session. A session missing from `screen -ls` now counts as finished only once its exit-code file is written, or after 20 polls (about 2 s) without the session.

## 0.39.0

### Minor Changes

- CI/CD no longer reports false results (#234). A rejected `npm publish` or any failing release command now fails the release instead of printing success, and the published version is confirmed on the registry: npm gets up to 20 minutes to show it, and a "cannot publish over" conflict is read as "already landed" rather than retried. A release push that loses the race for `main` is rebased and retried. Releases wait for every check their stage requires. A failing Rust test is reported as a failed test rather than as low coverage. `bun test -t <pattern>` keeps the 30s default timeout. Snapshot-resume tests in both languages use a private snapshot lock. The link checker fails on every broken live link, re-checks transient 429/5xx answers, persists its cache and uploads its report. ESLint warnings fail CI and the pre-commit hook. The changeset PR is opened with `RELEASE_PR_TOKEN` so its checks run. Step outputs reach `run:` blocks through `env`, tool versions are pinned, path-filtered workflows re-run when their scripts change, and the npm-publish tests no longer reach the real npm on macOS.

  Support Docker `--memory-reservation` with sizes, daemon percentages and percentage ranges. Validate the soft cap against the effective hard memory limit, record it in status, and preserve or override it across resumes and recovery.

  Reduce Docker cgroup sampler polling with a configurable five-second default, one namespace lookup per sampler, and local cgroup liveness checks. Set `START_COMMAND_CGROUP_SAMPLE_INTERVAL_SECONDS` to a positive whole number of seconds to override the default for attached and detached runs.

  Main pushes publish again (#240). Since #234 the Release job was skipped on every push to `main`: at job level the wildcard `needs.*.result` list also saw the deliberately skipped changeset check behind `test`/`coverage`. Release now compares each needed job by name, and the JavaScript Stage prints every term of the release condition and fails a main push whose release was skipped although all of its needs succeeded.

  Attribute a Docker daemon restart without the host journal (#241). With a mounted `docker.sock` (Docker-outside-of-Docker) or a remote daemon, an exit-137 task is now reported as `killed (docker daemon restart)` when another container finished within the 15 s shutdown window with exit 137/143, or was started again after it, and was not OOM-killed. `exitEvidence.daemonRestartSource` records whether the host journal or the Docker API supported the attribution, and `--status` collects the evidence itself when the detached watcher died with the daemon before it could log any.

  Sample Docker cgroup counters through one long-lived `docker exec -i` per run when the cgroup is only readable through the daemon (a mounted `docker.sock`). The host paces it with one tick per interval on stdin, so the container runs only shell builtins and the stream ends with the sampler; the per-round exec stays as a fallback. Docker is asked for `{{.State.Running}}` only after a round without a sample, and `START_COMMAND_CGROUP_SAMPLE_INTERVAL_SECONDS=off` disables sampling.

  `$ --status` and `$ --list` cost far less with many records (#243). The store is decoded once per content within a process, and a JSON copy of the decoded records next to `executions.lino` (tagged with the store's SHA-256) lets the next process skip the decode entirely. One `docker inspect --type container` now answers every docker probe of a query instead of one or two processes per record, and records whose container is already marked removed are no longer probed. Output is unchanged; probes the batch cannot answer (an old or stubbed `docker`) run one by one as before.

  `--init` / `--no-init` run Docker's bundled tini (`docker run --init`) as PID 1 for docker isolation, so orphaned processes of a long-running task are reaped instead of piling up as zombies (#244). The default stays off; `START_COMMAND_DOCKER_INIT=1` turns it on for every docker launch on a host, and `--no-init` overrides that. The choice is stored with the record, shown as an `init` row in the start block and in `--status`, and carried into `--resume` snapshots and stacked launches; records from before keep running without it. Exit codes and OOM evidence are unchanged, but `--stop` (`docker stop`) now ends a command without a SIGTERM handler with 143 at once instead of 137 after the grace period.

## 0.38.0

### Minor Changes

- 8e62079: Executions now carry a stable identity a supervisor can rely on. A launch with an explicit `--session-id` that already exists is refused with exit 1 (`execution <uuid> already exists; use $ --resume <uuid> -- <command> to continue it, or pass --append-attempt`) instead of replacing the record and truncating its log; `--append-attempt` keeps the record, archives the previous attempt in `attemptHistory` and appends the new attempt to the same log (#229). Every backend (direct, `--isolated-user`, screen, tmux, docker, ssh, and docker resumes of stopped containers) exports `START_EXECUTION_ID`, `START_SESSION_NAME` and `START_ATTEMPT` to the command it runs (#230). `$ --alias <id> <name>` adds a name and `$ --rename <id> <name>` sets the display name of an execution, `--continues <id>` records the execution a fresh launch continues, `--status` reports `aliases` and the continuation `chain`, and `--upload-log` uploads the logs of the whole chain, oldest first (#231).

## 0.37.9

### Patch Changes

- 55ed66d: A Docker snapshot resume can now be supervised safely. `--snapshot-wait <seconds>` (or `START_SNAPSHOT_LOCK_WAIT`) waits for another resume's snapshot on the host and says once which container it is waiting for. `--snapshot-disk-wait <seconds>` (or `START_SNAPSHOT_DISK_WAIT`) re-checks free disk instead of refusing at once. A busy lock and disk that is still short now exit 75 (`EX_TEMPFAIL`), so a caller can tell "retry later" from a real failure. `--remove-original-after <seconds>` removes the original only if the replacement is still running after the delay. `--snapshot-size-hint <bytes>` skips the `docker inspect --size` walk, and `--snapshot-prepare <command>` runs a cleanup command in the started original before the commit. A long `docker commit` writes its elapsed time to the log every minute. The `start-command.snapshot-image` label is documented as a stable interface, and `$ --cleanup <uuid-or-session-name>` removes an execution's containers and then their snapshot images, never forcing a removal (#224).

  `$ --status` now reports `containerState removed` and `containerRemovedObservedAt` when the docker container of a finished detached execution no longer exists, instead of showing the old `containerId` as if the container still held its disk. The removal is recorded when start's own cleanup policy removes the container and when `--status` finds it gone; `containerId` is kept for history, and a docker daemon that cannot be reached is not mistaken for a removed container (#225).

  `$ --status` no longer prints `[object Object]` for nested option values such as `launchOwner`, `exitEvidence`, `resolvedLimits` and `resourceLimitSpecs`: the links-notation output nests them like other objects and the text output prints them as compact JSON (#226).

## 0.37.8

### Patch Changes

- 9ffcae7: A closed stdout/stderr pipe (`$ -- cmd | head -1`) no longer crashes start with an unhandled `EPIPE` and exit code 1: the command keeps running, its log and record are written, and start exits with the command's own exit code (#222).

## 0.37.7

### Patch Changes

- 6499f91: `--cpu-penalty`: `penalizedMs` keeps the time since the last monitor tick when a graceful stop or a supervisor override ends a penalty, so it never decreases (#218).

## 0.37.6

### Patch Changes

- cb594a6: CI/CD: crates.io publishing tries trusted publishing (OIDC) first and falls back to the token secret.

## 0.37.5

### Patch Changes

- 1f6c17c: CI/CD: the release script checks the exit code of every git command and verifies the version commit reached main before publishing. The Rust bump skips versions crates.io already has (#211).

## 0.37.4

### Patch Changes

- 519ce86: CI/CD: the Rust release jobs receive the release deploy key again (the called workflow inherits secrets), and a rejected version push now fails the release instead of reporting success (#211).

## 0.37.3

### Patch Changes

- CI/CD: publish start-command to crates.io through trusted publishing (OIDC, `rust-lang/crates-io-auth-action`) instead of the long-lived `CARGO_TOKEN` / `CARGO_REGISTRY_TOKEN` secrets.

  CI/CD: pass the crates.io token through CARGO_REGISTRY_TOKEN instead of the deprecated `cargo publish --token` flag, and pin GitHub runner images (ubuntu-24.04, macos-15, windows-2025).

## 0.37.2

### Patch Changes

- 65314a3: Attribute exit 137 to recent Docker OOM events when the last cgroup sample misses the final kill. Preserve daemon restart and ordinary-exit safeguards, apply attributed evidence to recovery memory limits, and recompute each archived attempt's status diagnostics independently.

## 0.37.1

### Patch Changes

- c67c92f: Observe Docker CPU limits applied after launch, restore the remembered base on lift and resume, and recover CPU penalty monitors after crashes, zombie/reused-PID locks and transient tick failures.

## 0.37.0

### Minor Changes

- 94db203: Add copy-free Docker command resumes with guarded legacy snapshots, persistent
  task labels, wrapper help flags, private sanitized log uploads, and faithful shell
  argument and exit-code handling. Enforce JavaScript-first CI and shared Rust parity.

## 0.36.0

### Minor Changes

- dbf7ba6: Add Docker launch/recovery resource limits with daemon percentages and random ranges, opt-in delayed CPU penalties, and remote/DinD memory diagnostics. Reserve launches before side effects, atomically publish store locks and database writes, and require exit-time evidence for OOM verdicts while recognizing attributed Docker daemon restarts.

## 0.35.4

### Patch Changes

- 6544236: Scope explicit resume status, memory evidence and log reads to execution attempts; preserve earlier evidence in attempt history and report launch, watcher, output and terminal lifecycle separately.

## 0.35.3

### Patch Changes

- ec0a9cf: Report OOM kill scope as unknown when only cgroup memory counters are available. Allocation events and killed processes have different units, so their comparison cannot establish container, parent or host scope. Preserve raw counters and the exit-code guard for earlier child OOM kills.

## 0.35.2

### Patch Changes

- e234c05: Stop reporting `exitReason: memory-exhaustion (cgroup-oom-killer)` and `memoryExhausted: true` (`Docker reported State.OOMKilled=true`) for executions that exited 0, 1 or any other ordinary code while Docker's sticky `OOMKilled` flag was set. The flag is container-wide (moby/moby#43564): it turns on when _any_ process in the container is OOM-killed, such as a `rustc` child under `cargo test`, and stays on until the next start. It now counts as the exit reason only when the command itself died by SIGKILL (exit 137) or its exit code is unknown, the same rule `--on-kill-resume` uses since #178. `oomKilled: true` is still reported. A stale cgroup reason stored by an older version is dropped by `--status`. An attached container kept after a child OOM kill now says `Docker reports a process in it was OOM-killed`.

  Add `--on-kill-resume-delay <min[-max]>` for `--on-kill-resume`/`--recovery-command`: wait a uniformly random number of seconds (e.g. `30-90`; one number is a fixed delay, the default `0` resumes at once) before each recovery, so executions killed by the same host-wide OOM event do not all restart in the same second and trigger the next one. The chosen delay is printed in the `[Recovery k/N]` line, stored as `delayMs` in `recoveryHistory` and as `lastRecoveryDelayMs`, and shown in the `[Isolation] On kill:` line. A `--stop` or `--terminate` during the wait cancels the pending resume; `--terminate` of the already exited container now reports `recovery-cancelled` instead of failing.

  Record the container's cgroup v2 memory counters for detached Docker executions: the completion watcher samples `memory.max`, `memory.peak` and the `memory.events` `oom`/`oom_kill` counters every second (and once more after the container exits, since the cgroup disappears with it). They are written as a `Memory:` line after the container post-mortem, stored as `cgroupMemory` (`limitBytes`, `peakBytes`, `oomEvents`, `oomKills`) and shown by `--status` as `Cgroup Memory:` with a note telling a container-limit OOM (`oom_kill == oom`) from a host-wide or parent-cgroup OOM (`oom_kill > oom`). A non-zero `oomKills` explains a SIGKILL or unknown exit as a cgroup OOM kill, and each `--on-kill-resume` `recoveryHistory` entry notes `oomEvents`/`oomKills` of the killed run. Hosts without cgroup v2 or with a remote `DOCKER_HOST` record nothing.

## 0.35.1

### Patch Changes

- 27737e3: Do not resume `--on-kill-resume` executions whose main process exited 0–127 on its own while Docker's sticky `OOMKilled` flag was set. Docker sets `OOMKilled` when _any_ process in the container was OOM-killed (a compiler, a test runner, a child `node`) and keeps it until the next start, so a run that survived that and later exited 0 or 1 was resumed as if it had been killed. A run now counts as killed only on exit 137, or on `OOMKilled` without a usable exit code; `oomKilled: true` is still reported in `--status` and the post-mortem.

## 0.35.0

### Minor Changes

- 9679323: Keep Docker resource limits across `--resume <id> -- <command>`, and add `--on-kill-resume <N>` / `--recovery-command <cmd>`. `docker commit` does not capture HostConfig, so the snapshot resume now reads the stopped container's limits with `docker inspect` (including ones applied later with `docker update`) and re-applies the non-default ones (`--memory`, `--memory-swap`, `--memory-reservation`, `--cpus`/`--cpu-quota`/`--cpu-period`, `--cpu-shares`, `--cpuset-cpus`, `--cpuset-mems`, `--pids-limit`, `--shm-size`, `--storage-opt`, `--ulimit`) to the `-resume-N` container, prints them as `[Isolation] Resource limits: ...` and stores them as `resourceLimits`. With `--on-kill-resume <N>` a detached Docker execution whose main process is killed (exit 137 or `OOMKilled`) is resumed in the same container up to N times, running `--recovery-command` (or the original command) with `START_COMMAND_RECOVERY_ATTEMPT` set. The UUID and log file are kept, each attempt is separated by a `[Recovery k/N]` line, and `--status` shows `recoveryAttempts` and `recoveryHistory`. `--stop` cancels further recovery.

## 0.34.1

### Patch Changes

- 2dd9a41: Never finalize a still-running detached Docker container as a success. `docker logs -f` also returns when its own write to the log fails (ENOSPC) or when dockerd restarts, so the completion watcher now asks `docker inspect -f '{{.State.Running}}'` and keeps waiting with `docker wait` until the container really exits. If the watcher still sees a running container, it notes this in the log and leaves the container and the execution record alone: no `docker rm -f`, no `Exit Code: 0` footer, and no `executed` status. A zero `FinishedAt` (`0001-01-01T00:00:00Z`) combined with an exit code of 0 is recorded as `-1` with `exitReason: watcher-lost-container`, not as a success. A child process that is killed by a signal now reports `128+n` (for example `137` for SIGKILL) instead of `0` in `runWithNodeSpawn`, `runAsIsolatedUser` and the command-stream wrapper.

## 0.34.0

### Minor Changes

- 22c1158: Persist the terminal state of a detached Docker execution and record the container post-mortem. The completion watcher now writes `status`, `exitCode`, `oomKilled` and a real `endTime` back into the store instead of leaving the record `executing` forever, so `--status` stops calling the clock at query time and reporting a different "finish" on every call. `endTime` carries its provenance in `endTimeSource` (`docker-finished-at`, `log-footer`, `observed-at`); a stale record keeps `endTime` empty and records `staleDetectedAt` instead of a fabricated finish time. The single `docker inspect` now also collects `StartedAt`, `FinishedAt` and `State.Error`, and both the detached and the attached path write a post-mortem block for a kept container and a one-line note for a removed one. Signal decoding (`128+n`) is shared by the log and `--status`, so `137` reads as `137 (SIGKILL - 128+9)` everywhere.

## 0.33.0

### Minor Changes

- Add `--attach`, `--resume`, `--resume-all` and `--list --running` so a detached isolated session can be re-entered, continued, or repaired after a supervisor restart, and surface an `exitReason` hint when a log shows memory exhaustion.

  Keep argument boundaries when rebuilding the command from `argv`: `start node -e "console.log('hi')"` and `start echo "a  b"` now reach the shell with their quoting intact instead of being re-split by the inner `bash -c`. A single argument still runs verbatim as a shell script, so `start 'ls | wc -l'` keeps working; in the multi-argument form a quoted operator such as `start echo a '&&' echo b` is now a literal word.

  Surface `memoryExhausted` and `memoryExhaustedReason` in `--status` when the log shows the runtime aborted on its own memory limit: a Node/V8 heap-limit abort dies below the container limit, so `oomKilled` stays `false` and the only evidence is the `FATAL ERROR` line the runtime printed. The log tail is now scanned with a 64 KiB window (V8 prints a long native stack trace after the marker), the observation covers attached sessions too, and the kept-container footer no longer asserts a bare `oomKilled=false` next to a fatal marker for exit codes 134/139.

  Fix the release automation breaking on Node 24 with `$ is not a function`. `use-m` returns the raw CommonJS namespace `{ default, 'module.exports' }` instead of the callable default, so `const { $ } = await use('command-stream')` destructured `undefined` and every release job died at its first shell command. All eight affected scripts now go through the shared `scripts/load-command-stream.mjs` loader, which resolves either namespace shape and, when it cannot, throws an error naming the keys it actually saw.

  Also hardens every external command the package spawns. `failure-handler` and
  `ExecutionStore.execClink` interpolated data - the failing command's own name,
  the log path, recorded command text - into shell strings; they now pass an
  argument vector, so a backtick, `$(...)` or `'` in a command is no longer
  executed by a shell. As part of that, `gh issue create` receives the report
  body verbatim: its newlines previously reached GitHub as the two characters
  `\n`. Session ids and isolation usernames are now drawn from `crypto` rather
  than `Math.random()`.

## 0.32.1

### Patch Changes

- 5568403: Keep Docker multi-network regression coverage hermetic while verifying the default bridge route.

## 0.32.0

### Minor Changes

- Allow Docker isolation to join multiple networks before starting the command.

  Make the Docker multi-network integration test hermetic and add opt-in
  `START_DEBUG` tracing to the Docker network lifecycle helpers.

## 0.31.0

### Minor Changes

- b14f11c: Add `--network` and repeatable `--network-alias` options for Docker-isolated commands.

## 0.30.5

### Patch Changes

- d0656c2: Stop `--status` from fabricating a detached session exit code out of the command's own output: the terminal exit code is now read from the anchored three-line footer `start` writes (separator / `Finished:` / `Exit Code:`) in the tail of the log only, and Docker's own `.State.ExitCode` takes precedence over the log text.

## 0.30.4

### Patch Changes

- 734a293: Treat Docker `OOMKilled` as an observation rather than a verdict in `--status` / `--list`: a detached session whose container is still running stays `executing` (with `oomKilled true` alongside), a stopped container reports its real `.State.ExitCode`, and `137` is used only when the container is gone and neither a log footer nor an exit code can be recovered.

## 0.30.3

### Patch Changes

- 55ff85b: Treat detached Docker sessions with `oomKilled` as terminal in status output, using Docker's exit code when available and 137 as the OOM fallback.

## 0.30.2

### Patch Changes

- Apply the CI test runner's 30 second timeout consistently so slower integration-style tests do not fail at Bun's default 5 second limit.

  Surface detached Docker OOMKilled status and preserve abnormal containers under the default cleanup policy.

## 0.30.1

### Patch Changes

- 1a040d6: Use `docker stop` for detached Docker `--stop` control so containers follow Docker's graceful stop lifecycle instead of receiving a raw `SIGINT`.

## 0.30.0

### Minor Changes

- 3d7fe09: Clean up Docker isolation containers by default after completion, preserve host log files, and add explicit `--keep-container`, `--always-cleanup-container`, and `--keep-container-on-fail` cleanup policy flags.

## 0.29.2

### Patch Changes

- 8518034: Record the docker image-preparation phase in the session log (issue #138). When a `--isolated docker` run needs to `docker pull` an image, the pull output is now teed into the session-log file (`/tmp/start-command/logs/isolation/docker/<uuid>.log`) in real time and bracketed with `Preparing image <name>…` / `Image ready (<duration>)` markers (or `Image preparation failed` on error). Previously the minutes spent pulling a (potentially multi-GB) image left no trace in the log, so operators tailing `$ --upload-log <uuid>` during startup saw only the header. The single session-log file is now a gap-free record of the run, including the longest, most failure-prone phase.

## 0.29.1

### Patch Changes

- Fix detached docker `--status`/`--list` reporting a terminal status (`executed`) with the `-1` sentinel while the container is still running (or not visible yet on a slow Docker-in-Docker host). `isDetachedSessionAlive()` now treats a failed `docker inspect` as "unknown" (returns `null`) instead of "stopped", so a session whose container has not appeared yet stays `executing` rather than being marked finished. When a container has genuinely stopped, `enrichDetachedStatus()` resolves the real exit code from the `Exit Code:` log footer and then `docker inspect .State.ExitCode`, only falling back to `-1` when no real code can be obtained.

  Fix `--status` for detached executions resurrecting a completed (killed) record. `enrichDetachedStatus()` no longer flips an already-`executed` record back to `executing` (and nulls its exit code) just because `screen -ls`/`tmux`/`docker` still lists a same-named session — a lingering shell can outlive a SIGKILLed command (e.g. OOM, exit 137). The recorded exit code and the `Exit Code:` log footer that `start` itself writes are now treated as authoritative; the record only flips to `executing` when there is no recorded exit code and no terminal footer in the log.

## 0.29.0

### Minor Changes

- Add Docker isolation runtime controls: `--volume`/`-v`, `--mount`, `--env`/`-e`, and `--privileged`. These are threaded into the underlying `docker run` invocation and recorded in `--status`/`--list` metadata, allowing callers to mount tool credentials, pass environment variables, and run Docker-in-Docker images without wrapping `docker run` themselves.

  Add `--isolation` as an alias for `--isolated` and fail fast on unknown wrapper options.

## 0.28.0

### Minor Changes

- 38d1fe4: Add `--upload-log <id>` to upload a stored execution log with `gh-upload-log`, installing the uploader on demand when it is missing.

## 0.27.2

### Patch Changes

- Keep JavaScript CLI usage text in sync with Docker default-image behavior and
  the checked documentation examples.

  Fix Links Notation indentation for nested process ID arrays in status output and update JavaScript dependencies.

## 0.27.1

### Patch Changes

- fe362a6: Fix CI release automation by making Docker cleanup tests tolerate Windows Docker startup latency and by hardening GitHub release creation.

## 0.27.0

### Minor Changes

- Add `--stop` and `--terminate` controls for detached isolated executions and include best-effort process IDs in status output.

  Fix CI release note generation so language-prefixed GitHub Releases read the package changelog and include exact-version badges.

  Fix release pipeline so multi-changeset merges and JS GitHub Releases work end-to-end. The `merge-changesets.mjs` helper now reads the package name from `package.json` and accepts a `--working-dir` flag, fixing the `ENOENT: no such file or directory, scandir '.changeset'` failure on the JS release workflow when more than one changeset is pending. JS GitHub Releases now also include the exact-version npm badge alongside the existing Rust crates badge.

## 0.26.0

### Minor Changes

- 01fbd90: Add `--list` to show all tracked command executions in Links Notation, JSON, or text format.

## 0.25.5

### Patch Changes

- 02527f9: Teach `scripts/create-github-release.mjs` and `scripts/format-github-release.mjs`
  to honour the `--prefix` argument that both workflows already pass. JavaScript
  releases are now tagged `js-v<version>` with title `[JavaScript] <version>`,
  matching the `rust-v<version>` / `[Rust] <version>` convention needed for the
  mono-repo. Extracted the tag/title construction into `scripts/release-name.mjs`
  with unit tests in `test/release-name.mjs`. See `docs/case-studies/issue-108/`
  for the full analysis.

## 0.25.4

### Patch Changes

- 038b6db: Add `currentTime` to `--status` output when an execution is still `executing`, so users can see the query time alongside `startTime` and compute how long a command has been running.

## 0.25.3

### Patch Changes

- 873781e: Record detached isolation output in the tracked log path in real time.

## 0.25.2

### Patch Changes

- 8f58d2b: fix: support --session name lookups in --status and track detached session lifecycle

  `--status` now accepts session names in addition to UUIDs. Detached mode no longer incorrectly reports immediate completion — status is determined at query time by checking if the actual session is still running.

## 0.25.1

### Patch Changes

- da6df0e: fix: correct license field from MIT to Unlicense (public domain)

  Updated `package.json` to correctly reflect the Unlicense (public domain) license instead of MIT. The project's `LICENSE` file has always contained the Unlicense text; this change aligns the metadata with the actual license.

  Fixes #99

## 0.25.0

### Minor Changes

- c0b3a03: fix: use screenrc-based logging for all screen versions (issue #96)

  The previous fix (v0.24.9) used `-L -Logfile` for screen >= 4.5.1 and tee fallback
  for older versions. The tee fallback failed on macOS with screen 4.00.03 because
  tee's write buffers weren't flushed before the session ended.

  The new approach uses screenrc directives (`logfile`, `logfile flush 0`, `deflog on`)
  that work on ALL screen versions, eliminating both the version-dependent branching
  and the unreliable tee fallback entirely.

  Additional improvements:
  - **Exit code capture**: Commands now report their actual exit code via a sidecar
    file, instead of always reporting 0.
  - **Enhanced retry logic**: 3 retries with increasing delays (50/100/200ms) instead
    of a single 50ms retry.
  - **Better debug output**: Screen isolation debug messages respond to both
    `START_DEBUG` and `START_VERBOSE` environment variables.
  - **New tests**: Exit code capture, stderr capture, and multi-line output verification
    in both JavaScript and Rust.

  Fixes #96

## 0.24.9

### Patch Changes

- 48515a1: fix: capture output from quick-completing commands in screen isolation (issue #96)

  When running a short-lived command like `agent --version` through screen isolation:

  ```
  $ --isolated screen -- agent --version
  ```

  the version output was silently lost — the command exited cleanly (exit code 0)
  but no output was displayed.

  **Root cause:** GNU Screen's internal log buffer flushes every 10 seconds by default
  (`log_flush = 10`). For commands that complete faster than this, the buffer may not
  be flushed to the log file before the screen session terminates.

  **Fix:** A temporary screenrc file with `logfile flush 0` is passed to screen via
  the `-c` option. This forces screen to flush the log buffer after every write,
  eliminating the 10-second flush delay for quick-completing commands.

  A retry mechanism is also added for the tee fallback path (older screen < 4.5.1)
  to handle the TOCTOU race where the log file appears empty when first read
  immediately after session completion.

  Both JavaScript (`isolation.js`) and Rust (`isolation.rs`) implementations are fixed
  with equivalent test coverage added.

## 0.24.8

### Patch Changes

- 1195fc1: Add CI/CD coverage enforcement and Rust/JS test parity checks (issue #93)
  - Add `scripts/check-test-parity.mjs` script to enforce Rust/JS test count within 10%
  - Add coverage job to JavaScript CI/CD workflow (80% minimum threshold)
  - Update `ARCHITECTURE.md` to document dual-language sync requirements
  - Update `REQUIREMENTS.md` to document test coverage requirements and parity rules

## 0.24.7

### Patch Changes

- 1eef620: fix: display `bash -c "..."` commands with quotes in command line output (issue #91)

  When a command like `bash -i -c nvm --version` was passed to Docker isolation,
  the displayed command line was missing quotes around the `-c` script argument,
  making the output misleading (showing `bash -i -c nvm --version` instead of
  `bash -i -c "nvm --version"`).

  A new `buildDisplayCommand()` helper is added in `shell-utils.js` that quotes
  any space-containing `-c` script arguments so the displayed command accurately
  reflects how it was interpreted. Shell command helpers are extracted from
  `isolation.js` into a new `shell-utils.js` module to keep file sizes within limits.

## 0.24.6

### Patch Changes

- cfc5731: fix: pass `bash -c "..."` style commands directly to Docker without double-wrapping (issue #91)

  When a command like `bash -i -c "nvm --version"` was passed to Docker isolation,
  it was incorrectly wrapped in an outer shell: `bash -i -c "bash -i -c nvm --version"`.
  This caused two bugs: (1) the quoted argument `"nvm --version"` was split by the outer
  shell, so `--version` became `$0` instead of part of the script; (2) the sudo advisory
  message printed twice due to two nested bash invocations.

  The fix adds `isShellInvocationWithArgs()` to detect commands that start with a shell
  binary and include `-c`, and `buildShellWithArgsCmdArgs()` to reconstruct the correct
  argv array. Such commands are now passed directly to Docker's exec, just like bare shell
  invocations (issue #84), without any additional wrapping.

## 0.24.5

### Patch Changes

- 1fa812f: fix: show virtual docker pull command before Docker availability errors (issue #89)

  When running `$ --isolated docker --image <image> -- <command>` and Docker is
  not installed or not running, `start-command` now shows the virtual
  `$ docker pull <image>` command that was being attempted before displaying the
  error message.

  Before:

  ```
  │ isolation docker
  │ mode      attached
  │ image     konard/sandbox
  │ container docker-1773150604263-i87zla
  │
  Error: Docker is not installed. Install Docker from https://docs.docker.com/get-docker/
  ```

  After:

  ```
  │ isolation docker
  │ mode      attached
  │ image     konard/sandbox
  │ container docker-1773150604263-i87zla
  │
  $ docker pull konard/sandbox

  ✗
  │

  Error: Docker is not installed. Install Docker from https://docs.docker.com/get-docker/
  ```

  This makes it clear to users what `start-command` was attempting to do and
  why Docker is needed, improving the debugging experience.

## 0.24.4

### Patch Changes

- 6f45c9c: fix: show helpful error message when Docker is not installed (issue #84)

  When running `$ --isolated docker -- bash` and Docker is not installed on the
  machine (not just "not running"), `start-command` now prints a clear error
  message to stderr:

  ```
  Error: Docker is not installed. Install Docker from https://docs.docker.com/get-docker/
  ```

  Previously the command exited silently with code 1, giving no indication of
  why it failed. The user had to manually run `which docker` to discover that
  Docker was not installed at all.

  Also adds `isDockerInstalled()` to `docker-utils.js` to distinguish between
  "Docker CLI not found" and "Docker CLI found but daemon not running", and
  exposes it via the module exports for use in tests.

## 0.24.3

### Patch Changes

- c75983e: fix: hint users when a bare shell exits immediately due to startup file errors

  When running `$ --isolated docker --image <image> -- bash` and the shell exits
  with code 1 within 3 seconds, `start-command` now prints a helpful hint:

  ```
  Hint: The shell exited immediately — its startup file (.bashrc/.zshrc) may have errors.
  Try skipping startup files: bash --norc
  ```

  This covers the post-fix regression from issue #84 where `konard/sandbox`
  images with broken `.bashrc` files cause bash to exit immediately when run
  directly. The hint also appears in the log file for later diagnosis.

  The `bash --norc` (and `zsh --no-rcs`) workaround bypasses startup file
  sourcing and is recognized as a bare shell invocation, so it is passed
  directly to docker without any `-c` wrapping.

## 0.24.2

### Patch Changes

- f870146: perf: skip shell detection probe when command is a bare shell invocation

  When running `$ --isolated docker -- bash`, the tool previously ran a probe
  container (`docker run --rm image sh -c 'command -v bash'`) to detect which
  shell to use, even though the result was unused for bare shell commands.

  Now `isInteractiveShellCommand(command)` is evaluated first, and
  `detectShellInEnvironment` is only called when the command is not a bare shell.
  This avoids up to three unnecessary container starts per invocation and eliminates
  spurious failures when the probe itself fails on images with complex entrypoints.

  Also caches the `isInteractiveShellCommand(command)` result in `isBareShell` to
  avoid redundant calls in both attached and detached code paths.

## 0.24.1

### Patch Changes

- 2cb0101: fix: avoid running shell inside shell when command is a bare shell invocation

  When running `$ --isolated docker --image <image> -- bash`, the tool was
  wrapping the bare `bash` command inside `bash -i -c bash`, causing `.bashrc`
  to be sourced twice and printing errors twice. Same issue affected `zsh`, `sh`,
  and other shells.

  Added `isInteractiveShellCommand()` helper that detects when the user's command
  is a bare interactive shell invocation (e.g. `bash`, `/bin/zsh`, `bash -l`).
  When detected, the command is passed directly to the isolation environment
  instead of being wrapped in another shell. Applies to Docker (attached and
  detached), SSH (attached and detached), and Screen (attached and detached).

## 0.24.0

### Minor Changes

- 2ea7f43: feat: Use interactive shell mode in isolation environments to source startup files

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

## 0.23.0

### Minor Changes

- b85d3cb: feat: Add shell auto-detection and --shell option for isolation environments

  In docker and ssh isolation environments, the shell is now automatically
  selected in order of preference: bash, zsh, sh (auto mode). A new `--shell`
  option allows explicitly specifying the shell to use.
  - Auto mode (default): probes the environment for the best available shell
  - `--shell bash/zsh/sh`: forces a specific shell
  - `--shell auto`: explicitly selects auto-detection mode

  This enables tools like `nvm` to work correctly in Docker containers where
  bash is available but sh does not source the necessary profile scripts.

  Fixes #79

## 0.22.0

### Minor Changes

- 694d85e: feat: Add shell auto-detection and --shell option for isolation environments

  In docker/ssh and other applicable isolation environments, the shell is now
  automatically detected in order of preference: `bash` → `zsh` → `sh`.

  Previously, `/bin/sh` was hardcoded in Docker and SSH isolation, which prevented
  access to tools like `nvm` that require bash. Now, the most feature-complete
  available shell is used automatically.

  Key features:
  - Auto-detect best available shell in Docker containers and SSH hosts (`bash > zsh > sh`)
  - New `--shell` option to force a specific shell (`auto`, `bash`, `zsh`, `sh`)
  - Default mode is `auto` — no need to specify `--shell` for automatic detection
  - `--shell` is passed through in isolation stacking

  Example usage:

  ```bash
  # Auto-detect best shell (default behavior, no option needed)
  $ --isolated docker --image node:20 -- nvm use 20

  # Force bash explicitly
  $ --isolated docker --image ubuntu:22.04 --shell bash -- echo $BASH_VERSION

  # Use sh specifically
  $ --isolated ssh --endpoint user@host --shell sh -- echo hello
  ```

## 0.21.0

### Minor Changes

- bd8fc93: feat: Add isolation stacking support

  Added support for stacking multiple isolation environments in sequence,
  allowing complex isolation chains like:

  ```bash
  $ echo hi --isolated "screen ssh tmux docker"
  ```

  Key features:
  - Space-separated sequences for `--isolated`, `--image`, and `--endpoint` options
  - Underscore (`_`) placeholder for "default/skip" values in option sequences
  - Recursive execution where each level invokes `$` with remaining levels
  - Maximum isolation depth of 7 levels (prevents infinite recursion)

  Example usage:

  ```bash
  # SSH to remote host, then run in Docker
  $ cmd --isolated "ssh docker" --endpoint "user@host _" --image "_ node:20"

  # Create screen session, SSH to host, start tmux, run in Docker
  $ cmd --isolated "screen ssh tmux docker" --endpoint "_ user@host _ _" --image "_ _ _ node:20"
  ```

  Backward compatible: All existing single-level isolation commands work unchanged.

  Fixes #77

## 0.20.4

### Patch Changes

- 688f1f5: fix: Add empty line before result marker for visual continuity
  - Added empty line before result marker (✓/✗) after command output
  - Ensures consistent visual formatting: command → empty line → output → empty line → result marker
  - Applied to both docker pull virtual commands and user commands
  - Tests document the expected visual format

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

## 0.20.3

### Patch Changes

- 3598f38: Fix visual continuity in docker isolation mode (#73)

  The empty line is now properly placed after the command line (e.g., `$ docker pull alpine:latest`)
  instead of before it, maintaining consistent visual structure in the timeline output.

  Before:

  ```
  │

  $ docker pull alpine:latest
  latest: Pulling from library/alpine
  ```

  After:

  ```
  │
  $ docker pull alpine:latest

  latest: Pulling from library/alpine
  ```

## 0.20.2

### Patch Changes

- 4749051: fix: Remove empty line after virtual command to maintain visual continuity
  - Fixed visual continuity break in docker pull output
  - Removed empty line between timeline marker (`│`) and virtual command line (`$ docker pull`)
  - Output now flows continuously from timeline marker to command to output
  - Applies to all virtual command blocks (currently docker pull operations)

  Fixes #73

## 0.20.1

### Patch Changes

- 7e11703: feat: Sync JS implementation with Rust for timeline naming and virtual commands
  - Renamed "spine" terminology to "timeline" throughout the codebase
    - `SPINE` constant → `TIMELINE_MARKER` (old name deprecated)
    - `createSpineLine()` → `createTimelineLine()` (old name deprecated)
    - `createEmptySpineLine()` → `createEmptyTimelineLine()` (old name deprecated)
  - Added virtual command visualization for Docker image pulls
    - When Docker isolation requires pulling an image, it's shown as `$ docker pull <image>`
    - Pull output is streamed in real-time with result markers (✓/✗)
    - Only displayed when image actually needs to be pulled (conditional display)
  - New API additions:
    - `createVirtualCommandBlock()` - for formatting virtual commands
    - `createVirtualCommandResult()` - for result markers
    - `createTimelineSeparator()` - for separator between virtual and user commands
    - `dockerImageExists()` - check if image is available locally
    - `dockerPullImage()` - pull with streaming output
    - `createStartBlock({ deferCommand })` - defer command display for multi-step execution
  - Renamed "isolation backend" to "isolation environment" in docs and error messages
  - All deprecated items have backward-compatible aliases for smooth migration

  Fixes #70

## 0.20.0

### Minor Changes

- ad9e796: feat: Rename spine to timeline, add virtual command visualization for Docker

  This release updates the internal terminology from "spine" to "timeline" for the status output format, and adds automatic visualization of Docker image pull operations as virtual commands.

  Timeline terminology changes:
  - The `│` prefixed output format is now consistently referred to as "timeline" format throughout the codebase
  - All deprecated "spine" names remain available for backwards compatibility
  - API changes are reflected in the Rust library (no breaking changes in JS)

  Virtual command visualization for Docker:
  - When Docker isolation requires pulling an image, it now appears as a separate `$ docker pull <image>` command
  - Pull output is streamed in real-time with success (✓) or failure (✗) markers
  - Only shown when the image actually needs to be pulled (not when using cached images)
  - Provides better visibility into what's happening during Docker-based command execution

  Version bumped to 0.20.0 to match the Rust library version.

  Fixes #70

## 0.19.1

### Patch Changes

- c84c1bb: fix: Always display session/container name in isolation output

  When using isolation backends (screen, docker, tmux), the output now shows the actual session/container name that users need to reconnect to sessions, especially in detached mode. Previously, only the session UUID was shown, but users need the actual backend name to:
  - Reconnect to detached screen sessions: `screen -r <name>`
  - Attach to tmux sessions: `tmux attach -t <name>`
  - View Docker container logs: `docker logs <name>`
  - Remove containers: `docker rm -f <name>`

  Fixes #67

## 0.19.0

### Minor Changes

- 112a78e: Replace fixed-width box output with status spine format
  - Width-independent output that doesn't truncate or create jagged boxes
  - All metadata visible and copy-pasteable (log paths, session IDs)
  - Works uniformly in TTY, tmux, SSH, CI, and log files
  - Clear visual distinction: │ for metadata, $ for command, no prefix for output
  - Result markers ✓ and ✗ for success/failure
  - Isolation metadata repeated in footer for context

## 0.18.0

### Minor Changes

- c918e82: feat: Use OS-matched default Docker image when --image is not specified

  When using `$ --isolated docker -- command`, instead of requiring the `--image` option,
  the system now automatically selects an appropriate default Docker image based on the
  host operating system:
  - macOS/Windows: `alpine:latest` (lightweight, portable)
  - Ubuntu: `ubuntu:latest`
  - Debian: `debian:latest`
  - Arch Linux: `archlinux:latest`
  - Fedora: `fedora:latest`
  - CentOS/RHEL: `centos:latest`
  - Other Linux/Fallback: `alpine:latest`

  This allows users to use Docker isolation with a simple command like:
  `$ --isolated docker -- echo 'hi'`

  Fixes #62

## 0.17.4

### Patch Changes

- 89d04d6: fix: Ensure execution status is updated when process is interrupted

  This fix addresses Issue #60 where `$ --status` shows "executing" for finished commands.

  Changes:
  - Added signal handlers (SIGINT, SIGTERM, SIGHUP) to update execution status when process is interrupted
  - Added `--cleanup` and `--cleanup-dry-run` flags to clean up stale records from crashed/killed processes
  - Added `cleanupStale()` method to ExecutionStore to detect and clean stale records

  The cleanup logic detects stale records by:
  1. Checking if the PID is still running (if on same platform)
  2. Checking if the record has exceeded max age (default: 24 hours)

  Stale records are marked as "executed" with exit code -1 to indicate abnormal termination.

## 0.17.3

### Patch Changes

- a61f1a9: fix: Use Bun.spawn for reliable stdout capture on macOS (Issue #57)

  The previous fix (v0.17.2) using `close` event instead of `exit` did not resolve the issue on macOS. After deeper investigation, we discovered the root cause: Bun's event loop may exit before the `close` event callback can be scheduled, especially for fast commands like `echo`.

  This fix uses Bun's native `Bun.spawn` API with async/await for stream handling when running on Bun runtime. This approach keeps the event loop alive until all streams are consumed and the process exits.
  - Use `Bun.spawn` instead of `node:child_process` when running on Bun
  - Use async stream readers with `getReader()` for real-time output display
  - Use `await proc.exited` to ensure process completion before exiting
  - Fall back to `node:child_process` with `close` event for Node.js compatibility
  - Add verbose logging with `--verbose` flag for debugging

## 0.17.2

### Patch Changes

- d38a67f: fix: Use 'close' event instead of 'exit' for reliable stdout capture on macOS

  The 'exit' event fires when the process terminates, but stdio streams may still have buffered data. On macOS, fast-executing commands like 'echo hi' could exit before stdout data events fired, causing no output to be displayed and no finish block shown.
  - Changed from 'exit' to 'close' event in JavaScript for reliable output capture
  - Updated Rust to use piped stdout/stderr with threads for real-time display and capture
  - Added case study documentation for Issue #57 root cause analysis

## 0.17.1

### Patch Changes

- 82a5297: fix: Improve output uniformity and ensure echo hi works in all modes
  - Fixed truncation of log paths, session IDs, and result messages in output blocks
  - Added consistent empty line formatting before/after command output
  - Ensured proper output display in screen isolation mode
  - Added integration tests for echo command across all isolation modes

## 0.17.0

### Minor Changes

- 1da275c: feat: Improve output block uniformity and add OS-based Docker image detection
  - Move isolation info lines into start block instead of printing them separately
  - Move exit/result messages into finish block instead of printing them separately
  - Add getDefaultDockerImage() to detect host OS and select matching Docker image
  - Default Docker images: ubuntu, debian, archlinux, fedora, centos based on host OS

## 0.16.0

### Minor Changes

- 35f3505: feat: Improve command output formatting with human-readable timestamps and duration
  - Changed timestamp format from `[timestamp] Starting:` to `Starting at timestamp:`
  - Changed finish message from `[timestamp] Finished` to `Finished at timestamp in X.XXX seconds`
  - Added performance metric showing command execution duration
  - Added `formatDuration` helper function for consistent duration formatting

## 0.15.0

### Minor Changes

- 102dbe2: Add dual storage system for command execution tracking using links notation

  This update implements a comprehensive execution tracking system that stores information about each called command:

  **New Features:**
  - Dual storage system: text (.lino files) via lino-objects-codec and binary (.links) via clink
  - Each execution record includes:
    - UUID of the command call
    - Process ID (PID) for process management
    - Status (executing/executed)
    - Exit code
    - Log file path
    - Working directory, shell, platform info
    - Additional execution options and metadata
  - File-based locking mechanism to ensure single-writer access
  - Verification system to check consistency between text and binary databases
  - Integration with clink's string aliases for readable identifiers

  **Configuration:**
  - `START_DISABLE_TRACKING=1` - Disable execution tracking
  - `START_APP_FOLDER` - Custom folder for storing execution records
  - `START_VERBOSE=1` - Show execution IDs during command execution

  **Dependencies:**
  - Added `lino-objects-codec` for links notation serialization
  - Optional `clink` CLI tool for binary database support

  **Testing:**
  - 24 new unit tests for execution store operations
  - CI/CD updated to install clink for integration testing on Linux and macOS
