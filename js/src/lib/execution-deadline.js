import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  shellQuote,
  createShellLogFooterSnippet,
} from './isolation-log-utils.js';
import { DEFAULT_APP_FOLDER, ExecutionStore } from './execution-store.js';
import { userCleanupCommand } from './user-manager.js';

const units = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };

function parseDeadline(args, index, options) {
  const arg = args[index];
  if (arg !== '--timeout' && !arg.startsWith('--timeout=')) {
    return 0;
  }
  const separate = arg === '--timeout';
  const value = separate ? args[index + 1] : arg.slice('--timeout='.length);
  const match = /^(\d+)(ms|s|m|h|d)?$/.exec(value ?? '');
  const ms = match && Number(match[1]) * units[match[2] || 's'];
  if (!ms || !Number.isSafeInteger(ms) || ms > 31536000000) {
    throw new Error(
      'Invalid --timeout duration. Use a positive duration up to 365d (for example 10, 90s, or 15m).'
    );
  }
  options.timeoutMs = ms;
  return separate ? 2 : 1;
}

// Capture the container ID and the running attempt before the timer starts.
// The completion watcher cancels the sleeper on natural exit and waits for an
// in-flight stop to settle before it decides whether this attempt timed out.
function deadlineScript(name, ms, stopTimeout, waitForStart = false) {
  const target = shellQuote(name);
  const grace =
    stopTimeout === null || stopTimeout === undefined
      ? ''
      : ` -t ${stopTimeout}`;
  const getAttempt = `docker inspect --format '{{.Id}} {{.State.Running}} {{.State.StartedAt}}' ${target} 2>/dev/null`;
  return [
    'sleeper=',
    'trap \'if [ -n "$sleeper" ]; then kill "$sleeper" 2>/dev/null; wait "$sleeper" 2>/dev/null; fi; exit 0\' TERM',
    `attempt="$(${getAttempt})"`,
    ...(waitForStart
      ? [
          `while case "$attempt" in *' false 0001-'*) true;; *) false;; esac; do sleep 0.05; attempt="$(${getAttempt})"; done`,
        ]
      : []),
    `case "$attempt" in *' true '*) ;; *) exit 0;; esac`,
    `sleep ${ms / 1000} & sleeper=$!`,
    'wait "$sleeper" || exit 0',
    "trap '' TERM",
    'id=${attempt%% *}',
    `if [ "$(docker inspect --format '{{.Id}} {{.State.Running}} {{.State.StartedAt}}' "$id" 2>/dev/null)" = "$attempt" ] && docker stop${grace} "$id" >/dev/null 2>&1; then exit 124; fi`,
    'exit 0',
  ].join('; ');
}

function startAttachedDeadline(containerId, options) {
  if (!options.timeoutMs) {
    return () => Promise.resolve(false);
  }
  const timer = spawn(
    'sh',
    [
      '-c',
      deadlineScript(containerId, options.timeoutMs, options.stopTimeout, true),
    ],
    { stdio: 'ignore' }
  );
  const finished = new Promise((resolve) => {
    timer.once('error', () => resolve(false));
    timer.once('exit', (code) => resolve(code === 124));
  });
  return () => {
    timer.kill('SIGTERM');
    return finished;
  };
}

function completionCommand({ executionId, attemptNumber = 1 }) {
  if (!executionId) {
    return ':';
  }

  const appFolder = path.resolve(
    process.env.START_APP_FOLDER || DEFAULT_APP_FOLDER
  );
  return `START_APP_FOLDER=${shellQuote(appFolder)} START_DISABLE_TRACKING=${shellQuote(process.env.START_DISABLE_TRACKING || '')} ${[
    process.execPath,
    import.meta.filename,
    executionId,
    attemptNumber,
  ]
    .map(shellQuote)
    .join(' ')} "$code" "$timed_out"`;
}

// Reap an uncooperative foreground command without killing its terminal or
// the wrapper that records its exit. The recorded PID must still be our child.
const forceTerminalStop = `
  if [ -f "$state/finished" ] || ! read -r pid < "$state/command-pid"; then exit 0; fi
  ps -e -o pid= -o ppid= | awk -v root="$pid" -v parent="$$" '
    { if ($1 == root && $2 == parent) owned=1; next_pid[$1]=first[$2]; first[$2]=$1 }
    END {
      if (!owned) exit
      queue[count=1]=root
      for (i=1; i<=count; i++)
        for (child=first[queue[i]]; child; child=next_pid[child]) queue[++count]=child
      for (i=count; i>0; i--) print queue[i]
    }' | while read -r child; do
      [ ! -f "$state/finished" ] || break
      kill -KILL "$child" 2>/dev/null
    done`;

