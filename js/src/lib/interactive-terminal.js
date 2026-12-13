/** A foreground PTY with the caller's dimensions and a shadow screen for scrollback. */
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// This path synchronously returns a PTY to callers that need its PID.
const loadTerminalModule = createRequire(import.meta.url);

const ALTERNATE_MODES = [47, 1047, 1049];
const LEAVE_ALTERNATE_SCREEN = '\x1b[?47;1047;1049l';
const TERMINAL_RESET =
  '\x1b[?1;9;1000;1002;1003;1004;1005;1006;1015;1016;2004;2026l' +
  '\x1b[?25h\x1b>\x1b[0m\x1b[>4;0m\x1b[=0u';

function hasInteractiveTerminal() {
  return Boolean(
    process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== 'dumb'
  );
}

function saveTerminalSettings() {
  // POSIX stty -g encodes the caller's exact settings for later restoration.
  const options = { encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'] };
  const saved = spawnSync('stty', ['-g'], options);
  const settings = saved.stdout?.trim();
  if (saved.status !== 0 || !settings) {
    traceTerminalSettingsFailure(saved);
    return () => {};
  }
  return () => {
    const restored = spawnSync('stty', [settings], options);
    if (restored.status !== 0) {
      traceTerminalSettingsFailure(restored);
    }
  };
}

function traceTerminalSettingsFailure(result) {
  if (['1', 'true'].includes(process.env.START_DEBUG)) {
    console.error(
      `[terminal] stty: ${result.error?.message || result.stderr?.trim() || result.status}`
    );
  }
}

function spawnPty(file, args, options, onData, onExit) {
  if (
    typeof Bun !== 'undefined' &&
    Bun.Terminal &&
    process.platform !== 'win32'
  ) {
    let finish;
    const streamClosed = new Promise((resolve) => {
      finish = resolve;
    });
    const proc = Bun.spawn([file, ...args], {
      env: options.env,
      terminal: {
        cols: options.cols,
        rows: options.rows,
        name: options.name,
        data: (_, data) => onData(data),
        exit: finish,
      },
    });
    Promise.all([proc.exited, streamClosed]).then(([code]) => {
      onExit(code, proc.signalCode);
    });
    return {
      pid: proc.pid,
      write: (data) => proc.terminal.write(data),
      resize: (cols, rows) => proc.terminal.resize(cols, rows),
      kill: () => proc.kill('SIGHUP'),
      close: () => proc.terminal.close(),
    };
  }
  const proc = loadTerminalModule('node-pty').spawn(file, args, options);
  proc.onData(onData);
  proc.onExit(({ exitCode, signal }) =>
    onExit(signal ? 128 + signal : exitCode)
  );
  return proc;
}

function captureScreen(cols, rows) {
  // Resolve the ESM entry while keeping renderer loading on the PTY path.
  const { TerminalBuffer } = loadTerminalModule(
    fileURLToPath(import.meta.resolve('command-stream'))
  );

  // The actual terminal answers application queries. The shadow screen only
  // interprets output for the final frame and never writes replies to the PTY.
  const screen = new TerminalBuffer({ cols, rows, scrollback: 0 });
  let lastFrame = '';
  screen.terminal.parser.registerCsiHandler(
    { prefix: '?', final: 'l' },
    (params) => {
      if (
        screen.terminal.buffer.active.type === 'alternate' &&
        params.some((param) => ALTERNATE_MODES.includes(param))
      ) {
        lastFrame = screen.text({ color: true }).trimEnd() || lastFrame;
      }
      // Continue with the emulator's normal handling of the reset sequence.
      return false;
    }
  );
  return {
    resize: (width, height) => screen.terminal.resize(width, height),
    write: (data) => screen.terminal.write(data),
    flush: (callback) => screen.terminal.write('', callback),
    finish: () =>
      new Promise((resolve) => {
        screen.terminal.write('', () => {
          const alternate = screen.terminal.buffer.active.type === 'alternate';
          const frame = alternate
            ? screen.text({ color: true }).trimEnd() || lastFrame
            : lastFrame;
          screen.dispose();
          resolve({ alternate, frame });
        });
      }),
    dispose: () => screen.dispose(),
  };
}

async function readFrame({ path, start = 0, pipeCompletion }, cols, rows) {
  if (pipeCompletion && fs.existsSync(pipeCompletion.exitFile)) {
    // tmux can exit after submitting its final bytes to the pipe while the
    // logger still has bytes to write. A detached client skips this wait.
    const deadline = performance.now() + 1000;
    while (
      !fs.existsSync(pipeCompletion.drainedFile) &&
      performance.now() < deadline
    ) {
      await delay(10);
    }
  }
  const screen = captureScreen(cols, rows);
  try {
    for await (const chunk of fs.createReadStream(path, { start })) {
      await new Promise((resolve) => {
        screen.write(chunk);
        screen.flush(resolve);
      });
    }
    return (await screen.finish()).frame;
  } catch {
    screen.dispose();
    return '';
  }
}

function printFrame(frame) {
  if (frame) {
    process.stdout.write(`\r\n${frame.replace(/\n/g, '\r\n')}\r\n`);
  }
}

async function restoreTerminalFrame(frameLog) {
  const frame = await readFrame(
    frameLog,
    process.stdout.columns || 80,
    process.stdout.rows || 24
  );
  process.stdout.write(TERMINAL_RESET);
  printFrame(frame);
}

/** Exposes the pid and exit/close events used by the normal launch path. */
function spawnInteractiveTerminal(
  file,
  args,
  { env, logPath, frameLog, retryResize = false } = {}
) {
  const { stdin, stdout } = process;
  const cols = stdout.columns || 80;
  const rows = stdout.rows || 24;
  const screen = captureScreen(cols, rows);
  let exited = false;
  let logError;
  let resizeRetries = [];
  const child = new EventEmitter();
  const raw = Boolean(stdin.isRaw);

  const resize = () => {
    const width = stdout.columns || cols;
    const height = stdout.rows || rows;
    screen.resize(width, height);
    pty.resize(width, height);
    trace(`resize ${width}x${height}`);
    if (retryResize && process.platform !== 'win32') {
      // Docker subscribes to SIGWINCH after its initial resize API request.
      // Resend during that startup window without changing the new size.
      resizeRetries.forEach(clearTimeout);
      resizeRetries = [250, 1000].map((delay) =>
        setTimeout(() => {
          if (!exited) {
            try {
              process.kill(pty.pid, 'SIGWINCH');
              trace(`retry resize ${width}x${height}`);
            } catch (error) {
              trace(`resize retry failed: ${error.message}`);
            }
          }
        }, delay).unref()
      );
    }
  };
  const input = (data) => {
    if (!exited) {
      pty.write(data);
    }
  };
  const append = (data) => {
    if (logPath && !logError) {
      try {
        fs.appendFileSync(logPath, data);
      } catch (error) {
        logError = error;
      }
    }
  };
  const trace = (message) => {
    if (['1', 'true'].includes(process.env.START_DEBUG)) {
      append(`\n[terminal] ${message}\n`);
    }
  };
  const restoreInput = () => {
    resizeRetries.forEach(clearTimeout);
    stdout.off('resize', resize);
    stdin.off('data', input);
    stdin.pause();
    stdin.setRawMode(raw);
  };
  const emergencyRestore = () => {
    if (!exited) {
      pty.kill();
    }
    restoreInput();
    fs.writeSync(1, `${LEAVE_ALTERNATE_SCREEN}${TERMINAL_RESET}`);
  };

  let pty;
  try {
    pty = spawnPty(
      file,
      args,
      {
        cols,
        rows,
        env: env || process.env,
        name: env?.TERM || process.env.TERM || 'xterm-256color',
      },
      (data) => {
        stdout.write(data);
        screen.write(data);
        append(data);
      },
      async (code, signal) => {
        exited = true;
        pty.close?.();
        const { alternate, frame } = await screen.finish();
        // A multiplexer can erase its viewport before restoring the outer
        // terminal. Recover the application frame from its own stream.
        const lastFrame =
          (frameLog &&
            (await readFrame(
              frameLog,
              stdout.columns || cols,
              stdout.rows || rows
            ))) ||
          frame;
        stdout.write(
          `${alternate ? LEAVE_ALTERNATE_SCREEN : ''}${TERMINAL_RESET}`,
          () => {
            restoreInput();
            process.off('exit', emergencyRestore);
            printFrame(lastFrame);
            trace(`exit ${code}${signal ? ` (${signal})` : ''}`);
            if (logError) {
              console.error(
                `Warning: Could not write terminal log: ${logError.message}`
              );
            }
            child.emit('exit', code, signal);
            child.emit('close', code, signal);
          }
        );
      }
    );
  } catch (error) {
    screen.dispose();
    throw error;
  }

  child.pid = pty.pid;
  process.once('exit', emergencyRestore);
  stdin.setRawMode(true);
  stdin.on('data', input);
  stdout.on('resize', resize);
  trace(`start ${file} ${cols}x${rows}`);
  return child;
}

export {
  hasInteractiveTerminal,
  restoreTerminalFrame,
  saveTerminalSettings,
  spawnInteractiveTerminal,
};
