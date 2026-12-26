# Resource ownership

The launcher owns the children, pipes, listeners, timers and temporary files it creates until it releases them or hands them to another owner. A user-supplied server remains under the user's control. Explicitly detached jobs may outlive the CLI.

## Checks

Run `bun run check` in `js/`. Both ESLint configurations load [resources/ownership](../js/resource-ownership.mjs), including for repository scripts. Run `bun test ./test/resource-ownership.js` in the same directory to exercise accepted and rejected examples and verify the Rust lint configuration.

- Pair `openSync` with `closeSync` in a `finally` block, or expose an explicit `close()` on a returned sink. Close awaited file handles in `finally`. The synchronous check also recognizes an immediate open and close.
- Clear intervals and remove named abort listeners in `finally`, including when a task completes without receiving an abort.
- Observe child exit or close, arrange shutdown, or return the child to its caller. Calling `unref()` alone leaves the process running. The rule accepts it for an explicitly detached launch.

The Rust stage runs Clippy through its existing package checks. [Cargo.toml](../rust/Cargo.toml) denies zombie processes, forgotten values with destructors and silently discarded futures. [clippy.toml](../rust/clippy.toml) disallows the allocation leaks exposed by `Box::leak`, `Vec::leak` and `String::leak`. With Clippy installed, run `bun experiments/resource-ownership/check.mjs` from the repository root to compile six negative examples and check each diagnostic. This focused probe never executes the fixture.

## Reviewing lifecycle changes

These guards recognize common API calls and local bindings. They cannot establish that every path runs cleanup, that a returned owner is eventually closed, or that a subprocess shuts down its descendants. Check early returns, synchronous launch errors, rejected promises, timeouts, cancellation and repeated calls with the same signal. In particular:

- Consume HTTP bodies or cancel unused ones, including error responses before retries.
- Limit data retained while draining pipes. Rust tool output uses a bounded queue of eight chunks of up to 8 KiB each in addition to the configured capture limit.
- Close the parent's copy of redirected descriptors immediately after spawn. Stop owned services even if startup or log setup fails. Release escalation timers when the child closes.
- Reap Rust children after termination. Detached SSH and Docker watchers have a waiter while the host process is alive. After host exit, the operating system's child reaper takes over. Containers running as PID 1 need a functioning init or equivalent reaper.
- Close the diagnostics worker's input before waiting for it, then remove the sample and reason files independently.

Use local stand-ins for tests. The task-loop and CLI fixtures in `js/test/regression-255-loop.js` and `js/test/regression-255-cli.js` exercise cleanup without an AI provider. Never use live inference to test resource handling.
