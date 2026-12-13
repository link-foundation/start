# OpenCode terminal case study

## Incident and evidence

[Issue #280](https://github.com/link-foundation/start/issues/280) was opened on
2026-12-09 at 19:27 UTC. The report lists start-command 0.46.0, Bun 1.4.5,
macOS 15.7.7 on arm64, GNU Screen 4.00.03 and Docker 29.8.2. tmux was absent
from that machine. The first screenshot shows OpenCode drawing into part of
the terminal on a direct launch. The second shows Screen leaving escape
sequences at the shell prompt after exit. The issue also requests equivalent
terminal handling for tmux and Docker. The two images and GitHub response are
preserved as [direct report](direct-opencode.png),
[Screen report](screen-opencode.png), [issue](issue-280.json) and
[comments](issue-280-comments.json).

The investigation first used a finite PTY to check `isatty`, startup dimensions,
resizes, input, and exit status independently of OpenCode. It exposed a row
reserved by the tmux status bar and application frames erased by the Screen
client on exit. A separate probe then observed two replies to one cursor
position request through a PTY attached to a real terminal and the
command-stream headless emulator. The fixed build was exercised with OpenCode
1.19.5 using an isolated home, no model request, and the same terminal profile
for each backend. Each session started at 116×34, resized to 137×42, and exited
with `/exit`.

The [base-commit PTY transcript](direct-0.46.0-probe.log.gz) shows the direct
fixture exiting without keeping its final frame. A [GNU Screen 4.00.03
recording](screen-4.0.3.cast.gz) confirms the full OpenCode session with the
older upstream Screen version. The Linux build used `openpty` in place of
obsolete SVR4 headers. Its Unicode drawing required Screen's `-U` flag. Native
Screen handled input more reliably than an extra Bun PTY in the full CLI
experiment, so JavaScript hands Screen the caller's terminal directly.
The macOS CI probe confirmed the viewport, resize and final frame, then
detected that the native Screen client changed the caller's terminal settings.
The launcher and tracked Screen reattachment now restore the saved settings
when the client exits. The probe keeps its controlling session alive through
the comparison because macOS revokes the terminal when its session leader
exits. [macOS CI transcript](https://github.com/link-foundation/start/actions/runs/49035837882/job/150830477757)

After restoration, the macOS probe saw only the `PENDIN` bit change. Darwin
sets that input-state bit when returning to canonical mode and clears it on a
read. The probe compares the terminal settings with `PENDIN` masked on macOS.
[Restoration transcript](https://github.com/link-foundation/start/actions/runs/49036964409/job/150834130128)
[Darwin terminal implementation](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/tty.c)

The Linux coverage job exposed a second timing issue. The Docker client
reads the terminal size and sends its first resize request before it
subscribes to `SIGWINCH`. The resize can be lost while that request is in
flight. A temporary Unix-socket proxy held the request open and reproduced
the stale 116×34 viewport with Docker CLI 29.10.1. JavaScript and Rust now
resend the resize signal on a bounded schedule for attached Docker clients.
The PTY regressions exercise that startup window with a real daemon.
[Before](docker-resize-before.log.gz) [After](docker-resize-after.log.gz)
[Coverage transcript](https://github.com/link-foundation/start/actions/runs/49037805704/job/150836858374)
[Docker CLI report](https://github.com/docker/cli/issues/7606)

The next Linux suite reached the Docker resize successfully and exposed a
tmux startup race. A detached keep-alive launch connected just as the server
for a previous short command exited. Stock tmux 3.8a reproduced the error on
launch 19 in a bounded sequence. A separate probe drops the first connection
before it reaches a server. The launcher retries idle pane creation once,
then installs logging and starts the application. The probe verifies one
application run, its log footer, and a session that remains available to
reattach. [Before](tmux-startup-before.log.gz) [After](tmux-startup-after.log.gz)
[Linux test transcript](https://github.com/link-foundation/start/actions/runs/49039276777/job/150841697515)
[tmux report](https://github.com/tmux/tmux/issues/6016)

Rust coverage later caught an attached tmux session replaying an earlier
frame after drawing the final frame live. tmux drained its pane data into
the logging pipe, and the client exited before `cat` had written the final
bytes to the log. The probe now delays the pipe writer to reproduce the
race. Both launchers use the writer's completion marker before rendering a
completed pane's log. Detaching from a live pane skips the wait.
[Coverage transcript](https://github.com/link-foundation/start/actions/runs/49044899028/job/150862316387)
[tmux pane teardown](https://github.com/tmux/tmux/blob/3.8a/window.c#L495-L516)

| Run    | Live at 137×42                | Scrollback after exit             | Terminal recording          |
| ------ | ----------------------------- | --------------------------------- | --------------------------- |
| Direct | [Screenshot](direct-live.png) | [Screenshot](direct-finished.png) | [asciicast](direct.cast.gz) |
| Screen | [Screenshot](screen-live.png) | [Screenshot](screen-finished.png) | [asciicast](screen.cast.gz) |
| tmux   | [Screenshot](tmux-live.png)   | [Screenshot](tmux-finished.png)   | [asciicast](tmux.cast.gz)   |
| Docker | [Screenshot](docker-live.png) | [Screenshot](docker-finished.png) | [asciicast](docker.cast.gz) |

The recordings include the startup block, input, resize, live full-screen
updates, retained application frame, and finish block. The after screenshots
are renders of the recorded terminal, so the start block may be above the
visible scrollback. OpenCode's tips and the multiplexers' terminfo capabilities
account for minor content and color differences between recordings.

The Rust binary also ran OpenCode 1.19.5 through the same recorder on Linux.
Each session resized to 137×42 and retained the final frame above the finish
block. [Direct](rust-direct.cast.gz) [Screen](rust-screen.cast.gz)
[tmux](rust-tmux.cast.gz) [Docker](rust-docker.cast.gz)
[GNU Screen 4.00.03](rust-screen-4.00.03.cast.gz)

## Causes and fixes

| Requirement                                           | Cause and implementation                                                                                                                                                                                                                                                                                                                  | Verification                                                                                                                                                              |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Direct TUI fills and resizes with the caller          | Bun and Node streamed stdout and stderr through pipes. Applications fell back to their non-TTY dimensions even with inherited stdin. Attached runs now open a PTY with the caller's dimensions and relay input, output and resize.                                                                                                        | The probe checks 116×34, 137×42, input and exit status.                                                                                                                   |
| Screen stays interactive and leaves the shell usable  | The old attached path started Screen detached and polled its logs. Replaying a raw log fed application queries and terminal state changes to the caller after the app had closed. The attached Screen client now draws live with `altscreen on`. Its window log is read through a passive emulator at exit.                               | The probe compares terminal attributes before and after the command. The live recording and final screenshot show the full viewport and a readable finish block.          |
| tmux matches the caller's dimensions                  | Its status bar reserved a row. The attached pane disables the status bar and opens its log pipe before launching the application. Detached launches prepare an idle pane, then open its log pipe and start the application in one command queue. | The probe sees all rows at both dimensions. The detached test drops a connection during startup and verifies a single launch and a reattachable session. |
| Docker matches the host dimensions and input          | Passing `-t` to Docker gives the container a PTY, and the Docker client still needs an attached terminal to measure and monitor its dimensions. Running the client under the same relay provides that terminal.                                                                                                                           | The real Docker probe and OpenCode recording verify the end-to-end resize.                                                                                                |
| Keep the final TUI frame, startup and finish          | Alternate-screen APIs discard the app viewport when leaving it. The relay records a shadow frame before the application leaves the alternate buffer, emits its styled contents after terminal restoration, then lets the normal finish block print. Screen and tmux also expose the child stream before their clients erase the viewport. | The probe checks the frame precedes the finish block and preserves a nonzero application exit status.                                                                     |
| Cover every affected entry point                      | JavaScript and Rust route direct launches and attached isolation clients through the PTY relay when their terminal is interactive. The attached SSH and sudo paths also use this terminal handling. Redirected and detached calls retain their log-oriented paths.                                                                        | Shared JavaScript and Rust regression tests exercise all four reported backends when installed.                                                                           |
| Study existing components and report upstream defects | command-stream's `TerminalBuffer` is reused for offline frame rendering. Its active `openTerminal` emulator and a real terminal can both reply to one application request, so the attached relay makes the real terminal the only responder.                                                                                              | The bounded duplicate-reply reproducer, workaround and suggested upstream API are in [command-stream #257](https://github.com/link-foundation/command-stream/issues/257). |
| Retain diagnostic data                                | The original attachments and issue data, comparable terminal recordings, and reproduction scripts are checked in. `START_DEBUG=1` adds PTY launch, resize and exit details to available JavaScript logs, plus existing isolation tracing.                                                                                                 | The probe can save a raw transcript for each backend.                                                                                                                     |

Native Bun.Terminal supplies dimensions and resize on Unix. JavaScript uses
node-pty on Node or when Bun's native PTY is unavailable. Rust uses the Unix
PTY API and the vt100 parser to handle the same observable behavior. Screen's
`-L` and `altscreen` directives are available in the 4.0.3 GNU source from the
[GNU archive](https://ftp.gnu.org/gnu/screen/). tmux's `pipe-pane` captures the
application stream independently of the outer client. Docker's terminal
monitor queries the CLI's TTY and relays size changes to the daemon.
[Bun.Terminal](https://bun.com/docs/runtime/child-process#terminal-pty-support)
[GNU Screen virtual terminal](https://www.gnu.org/software/screen/manual/html_node/Virtual-Terminal.html)
[tmux manual](https://man.openbsd.org/tmux)
[Docker terminal sizing code](https://github.com/docker/cli/blob/master/cli/command/container/tty.go)

## Reproduce

From the repository root, run the focused integration, or capture an actual
OpenCode session. The standalone OpenCode binary must match the host architecture
and, for the Docker capture, the Linux container. Screen, tmux and Docker are
checked individually when available. Run the recorder with Bun and install
Node.js for the `command-stream` 3.4.0 PTY helper. For a Docker recording,
pull `debian:bookworm-slim` before starting the bounded capture.

```sh
bun test ./js/test/regression-281.js
bun experiments/issue-280/opencode.mjs bun /absolute/path/to/opencode screen /tmp/opencode-screen
bun experiments/issue-280/command-stream-query.mjs
python3 -B experiments/issue-280/tmux_startup_race.py --exercise-stock
```

Replace `screen` with `direct`, `tmux` or `docker` for the other recordings.
Pass the absolute path to the compiled `start` binary in place of `bun` to
record the Rust launcher.
The real OpenCode captures are from Linux, including the upstream build of
Screen 4.00.03. The original Apple-provided binary requires a macOS host.
The Rust relay uses Unix PTYs. Windows Rust continues to use its existing
console launch path.
