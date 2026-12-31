# Architecture

This document describes the architecture of the `$` command (start-command).

## Overview

The start-command is a CLI tool that wraps shell commands to provide automatic logging, error reporting, natural language aliases, and process isolation capabilities.

```
┌─────────────────────────────────────────────────────────────────────┐
│                         User Command                                 │
│                    $ [options] command [args]                        │
└──────────────────────────────┬──────────────────────────────────────┘
                               │
                               ▼
┌─────────────────────────────────────────────────────────────────────┐
│                         CLI Entry Point                              │
│                        src/bin/cli.js                                │
├─────────────────────────────────────────────────────────────────────┤
│  • Parse command line arguments                                      │
│  • Handle --version, --help flags                                    │
│  • Route to isolation or direct execution                           │
└──────────────────────────────┬──────────────────────────────────────┘
                               │
              ┌────────────────┴────────────────┐
              │                                 │
              ▼                                 ▼
┌─────────────────────────┐      ┌─────────────────────────────────────┐
│   Direct Execution      │      │     Isolated Execution              │
│   (no --isolated)       │      │     (--isolated screen/tmux/docker) │
├─────────────────────────┤      ├─────────────────────────────────────┤
│ • Spawn shell process   │      │ src/lib/isolation.js                │
│ • Capture stdout/stderr │      │ • runInScreen()                     │
│ • Log to temp file      │      │ • runInTmux()                       │
│ • Report failures       │      │ • runInDocker()                     │
└─────────────────────────┘      └─────────────────────────────────────┘
```

## Core Modules

### 1. CLI Entry Point (`src/bin/cli.js`)

The main entry point that:

- Parses command line arguments using `args-parser.js`
- Processes command substitutions using `substitution.js`
- Routes execution to direct mode or isolation mode
- Handles logging and error reporting

### 2. Argument Parser (`src/lib/args-parser.js`)

Parses wrapper options and extracts the command to execute:

```javascript
{
  isolated: null,     // 'screen' | 'tmux' | 'docker' | null
  attached: false,    // Run in attached/foreground mode
  detached: false,    // Run in detached/background mode
  session: null,      // Custom session name
  image: null,        // Docker image name
  keepAlive: false,   // Keep environment alive after command exits
}
```

### 3. Substitution Engine (`src/lib/substitution.js`)

Provides natural language command aliases:

- Loads patterns from `substitutions.lino`
- Matches user input against patterns with variables
- Returns substituted command or original if no match

### 4. Isolation Module (`src/lib/isolation.js`)

Handles process isolation in terminal multiplexers and containers:

```
┌────────────────────────────────────────────────────────────┐
│                    runIsolated()                            │
│              (dispatcher function)                          │
└───────────────┬───────────────┬───────────────┬────────────┘
                │               │               │
        ┌───────▼───────┐ ┌─────▼─────┐ ┌───────▼───────┐
        │  runInScreen  │ │runInTmux  │ │ runInDocker   │
        │               │ │           │ │               │
        │ GNU Screen    │ │ tmux      │ │ Docker        │
        │ multiplexer   │ │ terminal  │ │ containers    │
        └───────────────┘ └───────────┘ └───────────────┘
```

## Isolation Architecture

### Execution Modes

| Mode         | Description                                 | Default Behavior               |
| ------------ | ------------------------------------------- | ------------------------------ |
| Attached     | Command runs in foreground, interactive     | Session exits after completion |
| Detached     | Command runs in background                  | Session exits after completion |
| + Keep-Alive | Session stays alive after command completes | Requires `--keep-alive` flag   |

### Auto-Exit Behavior

By default, all isolation environments automatically exit after command completion:

```
┌───────────────────────────────────────────────────────────────┐
│                    Default (keepAlive=false)                  │
├───────────────────────────────────────────────────────────────┤
│  1. Start isolation environment                               │
│  2. Execute command                                           │
│  3. Capture output (if attached mode)                         │
│  4. Environment exits automatically                           │
│  5. Resources freed                                           │
└───────────────────────────────────────────────────────────────┘

┌───────────────────────────────────────────────────────────────┐
│                    With --keep-alive                          │
├───────────────────────────────────────────────────────────────┤
│  1. Start isolation environment                               │
│  2. Execute command                                           │
│  3. Command completes                                         │
│  4. Shell stays running in session                           │
│  5. User can reattach and interact                           │
└───────────────────────────────────────────────────────────────┘
```

### Screen Isolation

