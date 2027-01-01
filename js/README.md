# start-command — JavaScript package

[![npm version](https://img.shields.io/npm/v/start-command?style=flat)](https://www.npmjs.com/package/start-command)
[![npm downloads](https://img.shields.io/npm/dm/start-command?style=flat)](https://www.npmjs.com/package/start-command)
[![JavaScript CI/CD](https://github.com/link-foundation/start/actions/workflows/js.yml/badge.svg)](https://github.com/link-foundation/start/actions/workflows/js.yml)
[![License: Unlicense](https://img.shields.io/badge/license-Unlicense-blue.svg)](../LICENSE)

JavaScript/Bun implementation of the [`start-command`](../README.md) CLI (`$`).

## Installation

```bash
bun install -g start-command

# Also available from npm registries:
npm install -g start-command
```

## Usage

```bash
$ echo "Hello World"
$ ls -la
$ bun test
$ git status
$ --list
$ --help
$ -i docker -d --label task.tool=codex -- my-task
$ --attach <id>
$ --pause <id>
$ --unpause <id>
$ --resume <id> -- <command>
$ --resume-all
$ --session-id <uuid> --append-attempt -- <command>
$ --continues <id> -- <command>
$ --rename <id> <name>
```

See the project-wide [README](../README.md), [docs/USAGE.md](../docs/USAGE.md),
[docs/PIPES.md](../docs/PIPES.md), and
[docs/EXAMPLES.md](../docs/EXAMPLES.md) for the full user-facing guide and
checked examples.

`-h` also prints usage. Labels persist across Docker resumes. New detached
containers support copy-free command handoff; legacy snapshots require capacity
preflight. Log uploads are private and sanitized with the bundled
`@link-foundation/sensitive-data-sanitizer`; manual `--no-sanitize` opts out.

Snapshot resumes take `--snapshot-wait`, `--snapshot-disk-wait`,
`--remove-original-after`, `--snapshot-size-hint` and `--snapshot-prepare`, and
exit 75 when they should be retried later; `--cleanup <id>` removes one
execution's containers and snapshot images without forcing.

## Embedding in Node and Bun

Install locally with `npm install start-command` or `bun add start-command`.
Import the ESM subpath `start-command/timeline`. The package root runs the CLI.
The subpath leaves the host's arguments, signal handlers and exit code alone.

```js
import { runCommand } from 'start-command/timeline';

export async function launch(modelPath, signal) {
  return runCommand({
    file: 'node',
    argv: ['launcher.mjs', '--model', modelPath],
    env: { NO_COLOR: '1' },
    signal,
    stdout: process.stdout,
    stderr: process.stderr,
    logger: process.stderr,
  });
}
```

`runCommand` passes `file` and the string array `argv` directly to
`command-stream`. Spaces, quotes and shell operators in a path stay literal.
`env` overrides inherited variables for this child only. You can also set
`cwd`. The runner closes child stdin and streams both outputs without
collecting them or creating a log file.

- `stdout` and `stderr` default to the host streams. Supply a writable stream,
  a callback receiving byte chunks, or `null` to discard a stream.
- `logger` receives the header before launch and the finish block after output.
  It defaults to the selected stderr sink. Use a writable stream, a callback
  receiving text, or `null` to suppress the timeline. Callbacks can return
  promises. The header displays the arguments, so keep secrets out of argv.
- Pass an `AbortSignal` to cancel. The promise resolves to `{ status, signal }`
  even for a nonzero exit. A normal exit has a null signal. For example,
  termination by SIGTERM on Unix returns `{ status: 143, signal: 'SIGTERM' }`.
  A signal that was already aborted prevents launch.
- If global command-stream tracing is enabled, set `COMMAND_STREAM_TRACE=false`
  in the host. The runner rejects traced launches because the dependency can
  print the entire child environment.

To render around your own execution code, import `createStartBlock` and
`createFinishBlock` from the same subpath. Both return strings without a
trailing newline. Pass `{ sessionId, timestamp, command }` to the first and
`{ sessionId, timestamp, exitCode }` to the second. The finish block also
accepts `durationMs`, `signal` and `logPath`.

## Development

```bash
cd js
bun install
bun run test
bun run lint
```

## Releases

JavaScript releases are tagged `js-v<version>` and published to both npm and
GitHub Releases. The release title carries the `[JavaScript]` prefix, e.g.
`[JavaScript] 0.25.4`, so JS and Rust releases can be told apart at a glance.

- **Release history**: https://github.com/link-foundation/start/releases?q=%5BJavaScript%5D
- **CHANGELOG**: [`CHANGELOG.md`](CHANGELOG.md) (per-package changelog generated
  by [Changesets](https://github.com/changesets/changesets))

## License

Released into the public domain under the [Unlicense](../LICENSE).

### Docker resource and recovery controls

Launch with `--memory 64m`, `--memory-swap 64m`, `--memory-reservation 32m` and `--cpus 1`, or use daemon
percentages and uniform ranges such as `--memory '70%-80%'`. Memory-swap defaults
to memory. Reservation is a soft cap and must be below the hard memory cap when
one is set. It accepts the same sizes and percentages, is shown in `--status`,
and survives resumes. `--cpu-penalty` enables delayed caps and reports state through status.
Manual `--resume <id> --memory 128m` updates before starting;
`--on-kill-resume-memory` changes memory only after a fresh qualifying OOM.
See the [full resource and recovery guide](../README.md#docker-launch-limits-recovery-limits-and-cpu-penalty)
and [incident research](../docs/case-studies/issue-195/README.md).