// Use the multiplexer stop operation in the window/pane we started. The
// command keeps its normal foreground PTY, including stdin and job control.
function terminalCommand(backend, command, options, state) {
  const stop =
    backend === 'screen'
      ? `screen -S "$STY" -p "\${WINDOW:-0}" -X stuff ${shellQuote('\x03')}`
      : 'tmux send-keys -t "$TMUX_PANE" C-c';
  const finish = options.detached
    ? `__start_command_exit=$code; ${createShellLogFooterSnippet()}; ${completionCommand(options)}; rm -f "$state/run" "$state/expired" "$state/finished" "$state/command-pid"; rmdir "$state/settled" "$state"`
    : 'printf "%s %s\\n" "$code" "$timed_out" > "$state/result"';
  const cleanup =
    options.cleanupUser && options.user
      ? userCleanupCommand(options.user)
      : ':';
  const commandArgs = [
    options.user ? 'sh' : options.terminalShell,
    '-c',
    command,
  ]
    .map(shellQuote)
    .join(' ');
  const script = [
    `state=$1; delay=${options.timeoutMs ? options.timeoutMs / 1000 : ''}; set -- ${commandArgs}`,
    "trap ':' INT",
    'if [ -n "$delay" ]; then',
    '(',
    '  sleeper=',
    `  cancel='if [ -n "$sleeper" ]; then kill "$sleeper" 2>/dev/null; wait "$sleeper" 2>/dev/null; fi; exit 0'`,
    '  trap "$cancel" TERM',
    '  sleep "$delay" & sleeper=$!',
    '  wait "$sleeper" || exit 0',
    '  mkdir "$state/settled" 2>/dev/null || exit 0',
    "  trap '' TERM",
    `  ${stop} >/dev/null 2>&1`,
    '  : > "$state/expired"; sleeper=',
    '  trap "$cancel" TERM',
    '  [ ! -f "$state/finished" ] || exit 0',
    '  sleep 10 & sleeper=$!',
    '  wait "$sleeper" || exit 0',
    forceTerminalStop,
    ') & timer=$!',
    'export START_TIMEOUT_SECONDS=$delay',
    'fi',
    `sh -c 'printf "%s\\n" "$$" > "$1/command-pid"; shift; exec "$@"' start-command "$state" "$@"`,
    'code=$?',
    ': > "$state/finished"; mkdir "$state/settled" 2>/dev/null',
    'if [ -n "$delay" ]; then',
    'kill "$timer" 2>/dev/null',
    'wait "$timer" 2>/dev/null',
    'fi',
    'timed_out=false',
    'if [ -f "$state/expired" ]; then timed_out=true; fi',
    cleanup,
    finish,
    ...(options.detached && options.keepAlive
      ? ['if [ "$timed_out" = false ]; then exec "$1"; fi']
      : []),
    'exit "$code"',
  ].join('\n');
  const scriptPath = path.join(state, 'run');
  fs.writeFileSync(scriptPath, script, { mode: 0o600 });
  return ['sh', scriptPath, state].map(shellQuote).join(' ');
}

async function runTerminalSupervisor(backend, command, options, run) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'start-deadline-'));
  let detached = false;
  try {
    const result = await run(terminalCommand(backend, command, options, state));
    detached = options.detached && result.success;
    if (detached) {
      return result;
    }
    const resultPath = path.join(state, 'result');
    if (backend === 'tmux' && result.success && result.sessionName) {
      // Detaching the client can leave the session and its supervisor alive.
      while (
        !fs.existsSync(resultPath) &&
        spawnSync('tmux', ['has-session', '-t', `=${result.sessionName}`], {
          stdio: 'ignore',
        }).status === 0
      ) {
        await delay(100);
      }
    }
    if (!fs.existsSync(resultPath)) {
      return result.success
        ? {
            ...result,
            success: false,
            exitCode: 1,
            message: 'Session ended without a deadline result',
          }
        : result;
    }
    const [exit, expired] = fs
      .readFileSync(resultPath, 'utf8')
      .trim()
      .split(' ');
    const exitCode = Number(exit);
    return {
      ...result,
      success: exitCode === 0,
      exitCode,
      timedOut: expired === 'true',
      message: `${backend} session "${result.sessionName}" exited with code ${exitCode}`,
    };
  } finally {
    if (!detached) {
      fs.rmSync(state, { recursive: true, force: true });
    }
  }
}

// SSH normally has no remote PTY. Send TERM to the command group and have
// its shell reap the child, so timeout variants preserve a normal wait status.
// Keep diagnostics separate from command stderr to identify genuine expiry.
const findRemoteTimeout = [
  'deadline_tool=; for utility in timeout gtimeout; do',
  '  if "$utility" --preserve-status 1 true >/dev/null 2>&1; then',
  '    deadline_tool=$utility; break',
  '  fi',
  'done',
  'if [ -z "$deadline_tool" ]; then echo "SSH --timeout requires a timeout utility with --preserve-status on the remote host" >&2; exit 125; fi',
].join('\n');

