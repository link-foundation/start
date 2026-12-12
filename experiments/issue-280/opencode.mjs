/** Record a bounded OpenCode session in an emulated 116x34 caller terminal. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const require = createRequire(
  new URL('../../js/package.json', import.meta.url)
);
const { openTerminal } = require('command-stream');
const { writeTerminalArtifacts } = await import(
  join(dirname(require.resolve('command-stream')), 'terminal-artifacts.mjs')
);

const [runtime, binary, backend, output] = process.argv.slice(2);
assert.ok(
  runtime && binary && output,
  'provide runtime, OpenCode binary, backend and artifact directory'
);
const nativeScreen = backend === 'native-screen';
assert.ok(['direct', 'screen', 'tmux', 'docker', 'native-screen'].includes(backend));
const root = await mkdtemp(join(tmpdir(), 'start-opencode-'));
const environment = {
  HOME: root,
  PATH: process.env.PATH,
  TERM: 'xterm-256color',
  START_APP_FOLDER: join(root, 'start'),
  START_LOG_DIR: join(root, 'logs'),
  START_DISABLE_AUTO_ISSUE: '1',
  START_DISABLE_LOG_UPLOAD: '1',
  START_DEBUG: process.env.START_DEBUG ?? '0',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
  OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  SCREENDIR: join(root, 'screen'),
  TMUX_TMPDIR: root,
};
await mkdir(environment.SCREENDIR, { mode: 0o700 });
const prefix = /(?:^|\/)(?:bun|node)$/.test(runtime)
  ? [resolve('js/src/bin/cli.js')]
  : [];
const isolation = backend === 'direct' ? [] : ['-i', backend];
let app = [resolve(binary), '--pure'];
if (backend === 'docker') {
  isolation.push(
    '--image',
    'debian:bookworm-slim',
    '--always-cleanup-container',
    '--volume',
    `${resolve(binary)}:/usr/local/bin/opencode:ro`,
    ...Object.keys(environment)
      .filter((key) => key.startsWith('OPENCODE_'))
      .flatMap((key) => ['--env', key])
  );
  app = ['/usr/local/bin/opencode', '--pure', '/tmp'];
}
let terminal;
try {
  const screenrc = join(root, 'screenrc');
  if (nativeScreen) {
    await writeFile(screenrc, 'altscreen on\n');
  }
  terminal = await openTerminal({
    file: runtime,
    args: nativeScreen
      ? ['-U', '-c', screenrc, ...app]
      : [...prefix, ...isolation, '--', ...app],
    cwd: root,
    env: environment,
    cols: 116,
    rows: 34,
    timeoutMilliseconds: 30000,
    artifactDirectory: output,
    artifacts: ['transcript', 'snapshot', 'cast'],
    frameMode: 'settled',
  });
  const welcome = /Ask anything|How can I help|Build.*Tab/i;
  await terminal.waitFor(welcome, { timeoutMilliseconds: 15000 });
  await terminal.send({ resize: { cols: 137, rows: 42 } });
  await terminal.waitFor(undefined, {
    idleMilliseconds: 500,
    timeoutMilliseconds: 5000,
  });
  const live = terminal.snapshot();
  assert.equal(live.cols, 137);
  assert.equal(live.rows, 42);
  await terminal.send({ text: '/exit' });
  await terminal.waitFor(undefined, {
    idleMilliseconds: 300,
    timeoutMilliseconds: 3000,
  });
  await terminal.send({ key: 'ENTER' });
  const result = await terminal.finished();
  await writeFile(join(output, 'raw.log'), result.output);
  const reset = Math.max(
    result.output.lastIndexOf('\x1b[?1049l'),
    result.output.lastIndexOf('\x1b[?47;1047;1049l')
  );
  assert.ok(reset >= 0, 'terminal did not leave the alternate screen');
  if (!nativeScreen) {
    const postExit = result.output.slice(reset).replace(/\x1b\[[0-9;]*m/g, '');
    assert.match(
      postExit,
      /Big Pickle OpenCode|tab agents|ctrl\+p commands/i,
      'OpenCode frame missing from scrollback'
    );
    assert.match(postExit, /finish\s/i);
  }
  assert.equal(result.exitCode, 0);
  await writeTerminalArtifacts({
    directory: join(output, 'live'),
    frames: [live],
    transcript: result.transcript,
    asciicast: result.asciicast,
    artifacts: ['snapshot'],
  });
} finally {
  if (terminal?.running) {
    await terminal.close();
  }
  await rm(root, { recursive: true, force: true });
}
