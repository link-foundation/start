/** Library entry point. Keep the CLI, its signal handlers and store out of this graph. */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import {
  canUseCommandStream,
  getCommandStream,
} from './command-stream-core.js';
import { createStartBlock, createFinishBlock } from './output-blocks.js';
import { quoteShellArg } from './shell-utils.js';

export { createStartBlock, createFinishBlock };

async function write(sink, chunk) {
  if (typeof sink === 'function') {
    await sink(chunk);
  } else if (sink?.write(chunk) === false) {
    await once(sink, 'drain');
  }
}

// Keep argument boundaries visible without printing terminal control codes.
function displayArgument(arg) {
  return quoteShellArg(
    arg.replace(
      /\p{Cc}/gu,
      (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`
    )
  );
}

function timestamp() {
  return new Date().toISOString().replace('T', ' ').replace('Z', '');
}

/**
 * Stream an executable and its literal argv without taking over the host CLI.
 * @param {object} options
 * @param {string} options.file
 * @param {string[]} [options.argv]
 * @param {Record<string,string>} [options.env] Overrides for this child only
 * @param {string} [options.cwd]
 * @param {AbortSignal} [options.signal]
 * @param {Function|import('node:stream').Writable|null} [options.stdout] Child bytes
 * @param {Function|import('node:stream').Writable|null} [options.stderr] Child bytes
 * @param {Function|import('node:stream').Writable|null} [options.logger] Timeline text, defaults to stderr
 * @returns {Promise<{status: number, signal: string|null}>}
 */
export async function runCommand({
  file,
  argv = [],
  env,
  cwd,
  signal,
  stdout = process.stdout,
  stderr = process.stderr,
  logger = stderr,
}) {
  // Global command-stream tracing dumps constructor options (including env)
  // before it checks trace:false.
  if (!canUseCommandStream(true)) {
    throw new Error(
      'Set COMMAND_STREAM_TRACE=false before running embedded commands'
    );
  }
  if (
    typeof file !== 'string' ||
    !file ||
    !Array.isArray(argv) ||
    ![file, ...argv].every(
      (arg) => typeof arg === 'string' && !arg.includes('\0')
    )
  ) {
    throw new TypeError(
      'Expected an executable file and an array of literal string arguments'
    );
  }
  // command-stream otherwise silently falls back to another directory.
  const directory = cwd === undefined ? undefined : realpathSync(cwd);
  const args = [...argv];
  const childEnv = { ...process.env, ...env };
  const sessionId = randomUUID();
  const started = Date.now();
  if (logger) {
    // This string is only for display. Never feed it back into execution.
    const command = [file, ...args].map(displayArgument).join(' ');
    const header = createStartBlock({
      sessionId,
      timestamp: timestamp(),
      command,
    });
    await write(logger, `${header}\n\n`);
  }

  const { ProcessRunner } = await getCommandStream();
  const runner = new ProcessRunner(
    { mode: 'exec', file, args },
    {
      cwd: directory,
      env: childEnv,
      signal,
      interruption: 'caller',
      stdin: 'ignore',
      mirror: false,
      capture: false,
      trace: false,
      ansi: { preserveAnsi: true, preserveControlChars: true },
    }
  );
  const result = await relay(runner, stdout, stderr);
  if (logger) {
    const footer = createFinishBlock({
      sessionId,
      timestamp: timestamp(),
      durationMs: Date.now() - started,
      exitCode: result.status,
      signal: result.signal,
    });
    await write(logger, `\n${footer}\n`);
  }
  return result;
}

async function relay(runner, stdout, stderr) {
  try {
    for await (const event of runner) {
      if (event.type === 'exit') {
        return { status: event.code, signal: event.signal };
      }
      await write(event.type === 'stdout' ? stdout : stderr, event.data);
    }
    throw new Error('command-stream ended without an exit status');
  } catch (error) {
    // Leaving the iterator stops the child. Wait for it to release resources
    // before propagating a rejected output callback to the caller.
    await runner.waitForExit();
    throw error;
  }
}