```
┌─────────────────────────────────────────────────────────────────┐
│                     Screen Execution Flow                        │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  Attached Mode:                                                  │
│  ┌─────────────────────────────────────────────────────────┐    │
│  │ Uses detached mode with log capture internally           │    │
│  │ • Start: screen -dmS <session> -L -Logfile <log>        │    │
│  │ • Poll for session completion                            │    │
│  │ • Read and display captured output                       │    │
│  │ • Clean up log file                                      │    │
│  └─────────────────────────────────────────────────────────┘    │
│                                                                  │
│  Detached Mode:                                                  │
│  ┌─────────────────────────────────────────────────────────┐    │
│  │ • Without keep-alive: screen -dmS <session> sh -c cmd   │    │
│  │ • With keep-alive: screen -dmS <session> sh -c "cmd; sh"│    │
│  └─────────────────────────────────────────────────────────┘    │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

### tmux Isolation

```
┌─────────────────────────────────────────────────────────────────┐
│                      tmux Execution Flow                         │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  Attached Mode:                                                  │
│  ┌─────────────────────────────────────────────────────────┐    │
│  │ • tmux new-session -s <session> <command>               │    │
│  │ • Interactive, exits when command completes             │    │
│  └─────────────────────────────────────────────────────────┘    │
│                                                                  │
│  Detached Mode:                                                  │
│  ┌─────────────────────────────────────────────────────────┐    │
│  │ • Without keep-alive: tmux new-session -d -s <session>  │    │
│  │ • With keep-alive: command followed by shell exec       │    │
│  └─────────────────────────────────────────────────────────┘    │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

### Docker Isolation

```
┌─────────────────────────────────────────────────────────────────┐
│                     Docker Execution Flow                        │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  Attached Mode:                                                  │
│  ┌─────────────────────────────────────────────────────────┐    │
│  │ • docker run -it --name <name> <image> sh -c cmd        │    │
│  │ • Interactive, container filesystem preserved by default│    │
│  │ • --rm is added only with --auto-remove-docker-container│    │
│  └─────────────────────────────────────────────────────────┘    │
│                                                                  │
│  Detached Mode:                                                  │
│  ┌─────────────────────────────────────────────────────────┐    │
│  │ • Without keep-alive: docker run -d --name <name> ...   │    │
│  │ • With keep-alive: command followed by shell exec       │    │
│  └─────────────────────────────────────────────────────────┘    │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

### Detached Docker Completion

`start --detached --docker` returns before the container does, so the CLI
process cannot be the one to observe the ending. A detached POSIX shell — the
completion watcher — outlives it and is the only observer left:

```
┌─────────────────────────────────────────────────────────────────┐
│                  Completion Watcher (detached sh)                │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  0. cgroup sampler (bg)        memory.max/peak, memory.events    │
│                                oom/oom_kill every 1s (cgroup v2) │
│  1. docker logs -f <name>      stream output into the log        │
│     while State.Running:       docker wait — the stream can end  │
│                                early (ENOSPC, dockerd restart)   │
│     stop the sampler           one final read, then kill it      │
│  2. docker inspect             ExitCode, OOMKilled, StartedAt,   │
│                                FinishedAt, Error — read once,    │
│                                while the container still exists  │
│  3. cleanup decision           keep → post-mortem block          │
│                                remove → one-line note, then rm   │
│  4. log footer                 Finished: / Exit Code:            │
│  5. finalize the store         status, exitCode, oomKilled,      │
│                                endTime + endTimeSource           │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

