# start-command Usage Guide

This document provides detailed guidance on using the `$` command effectively, including important information about shell quoting and special characters.

## Table of Contents

- [Quick Start](#quick-start)
- [Using Pipes](#using-pipes)
- [Argument Boundaries](#argument-boundaries)
- [Shell Metacharacters](#shell-metacharacters)
- [Quoting Reference](#quoting-reference)
- [Command Examples](#command-examples)
- [Troubleshooting](#troubleshooting)

## Quick Start

The `$` command wraps any shell command with automatic logging and failure reporting:

```bash
$ echo "Hello World"
$ bun test
$ git status
$ --list
$ --help
$ --upload-log <id>
$ --attach <id>
$ --pause <id>
$ --unpause <id>
$ --resume <id> -- <command>
$ --resume-all
$ --session-id <uuid> --append-attempt -- <command>
$ --continues <id> -- <command>
$ --rename <id> <name>
```

Use `--status <id>` to inspect one stored execution, or `--list` to see all
stored executions. Add `--running` to `--list` to keep only the executions that
are still running. Query output defaults to Links Notation and can be changed
with `--output-format json` or `--output-format text`.

Use `--upload-log <id>` to look up a stored execution by UUID or session name
and run `gh-upload-log` for its saved log file. If `gh-upload-log` is missing,
the command attempts to install it first with Bun or npm.
Uploads use a private sanitized copy made with
`@link-foundation/sensitive-data-sanitizer` in credentials-only mode: secrets
become `[REDACTED]`, while paths, URLs, ports and the rest of each line stay.
The original stays local and a failed sanitization stops the upload with a
value-free `ERR_*` code. `START_SENSITIVE_DATA_SANITIZER` selects the sanitizer
CLI. `--upload-log <id> --no-sanitize` is an explicit manual opt-out. Automatic
reporting always sanitizes.

`--help` and `-h` print the same usage as running `$` without arguments and exit
zero. Only wrapper options before `--` are interpreted: `$ -- grep --help`
executes the command's help.

Docker accepts repeatable `--label KEY=VALUE` options. Caller labels are saved
alongside environment options and reapplied to replacement containers. The
wrapper always adds its reserved `start-command.session`, `.root-session`,
`.uuid` and `.resume-count` labels. Filter live tasks using
`docker ps --filter label=task.tool=codex`. Existing containers retain immutable
creation labels across in-place resumes; changed labels require a snapshot.

Use `--attach <id>` to re-enter a running detached isolated session, and
`--attach <id> --read-only` to follow its output without sending input. Use
`--resume <id>` to restart a stopped one in the same environment, or
`--resume <id> -- <command>` to run a different command against the same
container filesystem. New detached Docker launches reuse the container through
a small command handoff script. Legacy containers and changed labels require a
snapshot, guarded by a host lock and checks for twice the writable-layer size
plus a 10 GiB reserve in both Docker and containerd storage. Snapshot successors
retain the stopped container's memory, CPU and PIDs limits. Add
`--remove-original` to remove the predecessor only after the successor starts,
or `--remove-original-after <seconds>` to remove it only if the successor still
runs after a startup window. `--snapshot-wait <seconds>` and
`--snapshot-disk-wait <seconds>` (or `START_SNAPSHOT_LOCK_WAIT` and
`START_SNAPSHOT_DISK_WAIT`) wait for a busy snapshot lock or for free disk
instead of failing; when the wait runs out the resume exits 75 (`EX_TEMPFAIL`)
so a supervisor can retry it. `--snapshot-size-hint <bytes>` skips the
`docker inspect --size` walk, and `--snapshot-prepare <command>` runs a cleanup
command in the started original before the snapshot. A long `docker commit`
reports its elapsed time every minute in the log. Snapshot replacements carry a
stable `start-command.snapshot-image` label; `$ --cleanup <id>` removes an
execution's containers and then those images, without forcing anything.
Add `--on-kill-resume <N>` and
`--recovery-command <cmd>` to a detached Docker launch to recover from an OOM
kill in the same container automatically, and `--on-kill-resume-delay 30-90`
to wait a random 30–90 seconds before each such resume so that executions
killed by the same OOM event do not all restart at once. On cgroup v2 hosts a
detached Docker execution also records its container's `memory.peak`,
`memory.max` and `oom`/`oom_kill` counters (`cgroupMemory`, a `Memory:` log
line). These raw counters leave OOM scope unknown; comparing allocation events
with killed processes cannot distinguish a container, parent or host OOM.
`--resume-all` re-attaches or reconciles every execution
still marked running, which is what repairs records after a supervisor restart.
See [Execution Tracking](../README.md#execution-tracking) for the full behavior.

Use `--pause <id>` to freeze a detached Docker execution in place with
`docker pause`, and `--unpause <id>` to let the same process continue. A paused
container releases CPU but keeps its memory and disk; use `--stop` when the RAM
must be freed. Add `--pause-reason <text>` and `--paused-by <name>` to record
why and by whom. `--status` reports `dockerState`, `paused` and `pausedAt`, and
`--list --running` keeps paused executions. A paused execution is never treated
as finished, resumed, attached to, cleaned up or auto-recovered; `--stop` and
`--terminate` thaw and stop it as an intentional stop. screen and tmux sessions
cannot be paused. The recorded pause is always reconciled with `docker inspect`,
so a daemon restart (with or without `live-restore`), a reboot or a removed
container is reported as Docker sees it. See
[Pausing and unpausing Docker executions](../README.md#pausing-and-unpausing-docker-executions).

After an explicit resume, `--status <id> --output-format json` and
`--list --output-format json` include `attempt` and `attemptHistory`. Use
`attempt.startedAt` and the byte offset `attempt.logOffset` to select the
current run in the shared log. `attempt.launchAcceptedAt` and
`attempt.watcherAttachedAt` report launch and observation setup separately;
`attempt.lastOutputAt` remains `null` until the resumed Docker command emits
output. Previous exit and memory evidence stays in `attemptHistory`.

A launch with an existing explicit `--session-id` is refused with exit 1;
add `--append-attempt` to run it as the next attempt of that execution in the
same log. Commands see `START_EXECUTION_ID`, `START_SESSION_NAME` (empty for
direct runs) and `START_ATTEMPT`. `$ --alias <id> <name>` and
`$ --rename <id> <name>` name an execution, `--continues <id>` links a fresh
launch to an earlier one, `--status` shows `aliases` and the `chain`, and
`--upload-log` uploads the whole chain's log. See
[Execution identity](../README.md#execution-identity-attempts-and-chains).

For examples checked against the real JavaScript and Rust command output, see
[EXAMPLES.md](EXAMPLES.md).

## Using Pipes

When piping data to a command wrapped with `$`, there are two approaches. **The preferred way is to pipe TO the `$`-wrapped command**:

```bash
# Preferred - pipe TO the $-wrapped command
echo "hi" | $ agent

# Alternative - quote the entire pipeline
$ 'echo "hi" | agent'
```

The first approach is simpler and requires fewer quotes. For detailed information about piping, see **[PIPES.md](PIPES.md)**.

### Quick Examples

```bash
# Pipe text to an AI agent
echo "Explain this code" | $ agent

# Pipe file contents to a processor
cat file.txt | $ processor

# Chain commands, wrap the final one
git diff | $ reviewer
```

## Argument Boundaries

`$` reads the arguments your shell already split for it, and passes them on with
the boundaries intact. Anything you quoted stays one argument, so quotes and
metacharacters inside it are never re-interpreted. A `--` after the command
name is passed to the command.

```bash
$ bun -e "console.log('hi')"    # runs Bun with one -e argument
$ echo "a  b"                   # prints a  b, with both spaces
$ git commit -m "msg with spaces"
$ bash -c 'echo $((1+1))'       # prints 2
$ printf '<%s>\n' -- 'a b' ''   # prints <--> then <a b> then <>
```

A **single** argument is treated as a shell script and runs verbatim, which is
how pipelines, redirection and operators are passed through:

```bash
$ 'cat file.txt | grep pattern'
$ 'bun test && echo "tests passed"'
```

The two forms do not mix: in the multi-argument form an operator you quoted is
just a literal word (`$ echo a '&&' echo b` prints `a && echo b`). Quote the
whole pipeline instead when you want the inner shell to run it.

On Windows the arguments are quoted for PowerShell (a quote is escaped by
doubling it) because that is the shell `$` runs commands with there; on every
other platform they are quoted for the POSIX shell.

## Shell Metacharacters

The following characters are interpreted by the shell before reaching `$`:

| Character | Name       | Purpose                               |
| --------- | ---------- | ------------------------------------- |
| `\|`      | Pipe       | Connects stdout to stdin              |
| `&`       | Background | Runs command in background            |
| `;`       | Semicolon  | Command separator                     |
| `&&`      | AND        | Run next command if previous succeeds |
| `\|\|`    | OR         | Run next command if previous fails    |
| `>`       | Redirect   | Redirect stdout to file               |
| `<`       | Input      | Read input from file                  |
| `$`       | Variable   | Variable expansion                    |
| `` ` ``   | Backtick   | Command substitution                  |
| `*?[]`    | Globs      | Filename expansion                    |

## Quoting Reference

When you need to pass special characters literally to `$`, use quotes:

| Quote Type  | Behavior                               | Use When                                |
| ----------- | -------------------------------------- | --------------------------------------- |
| `'single'`  | Everything is literal, no expansion    | Preserving pipes, special chars exactly |
| `"double"`  | Variables expand, some escaping needed | Need variable expansion inside          |
| `$'...'`    | ANSI-C quoting, escape sequences work  | Need escape sequences like `\n`, `\t`   |
| `` `...` `` | Command substitution (old style)       | Capturing command output (prefer `$()`) |

### Examples with Different Quote Styles

```bash
# Single quotes leave the pipeline for Start's shell to run
$ 'echo "hello" | wc -c'

# Double quotes let the outer shell expand the variable
$ "echo $HOME | wc -c"

# Escaping the dollar sign lets Start's shell expand the variable
$ "echo \$HOME | wc -c"
```

## Command Examples

### Simple Commands (No Quoting Needed)

```bash
$ ls -la
$ bun test
$ git status
$ echo "hello world"
```

### Commands with Pipes

```bash
# Preferred: pipe TO the $-wrapped command
echo "hello" | $ grep "h"
cat file.txt | $ processor
git log | $ reviewer

# Alternative: quote the entire pipeline
$ 'cat file.txt | grep pattern'
$ 'printf "%s\n" "quoted pipeline" | cat'
```

### Commands with Redirection (Quoting Required)

```bash
$ 'echo "data" > output.txt'
$ 'cat < output.txt'
$ 'sh -c "echo warning >&2" 2>&1 | tee test.log'
```

### Commands with Logical Operators (Quoting Required)

```bash
$ 'test -f output.txt && cat output.txt'
$ 'false || echo "fallback succeeded"'
```

### Commands with Background Processes (Quoting Required)

```bash
$ 'sleep 0.1 && echo "done" &'
```

### Commands with Variables

```bash
# The outer shell expands the variable before Start sees it
$ echo "$HOME"

# Start's shell expands the variable while running the script
$ 'echo $HOME'

# The command receives the literal variable name
$ echo '$HOME'
```

## Troubleshooting

### Problem: Pipe Output Goes to Wrong Place

**Symptom:** Running `$ cmd1 | cmd2` and cmd2 receives unexpected output.

**Solutions:**

1. Pipe TO $: `cmd1 | $ cmd2` (preferred)
2. Quote: `$ 'cmd1 | cmd2'`

### Problem: Variables Not Expanding

When `$ echo '$HOME'` prints `$HOME`, use `$ echo "$HOME"` to expand the
variable in the outer shell. Use `$ 'echo $HOME'` to expand it in Start's shell.

### Problem: Special Characters Causing Errors

**Symptom:** Commands with `*`, `?`, `[`, `]` behave unexpectedly

**Solution:** Quote the command or escape the characters:

```bash
$ 'printf "<%s>\n" *.txt'    # Start's shell expands the glob
$ printf '<%s>\n' \*.txt    # The command receives *.txt literally
```

### Problem: Command with Internal Quotes

**Symptom:** `$ 'echo "hello 'world'"'` prints `hello world`. The outer shell
consumes the inner apostrophes before Start receives the script.

**Solution:** Use different quote styles or escape:

```bash
$ "echo \"hello 'world'\""     # Use double quotes with escaping
$ $'echo "hello \'world\'"'    # Use ANSI-C quoting
```

## Further Reading

- [PIPES.md](PIPES.md) - Detailed guide on piping with `$`
- [Bash Reference Manual - Quoting](https://www.gnu.org/software/bash/manual/html_node/Quoting.html)
- [Bash Reference Manual - Pipelines](https://www.gnu.org/software/bash/manual/html_node/Pipelines.html)
- [POSIX Shell Command Language](https://pubs.opengroup.org/onlinepubs/9699919799/utilities/V3_chap02.html)
- [Case Study: Issue #28 - Shell Quoting Analysis](case-studies/issue-28/README.md)

## Docker resource controls and exit evidence

`--memory`, `--memory-swap`, `--memory-reservation`, and `--cpus` accept positive absolute values, daemon
percentages, or uniform percentage ranges. Swap defaults to memory. Values resolve
once at creation and survive a plain resume. `--memory-reservation 64m` (or
`N%` of daemon RAM) sets a soft cap, strictly below `--memory` when a hard cap
is set, and appears in `--status` alongside its resolved bytes. `--resume <id> --memory 128m` and
`--on-kill-resume-memory '70%-80%'` apply overrides before the command starts;
the latter requires fresh exit-time OOM evidence.

`--cpu-penalty` enables timestamp-weighted hysteresis with a default 2-CPU cap,
95%/15m trigger and 65%-of-cap/15m release. All five settings have matching
`--cpu-penalty-*` flags and `ms/s/m/h` duration units. State is visible in status.

Attached and detached memory diagnostics use a local cgroup or daemon exec with
a private namespace and shell. Missing counters produce an explicit unavailable
line plus HostConfig memory limit and stop sampling (#247); other failed rounds
back off exponentially up to 60 s. Historical child OOMs and a sticky flag cannot
explain a later SIGKILL; matching Docker service journal evidence identifies a
daemon restart, otherwise the cause stays unknown.

See the [full guide](../README.md#docker-launch-limits-recovery-limits-and-cpu-penalty)
and [requirements and verification](case-studies/issue-195/README.md).

## Detached Docker setup

The first releases targeted for this interface are **start-command 1.2.0** (Bun) and **Rust 1.3.0**. Earlier releases lack the setup queries. Check for `--docker-setup` in `start --help` before switching a caller. Without it, detached launches continue to run immediately.

Use [the caller example](../examples/docker-setup.sh) with a local Docker daemon and a trusted Linux image. The option overrides the image entrypoint and needs `/bin/sh`, `/proc/uptime`, `date`, `mkdir` and fractional `sleep`. The daemon must be able to bind mount the execution store at its host path. Keep the store private on a filesystem supporting hard links. Use the same store and Docker context for every query. The gate reserves `/run/start-control` and `/run/start-events`. A privileged workload or anyone with write access to the store can alter evidence.

1. Pick a unique UUID and launch `start --isolated docker --detached --docker-setup 90 --session-id UUID --session NAME --image alpine:3.23 --shell sh -- your-command` in the background. Save the UUID before launch. The setup budget is 1–86400 whole seconds from entrypoint readiness.
2. Run `start --setup-wait UUID` independently. It returns a JSON snapshot when ready or when a decision or failure intervenes. The client polls for up to 60 seconds per invocation. A client wait timeout leaves the gate unchanged. Only prepare when `stage` is `ready-for-setup` and `verified` is true. Check the attempt and use the full `containerId` for all preparation. Keep file projection, resource checks and any secrets in the caller. Avoid putting credentials in command arguments or logs.
3. Pass the opaque `handle` from that snapshot to `start --setup-release HANDLE` or `start --setup-abort HANDLE`. An earlier launching handle permits cancellation before creation. The first decision wins. Repeating it is safe. Conflicts, wrong attempts and replaced identities fail. After release use normal execution controls to stop the workload.
4. Reconnect with `start --setup-status UUID` after a lost reply. A `decision` of `release` can precede `commandStarted`. The started receipt marks entry into the workload shell immediately before exec. It cannot guarantee successful exec or application progress. A missing or replaced container has `verified: false`. Never rerun a command just because the acknowledgement is missing.

`timingsMs` gives monotonic milliseconds relative to readiness, including the release observation and workload handoff when reached. `launcherElapsedMs` measures host preparation through Docker's response and remains null while pending. `setupDeadlineUnixMs` is a whole-second wall clock estimate. The container enforces the deadline on its monotonic clock even if every client disappears. A disconnected caller can return before expiry. Cancellation, abort and expiry prevent an unreleased command from starting. The gate exits 125 on abort or expiry. Inspect `setupError` and `launcherError` independently. A user command returning 124 has `commandStarted: true` and `workloadExitCode: 124` once Docker confirms exit.

Setup retains the container for inspection. Use `--status` or `--list` to reconcile an abandoned reservation after exit. Remove the container by ID after collecting evidence. Automatic removal and automatic recovery are incompatible with setup. The gate is single-use, including after a container restart. For a new attempt use `--append-attempt` with the same execution UUID, a fresh session name and a new setup budget.