function remoteDeadlineScript(command, config, remoteState) {
  const { delay, shell, interactive } = config;
  const argv = [shell, ...(interactive ? ['-i'] : []), '-c', command];
  const commandScript = [
    'if [ "$1" = x ]; then export LC_ALL="$2"; else unset LC_ALL; fi; shift 2',
    "trap 'interrupted=true' TERM",
    '"$@" <&4 2>&3 3>&- 4<&- & child=$!',
    'while :; do interrupted=false; wait "$child"; code=$?; [ "$interrupted" = true ] || break; done',
    'exit "$code"',
  ].join('\n');
  const run = ['sh', '-c', commandScript, 'start-ssh-command']
    .map(shellQuote)
    .join(' ');
  const commandArgs = argv.map(shellQuote).join(' ');
  const script = [
    findRemoteTimeout,
    'state=$1; delay=$2; locale_set=${LC_ALL+x}; locale=${LC_ALL-}',
    '(umask 077; mkdir "$state") || exit 125',
    `START_TIMEOUT_SECONDS=$delay LC_ALL=C "$deadline_tool" --preserve-status --verbose -s TERM -k 10s "$delay" ${run} "$locale_set" "$locale" ${commandArgs} 3>&2 4<&0 2>"$state/diagnostics"`,
    'code=$?',
    'timed_out=false',
    'if grep -q "sending signal TERM" "$state/diagnostics"; then timed_out=true; fi',
    'printf "%s %s\\n" "$code" "$timed_out" > "$state/result"',
    'exit "$code"',
  ].join('\n');
  return ['sh', '-c', script, 'start-ssh-deadline', remoteState, delay]
    .map(shellQuote)
    .join(' ');
}

function runTimedSsh(command, options, config) {
  const { sessionName, sshTarget, sendEnv } = config;
  const state = `/tmp/start-ssh-deadline-${randomUUID()}`;
  const sessionMessage = `SSH session "${sessionName}" on ${sshTarget}`;
  const args = [...sendEnv, '--', sshTarget];
  const env = options.nestedDockerEnv || process.env;
  if (options.detached) {
    const checked = spawnSync('ssh', [...args, findRemoteTimeout], {
      env,
      stdio: 'inherit',
    });
    if (checked.status !== 0) {
      return Promise.resolve({
        success: false,
        sessionName,
        message: `Could not prepare deadline for ${sessionMessage}`,
      });
    }
  }
  const prefix = ['ssh', ...args].map(shellQuote).join(' ');
  const remote = remoteDeadlineScript(
    command,
    { ...config, delay: options.timeoutMs / 1000 },
    state
  );
  const readResult = `state=${shellQuote(state)}; if test -f "$state/result"; then cat "$state/result"; rm -f "$state/result" "$state/diagnostics"; rmdir "$state"; fi`;
  const localState = options.detached
    ? null
    : fs.mkdtempSync(path.join(os.tmpdir(), 'start-ssh-'));
  const script = [
    `${prefix} ${shellQuote(remote)}`,
    'code=$?; timed_out=false',
    `result=$(${prefix} ${shellQuote(readResult)})`,
    'case "$result" in *" true") timed_out=true;; esac',
    options.detached
      ? `__start_command_exit=$code; ${createShellLogFooterSnippet()}; ${completionCommand(options)}`
      : `printf "%s" "$timed_out" > ${shellQuote(path.join(localState, 'result'))}`,
    'exit "$code"',
  ].join('\n');
  if (options.detached) {
    const log = options.logPath ? fs.openSync(options.logPath, 'a') : 'ignore';
    let child;
    try {
      child = spawn('sh', ['-c', script], {
        env,
        detached: true,
        stdio: ['ignore', log, log],
      });
    } finally {
      if (typeof log === 'number') {
        fs.closeSync(log);
      }
    }
    return new Promise((resolve) => {
      child.once('error', (err) =>
        resolve({ success: false, sessionName, message: err.message })
      );
      child.once('spawn', () => {
        child.unref();
        resolve({
          success: true,
          sessionName,
          message: `Command started in detached ${sessionMessage}`,
        });
      });
    });
  }
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', script], { env, stdio: 'inherit' });
    child.once('error', (err) => resolve({ code: 1, message: err.message }));
    child.once('exit', (code) =>
      resolve({
        code: code ?? 1,
        message: `${sessionMessage} exited with code ${code ?? 1}`,
      })
    );
  })
    .then(({ code, message }) => {
      const file = path.join(localState, 'result');
      return {
        success: code === 0,
        sessionName,
        exitCode: code,
        timedOut:
          fs.existsSync(file) && fs.readFileSync(file, 'utf8') === 'true',
        message,
      };
    })
    .finally(() => fs.rmSync(localState, { recursive: true, force: true }));
}

function finalizeTimedSession(executionId, attemptNumber, code, timedOut) {
  if (['1', 'true'].includes(process.env.START_DISABLE_TRACKING)) {
    return;
  }
  const exitCode = Number(code);
  if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) {
    return;
  }

  const store = new ExecutionStore({ appFolder: process.env.START_APP_FOLDER });
  const record = store.get(executionId);
  if (
    !record ||
    (record.attempt && record.attempt.number !== Number(attemptNumber))
  ) {
    return;
  }
  record.complete(exitCode, timedOut === 'true');
  store.save(record);
}

if (import.meta.main) {
  finalizeTimedSession(...process.argv.slice(2));
}

export {
  parseDeadline,
  deadlineScript,
  startAttachedDeadline,
  runTerminalSupervisor,
  runTimedSsh,
};