The end of `docker logs -f` is not the end of the container: it also returns
when its own write to the log fails (ENOSPC) or dockerd restarts. The watcher
therefore waits on `State.Running`, and a container it still sees running is
never removed, footered or finalized — its record stays `executing`. A zero
`FinishedAt` next to `ExitCode=0` is Docker's zero value, not a success, and is
recorded as `-1` with `exitReason: watcher-lost-container` (issue #174).

Order is load-bearing. The facts are inspected before any `docker rm`, because
a removed container cannot be asked anything. The post-mortem is written by the
shell rather than by the finalizer, so the log does not depend on a second
runtime launch succeeding. Bookkeeping runs last: a record only becomes terminal
once its log is complete.

The cgroup sampler (issue #182, `cgroup-memory.js` / `cgroup_memory.rs`) runs
in the background of the same shell. It finds the container's cgroup through
`docker inspect` (`.Id`, `.State.Pid` → `/proc/<pid>/cgroup`, falling back to
the systemd and cgroupfs driver paths), and every second rewrites one line
(`memory.max memory.peak oom oom_kill`) into a temporary file. The cgroup
vanishes together with the container, so the last good sample is kept when a
read fails. It is stopped after the wait-for-exit step, the sample is moved into
a shell variable, written as the `Memory:` log line after the post-mortem, and
passed to the finalizer and to the recovery step as one more argument
(`cgroupMemory` in the record, `oomEvents`/`oomKills` in `recoveryHistory`).
Hosts without cgroup v2, or a remote `DOCKER_HOST`, produce an empty sample and
change nothing.

The finalizer is the same binary re-invoked through a hidden flag
(`--internal-finalize-detached-docker`), so the store format has exactly one
writer per implementation.

With `--on-kill-resume <N>` (issue #176) the watcher gets one more branch
between steps 2 and 3: when the main process was killed (exit 137, or
`OOMKilled` without a usable exit code — the sticky cgroup flag next to an
exit of 0–127 means a child was OOM-killed and the main process finished on
its own, issue #178) and recovery attempts remain, it hands off to the recovery step instead of cleaning up
(`execution-recovery.js` run directly by Node/Bun, or the Rust binary
re-invoked with the hidden `--internal-recover-detached-docker` flag). The container
command was wrapped at launch in a small `sh -c` selector that runs the
recovery command whenever the `/.start-command-recovery` marker exists, so the
recovery step only has to `docker cp` that marker in, record the attempt
(`recoveryAttempts`, `recoveryHistory`), write a `[Recovery k/N]` separator into
the same log, `docker start` the same container and start a fresh watcher that
follows `docker logs -f --since <restart time>`. A `--stop` sets
`stopRequestedAt` first, so a deliberate stop is never mistaken for a kill.
With `--on-kill-resume-delay <min[-max]>` (issue #181) the recovery step first
sleeps a uniformly random delay in 1-second steps (`recovery-delay.js` /
`recovery_delay.rs`), re-reading `stopRequestedAt` before each step, so a
`--stop` or `--terminate` issued while the container is already exited cancels
the pending resume; `--terminate` keeps the marker even though `docker kill`
fails with "is not running" and reports `recovery-cancelled`.

Snapshot resumes (`--resume <id> -- <command>`) go through `docker commit`,
which drops HostConfig; the resume therefore reads the stopped container's
limits with `docker inspect` first and passes them to `docker run`
(`docker-resource-limits.js` / `docker_resource_limits.rs`).

Attached Docker runs reach the same place by a shorter road: the CLI is still
alive when the container exits, so it inspects the identical five fields itself
and writes the identical post-mortem.

## Logging Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                       Logging Flow                               │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  ┌─────────────┐    ┌──────────────┐    ┌───────────────────┐   │
│  │ Command     │───▶│ Capture      │───▶│ Write to          │   │
│  │ Execution   │    │ stdout/stderr│    │ Temp Log File     │   │
│  └─────────────┘    └──────────────┘    └───────────────────┘   │
│                                                                  │
│  Console Output Format (Timeline):                           │
│  ┌─────────────────────────────────────────────────────────┐    │
│  │ │ session   abc-123-def-456                              │    │
│  │ │ start     2024-01-15 10:30:45                          │    │
│  │ │                                                        │    │
│  │ $ <command>                                              │    │
│  │                                                          │    │
│  │ <command output>                                         │    │
│  │                                                          │    │
│  │ ✓ (or ✗ for failure)                                     │    │
│  │ │ finish    2024-01-15 10:30:46                          │    │
│  │ │ duration  1.234s                                       │    │
│  │ │ exit      0                                            │    │
│  │ │                                                        │    │
│  │ │ log       /tmp/start-command-123.log                   │    │
│  │ │ session   abc-123-def-456                              │    │
│  └─────────────────────────────────────────────────────────┘    │
│                                                                  │
│  Format key:                                                     │
│  - │ prefix → tool metadata                                      │
│  - $ prefix → executed command                                   │
│  - No prefix → program output (stdout/stderr)                    │
│  - ✓ / ✗ → result marker (success/failure)                       │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

## Dual-Language Implementation

The `$` command is maintained in two languages that must stay in sync:

### JavaScript Implementation (`js/`)

Primary runtime version using Bun/Node.js:

```
js/
├── src/
│   ├── bin/
│   │   └── cli.js                  # Main entry point
│   └── lib/
│       ├── args-parser.js          # Argument parsing
│       ├── isolation.js            # Isolation backends (screen/tmux/docker/ssh)
│       ├── substitution.js         # Command aliases
│       ├── execution-store.js      # Execution tracking and history
│       ├── output-blocks.js        # Timeline format output rendering
│       ├── user-manager.js         # User creation/deletion
│       ├── failure-handler.js      # Automatic GitHub issue creation
│       ├── status-formatter.js     # Execution status querying
│       ├── sequence-parser.js      # Isolation stacking sequence parsing
│       └── substitutions.lino      # Alias patterns
├── test/                           # 500+ test cases
└── package.json
```

### Rust Implementation (`rust/`)

Performance-optimized alternative:

```
rust/
├── src/
│   ├── bin/
│   │   └── main.rs                 # Main entry point
│   └── lib/
│       ├── args_parser.rs          # Argument parsing
│       ├── isolation.rs            # Isolation backends (screen/tmux/docker/ssh)
│       ├── substitution.rs         # Command aliases
│       ├── execution_store.rs      # Execution tracking and history
│       ├── output_blocks.rs        # Timeline format output rendering
│       ├── user_manager.rs         # User creation/deletion
│       ├── failure_handler.rs      # Automatic GitHub issue creation
│       ├── status_formatter.rs     # Execution status querying
│       ├── sequence_parser.rs      # Isolation stacking sequence parsing
│       └── mod.rs                  # Module exports
├── tests/                          # 450+ test cases
└── Cargo.toml
```

### Sync Requirements

Both implementations must:

1. **Support the same CLI flags and behavior** — any new option added to one must be added to the other
2. **Share behavioral tests** in `parity/fixtures/contracts.json` and maintain the source and test inventory in `parity/features.json`
3. **Maintain at least 80% weighted line coverage** in both editions. The JavaScript report merges Istanbul line counts from Bun subprocesses. Rust includes CLI subprocesses through LLVM instrumentation.
4. **Share the same substitution patterns** — `substitutions.lino` is shared between both implementations

### Parity Check Script

The feature guard checks the source inventory and test evidence. The test-count script reports trends for both editions.

```sh
bun scripts/check-feature-parity.mjs
bun scripts/check-test-parity.mjs
```

## File Structure

```
start-command/
├── js/                        # JavaScript implementation
├── rust/                      # Rust implementation
├── scripts/                   # CI/CD and release scripts
│   └── check-test-parity.mjs  # Rust/JS test count parity check
├── docs/
│   ├── PIPES.md               # Piping documentation
│   └── USAGE.md               # Usage examples
├── experiments/               # Experimental scripts
├── REQUIREMENTS.md            # Requirements specification
├── ARCHITECTURE.md            # This file
└── README.md                  # Project overview
```

## Design Decisions

### 1. Auto-Exit by Default

All isolation environments exit automatically after command completion to:

- Prevent resource leaks from orphaned sessions
- Ensure consistent behavior across backends
- Match user expectations for command execution

### 2. Log Capture in Attached Screen Mode

Screen's attached mode uses internal detached mode with log capture because:

- Direct attached mode loses output for quick commands
- Screen's virtual terminal is destroyed before output is visible
- Log capture ensures reliable output preservation

### 3. Keep-Alive as Opt-In

The `--keep-alive` flag is disabled by default because:

- Most use cases don't require persistent sessions
- Prevents accidental resource consumption
- Explicit opt-in for advanced workflows

### 4. Uniform Backend Interface

All isolation backends share a consistent interface:

```javascript
async function runInBackend(command, options) {
  return {
    success: boolean,
    sessionName: string,
    message: string,
    exitCode?: number,
    output?: string
  };
}
```

This enables:

- Easy addition of new backends
- Consistent error handling
- Unified logging format

## Execution store contention

The JavaScript and Rust stores share the application folder. A status or list query publishes at most one atomic JSON batch under `observations/` for newly observed removals, pause transitions and confirmed Docker exits of pending launches. Store reads apply these changes immediately. Each change identifies the execution and attempt. A newer pause transition or a completed watcher takes precedence. The next database writer folds the batches into `executions.lino` and retires only the files it read, after the atomic replacement succeeds. Back up the folder together. A reader of the raw lino file alone can miss pending changes.

Writers release `executions.lock` before updating the optional clink mirror. Under `executions.links.lock` they read current records again. Launches skip unrelated queued mirror updates, which a later ordinary write or consistency check drains. A launch retries a database lock timeout once before failing closed. After a successful stop, a busy lock causes the terminal update to use the same durable queue. Disk failures can prevent both writes. Set `START_DEBUG=1` to trace lock acquisition and timeouts.

For detached Docker controls and other sessions that track deliberate stops, the controller publishes a small stop intent in the same journal before invoking the backend (#321). It verifies the marker against the execution UUID and attempt. If publication or verification fails, it reports an error without dispatching. A definite rejection restores the previous marker only while the request still owns it. A lost reply leaves recovery suppressed even though the controller reports failure. Automatic recovery checks for stops after inspection and again before restarting Docker. The store rejects a launch plan if the attempt or stop marker changed before reservation. Pause cleanup also uses the journal. Neither control waits for clink. An ordinary store write or consistency check refreshes Links from current records.
