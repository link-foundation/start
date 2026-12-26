#!/usr/bin/env bun
import { fakeCheckout } from '../../js/test/fixtures/formal-ai/helpers.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../js/src/bin/cli.js', import.meta.url));

async function loadCommandStream() {
  return import(
    Bun.resolveSync(
      'command-stream',
      fileURLToPath(new URL('../../js', import.meta.url))
    )
  );
}

async function reproducePipedProcessGroup() {
  assert.equal(process.platform, 'linux');
  const { exec, command } = await loadCommandStream();
  const file = 'ps';
  const args = ['-o', 'pgid=', '-p'];
  const groupOf = (pid) =>
    Number(execFileSync(file, [...args, String(pid)], { encoding: 'utf8' }));
  const parentGroup = groupOf(process.pid);
  const code = 'ps -o pgid= -p "$$"';
  const nativeGroup = Number(execFileSync('/bin/sh', ['-c', code]));
  const syncGroup = Number(
    String(command('/bin/sh', '-c', code).sync({ mirror: false }).stdout)
  );
  const result = await exec('/bin/sh', ['-c', code], {
    stdin: 'inherit',
    interactive: true,
    detached: false,
    capture: true,
    mirror: false,
    timeout: 2000,
  });
  const asyncGroup = Number(String(result.stdout));
  assert.equal(result.code, 0);
  assert.equal(nativeGroup, parentGroup);
  assert.equal(syncGroup, parentGroup);
  assert.ok(asyncGroup > 0);
  assert.notEqual(asyncGroup, parentGroup);
  console.log(
    JSON.stringify({ parentGroup, nativeGroup, syncGroup, asyncGroup })
  );
}

async function reproducePtyByteLoss() {
  const { openTerminal } = await loadCommandStream();
  const child = ['python3', '-c', 'import os; os.write(1, b"BEGIN\\xffEND")'];
  const expected = '424547494eff454e44';
  const session = await openTerminal({
    file: child[0],
    args: child.slice(1),
    cols: 80,
    rows: 24,
    recording: false,
    autoReply: false,
    timeoutMilliseconds: 2000,
  });
  let commandStream;
  try {
    const result = await session.exited;
    assert.equal(result.exitCode, 0);
    commandStream = {
      hex: Buffer.from(session.output).toString('hex'),
      pid: session.process.pid ?? null,
    };
  } finally {
    await session.dispose();
  }

  const chunks = [];
  const direct = Bun.spawn(child, {
    terminal: {
      cols: 80,
      rows: 24,
      data(_, bytes) {
        chunks.push(Buffer.from(bytes));
      },
    },
  });
  try {
    assert.equal(await direct.exited, 0);
    const native = {
      hex: Buffer.concat(chunks).toString('hex'),
      pid: direct.pid,
    };
    console.log(JSON.stringify({ expected, commandStream, native }));
    assert.equal(native.hex, expected);
    assert.notEqual(commandStream.hex, expected);
    assert.equal(commandStream.pid, null);
  } finally {
    direct.terminal.close();
  }
}

async function verifyPtyBytesAndPid() {
  const { openTerminal } = await loadCommandStream();
  const child = [
    'python3',
    '-c',
    [
      'import os, tty',
      'tty.setraw(0)',
      'os.write(1, str(os.getpid()).encode() + b"\\n")',
      'os.write(1, os.read(0, 1))',
    ].join('\n'),
  ];
  const chunks = [];
  const { promise: ready, resolve: onReady } = Promise.withResolvers();
  const settings = { cols: 80, rows: 24 };
  const session = await openTerminal({
    file: child[0],
    args: child.slice(1),
    ...settings,
    recording: false,
    autoReply: false,
    timeoutMilliseconds: 2000,
    onOutputBytes(bytes) {
      chunks.push(Buffer.from(bytes));
      if (bytes.includes(10)) {
        onReady(true);
      }
    },
  });
  try {
    assert.ok(await Promise.race([ready, session.exited.then(() => false)]));
    session.process.writeBytes(Uint8Array.of(255));
    const result = await session.exited;
    assert.equal(result.exitCode, 0);
    const bytes = Buffer.concat(chunks);
    assert.equal(bytes.subarray(0, -2).toString(), String(session.process.pid));
    assert.equal(bytes.subarray(-2).toString('hex'), '0aff');
    console.log(
      JSON.stringify({ pid: session.process.pid, byte: bytes.at(-1) })
    );
  } finally {
    await session.dispose();
  }
}

async function reproduceDockerDetachStatus() {
  const name = `start-detach-escape-${process.pid}`;
  const docker = (...args) =>
    execFileSync('docker', args, { encoding: 'utf8' });
  const childScript =
    'for i in 1 2 3 4 5 6 7 8 9 10; do echo ready; sleep 1; done';
  docker(
    'run',
    '--rm',
    '-dit',
    '--name',
    name,
    'alpine:3.23',
    'sh',
    '-c',
    childScript
  );

  let output = '';
  let child;
  try {
    child = Bun.spawn(['docker', 'attach', name], {
      terminal: {
        cols: 80,
        rows: 24,
        data(_, bytes) {
          output += Buffer.from(bytes).toString();
        },
      },
    });
    for (let poll = 0; poll < 20 && !output.includes('ready'); poll++) {
      await Bun.sleep(100);
    }
    assert.match(output, /ready/);
    child.terminal.write('\x10\x11');
    const exitCode = await child.exited;
    const running = docker(
      'inspect',
      '--format',
      '{{.State.Running}}',
      name
    ).trim();
    console.log(JSON.stringify({ exitCode, running, output }));
    assert.equal(running, 'true');
    assert.equal(exitCode, 1);
    assert.match(output, /read escape sequence/);
  } finally {
    if (child) {
      if (child.exitCode === null) {
        child.kill();
        await child.exited;
      }
      child.terminal.close();
    }
    Bun.spawnSync({ cmd: ['docker', 'rm', '-f', name], stderr: 'ignore' });
  }
}

async function reproduceCodecComments() {
  const { stripComments } =
    await import('../../js/node_modules/links-notation/dist/index.js');
  const { decode } =
    await import('../../js/node_modules/lino-objects-codec/src/index.js');
  const notation =
    '(\n  # only mirror to Qwen\n  enabled true\n  label "# kept"\n)';
  const options = {
    readableOnly: true,
    rejectDuplicateKeys: true,
    maxDepth: 8,
  };
  const expected = { enabled: true, label: '# kept' };
  const result = decode({ notation, ...options });
  console.log('raw:', JSON.stringify(result));
  const filtered = decode({ notation: stripComments(notation), ...options });
  console.log('filtered:', JSON.stringify(filtered));
  assert.deepEqual(filtered, expected);
  assert.notDeepEqual(result, expected);
}

function reproduceBunNodeVersion() {
  const cwd = mkdtempSync(join(tmpdir(), 'start-bun-node-version-'));
  try {
    writeFileSync(
      join(cwd, 'package.json'),
      JSON.stringify({ scripts: { probe: 'sh -c "node --version"' } })
    );
    for (const flags of [[], ['--bun']]) {
      const result = Bun.spawnSync({
        cmd: [process.execPath, 'run', ...flags, 'probe'],
        cwd,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      console.log(
        JSON.stringify({
          flags,
          exitCode: result.exitCode,
          stdout: result.stdout.toString(),
          stderr: result.stderr.toString(),
        })
      );
    }
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

function compareCommandStream(binary) {
  assert.ok(binary, 'Pass the path to the compiled Rust start executable');
  const appFolder = mkdtempSync(join(tmpdir(), 'start-289-stream-audit-'));
  const env = {
    ...process.env,
    START_APP_FOLDER: appFolder,
    START_LOG_DIR: appFolder,
    START_DISABLE_TRACKING: '1',
    START_DISABLE_LOG_UPLOAD: '1',
    START_DISABLE_AUTO_ISSUE: '1',
    START_USE_COMMAND_STREAM: '0',
  };

  try {
    for (const [edition, entry] of [
      ['JavaScript', [process.execPath, cli]],
      ['Rust', [resolve(binary)]],
    ]) {
      for (const optIn of [false, true]) {
        const options = optIn ? ['--use-command-stream'] : [];
        const result = Bun.spawnSync({
          cmd: [...entry, ...options, '--', 'echo', 'stream-audit-child'],
          cwd: appFolder,
          env,
        });
        const output = result.stdout.toString();
        assert.equal(result.exitCode, 0, result.stderr.toString());
        console.log(edition, {
          optIn,
          childOutput: output.split(/\r?\n/).includes('stream-audit-child'),
          commandStreamMarker: output.includes('Using command-stream library'),
        });
      }
    }
  } finally {
    rmSync(appFolder, { recursive: true, force: true });
  }
}

function verifyStackedScreen(binary, backends, endpoints = null) {
  const cwd = mkdtempSync(join(tmpdir(), 'start-289-stacked-screen-'));
  const command = binary ? [resolve(binary)] : [process.execPath, cli];
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('START_'))
    ),
    PATH: `${cwd}:${process.env.PATH}`,
    START_APP_FOLDER: join(cwd, 'app'),
    START_LOG_DIR: join(cwd, 'logs'),
    START_TEMP_ROOT: join(cwd, 'temp'),
    START_DISABLE_SUBSTITUTIONS: '1',
    START_DISABLE_LOG_UPLOAD: '1',
    START_DISABLE_AUTO_ISSUE: '1',
    START_NL_MODE: '0',
  };
  const quote = (arg) => `'${arg.replaceAll("'", "'\\''")}'`;
  const docker = backends.at(-1) === 'docker';
  const sessions = backends.map((_, index) =>
    index === 0 ? '_' : `s289-${process.pid}-${index}`
  );
  const inner = sessions.at(-1);
  const marker = new RegExp(`stack-child=${inner}\\r*\\n`);
  const uuid = '81c1600d-e8ea-4f73-b4e2-d46d75780fc3';
  const secret = "stack test $value `'\nsecond line";
  const digest = createHash('sha256').update(secret).digest('hex');
  const run = (argv) => Bun.spawnSync({ cmd: [...command, ...argv], cwd, env });
  try {
    writeFileSync(
      join(cwd, '$'),
      `#!/bin/sh\nexec ${command.map(quote).join(' ')} "$@"\n`,
      { mode: 0o700 }
    );
    const result = run([
      '--isolated',
      `(${backends.join(' ')})`,
      '--session',
      `(${sessions.join(' ')})`,
      ...(endpoints ? ['--endpoint', `(${endpoints.join(' ')})`] : []),
      ...(docker
        ? ['--image', 'alpine:latest', '--env', `STACK_VALUE=${secret}`]
        : []),
      '--session-id',
      uuid,
      '--timeout',
      '30s',
      '--',
      docker
        ? `test "$(printf %s "$STACK_VALUE" | sha256sum | cut -d ' ' -f1)" = ${digest} || exit 13; printf 'stack-child=%s\\n' "$START_SESSION_NAME"; exit 7`
        : 'printf "stack-child=%s\\n" "$START_SESSION_NAME"; exit 7',
    ]);
    const stdout = result.stdout.toString();
    console.log(stdout);
    console.error(result.stderr.toString());
    const listing = run(['--list', '--output-format', 'json']);
    assert.equal(listing.exitCode, 0, listing.stderr.toString());
    const { executions } = JSON.parse(listing.stdout.toString());
    const record = executions.find((candidate) => candidate.uuid === uuid);
    console.log(
      JSON.stringify({ records: executions.length, record }, null, 2)
    );
    assert.equal(result.exitCode, 7);
    assert.match(stdout, marker);
    assert.equal(stdout.match(/^│ start +/gm)?.length, backends.length);
    if (endpoints) {
      const entered = Array.from(
        stdout.matchAll(
          /^│ start +[^\r\n]+\r*\n│\r*\n│ isolation ([^\r\n]+)/gm
        ),
        ([, backend]) => backend
      );
      assert.deepEqual(entered, backends);
    }
    // A nested terminal can redraw earlier exit lines. Match the complete
    // footer and its own log path so each layer is counted once.
    const logs = Array.from(
      stdout.matchAll(
        /^│ exit +7\r*\n(?:^│(?! exit| log)[^\r\n]*\r*\n)*^│ log +([^\r\n]+\.log)\r*$/gm
      ),
      ([, path]) => path
    );
    assert.equal(logs.length, backends.length);
    assert.equal(new Set(logs).size, logs.length);
    const childLogPath = logs[0];
    const outerLogPath = logs.at(-1);
    assert.equal(executions.length, 1);
    assert.equal(record.options.isolated, 'screen');
    assert.equal(record.exitCode, 7);
    assert.match(record.options.sessionName, /^screen-/);
    assert.equal(record.logPath, outerLogPath);
    const childLog = readFileSync(childLogPath, 'utf8');
    assert.match(childLog, marker);
    const log = readFileSync(record.logPath, 'utf8');
    assert.match(log, /^Session: screen-/m);
    assert.match(log, marker);
    assert.equal(log.match(/=== Start Command Log ===/g)?.length, 1);
    if (docker) {
      for (const output of [
        stdout,
        result.stderr.toString(),
        ...logs.map((path) => readFileSync(path, 'utf8')),
        JSON.stringify(record),
      ]) {
        assert.ok(!output.includes('stack test $value'));
      }
    }
  } finally {
    for (const [index, session] of sessions.entries()) {
      if (session === '_') {
        continue;
      }
      const cleanup = {
        docker: ['docker', 'rm', '-f', session],
        screen: ['screen', '-S', session, '-X', 'quit'],
        tmux: ['tmux', 'kill-session', '-t', session],
      }[backends[index]];
      if (cleanup) {
        Bun.spawnSync({ cmd: cleanup, cwd, env });
      }
    }
    rmSync(cwd, { recursive: true, force: true });
  }
}

function verifyDocumentedIsolationStack(binary) {
  const command = binary ? [resolve(binary)] : [process.execPath, cli];
  const args = [
    '--isolated',
    '(screen docker)',
    '--image',
    '(_ "alpine:latest")',
    '--session',
    '(build-screen build-docker)',
    '--',
    'echo',
    'hello from Docker',
  ];
  assert.ok(
    readFileSync(new URL('../../README.md', import.meta.url), 'utf8').includes(
      `$ ${args
        .slice(0, -1)
        .map((arg) => (arg.startsWith('(') ? `'${arg}'` : arg))
        .join(' ')} "${args.at(-1)}"\n`
    )
  );
  const cwd = mkdtempSync(join(tmpdir(), 'start-289-doc-stack-'));
  const screenDir = join(cwd, 'screen');
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('START_'))
    ),
    PATH: `${cwd}:${process.env.PATH}`,
    SCREENDIR: screenDir,
    START_APP_FOLDER: join(cwd, 'app'),
    START_LOG_DIR: join(cwd, 'logs'),
    START_DISABLE_SUBSTITUTIONS: '1',
    START_DISABLE_LOG_UPLOAD: '1',
    START_DISABLE_AUTO_ISSUE: '1',
    START_NL_MODE: '0',
  };
  const run = (cmd) => Bun.spawnSync({ cmd, cwd, env });
  const nameFilter = 'name=^/build-docker$';
  let uuid;
  try {
    const existing = run(['docker', 'ps', '-aq', '--filter', nameFilter]);
    assert.equal(existing.exitCode, 0, existing.stderr.toString());
    assert.equal(
      existing.stdout.toString().trim(),
      '',
      'The documented Docker name must be free'
    );
    mkdirSync(screenDir, { mode: 0o700 });
    const quote = (arg) => `'${arg.replaceAll("'", "'\\''")}'`;
    writeFileSync(
      join(cwd, '$'),
      `#!/bin/sh\nexec ${command.map(quote).join(' ')} "$@"\n`,
      { mode: 0o700 }
    );
    const result = run([...command, ...args]);
    const output = result.stdout.toString();
    console.log(output);
    console.error(result.stderr.toString());
    uuid = output.match(/^│ session +([0-9a-f-]{36})\r*$/m)?.[1];
    assert.equal(result.exitCode, 0);
    assert.ok(uuid);
    assert.match(output, /^hello from Docker\r*$/m);
    assert.match(output, /^│ screen +build-screen\r*$/m);
    assert.match(output, /^│ container +build-docker\r*$/m);
    const logs = [...output.matchAll(/^│ log +([^\r\n]+\.log)\r*$/gm)].map(
      ([, path]) => path
    );
    assert.equal(new Set(logs).size, 2);
    for (const log of logs) {
      assert.match(readFileSync(log, 'utf8'), /^hello from Docker\r*$/m);
    }
    const query = run([...command, '--list', '--output-format', 'json']);
    assert.equal(query.exitCode, 0, query.stderr.toString());
    const { executions } = JSON.parse(query.stdout.toString());
    assert.equal(executions.length, 1);
    assert.equal(executions[0].uuid, uuid);
    assert.equal(executions[0].exitCode, 0);
    assert.equal(executions[0].options.sessionName, 'build-screen');
    console.log(
      `The documented stack completed with one execution and ${new Set(logs).size} logs.`
    );
  } finally {
    if (uuid) {
      const owned = run([
        'docker',
        'ps',
        '-aq',
        '--filter',
        nameFilter,
        '--filter',
        `label=start-command.uuid=${uuid}`,
      ]);
      const ids = owned.stdout.toString().trim();
      if (owned.exitCode === 0 && ids) {
        run(['docker', 'rm', '-f', ...ids.split(/\s+/)]);
      }
    }
    run(['screen', '-S', 'build-screen', '-X', 'quit']);
    rmSync(cwd, { force: true, recursive: true });
  }
}

function reproduceFormalAiPreservation(command) {
  assert.ok(
    command.length,
    'Pass an absolute Start CLI path or a command from PATH'
  );
  const root = mkdtempSync(join(tmpdir(), 'start-289-formal-preservation-'));
  const cwd = join(root, 'fixture');
  const snippet = join(cwd, 'snippet.mjs');
  const other = join(cwd, 'other.txt');
  const line = 'const label = "before";';
  const replacement = 'const label = "after";';
  const before = `// keep this comment\n${line}\n\n\texport const shown = label;\n/* "before" stays here */\n`;
  const expected = before.replace(line, replacement);
  const request = `In snippet.mjs, replace «${line}» with «${replacement}».`;
  const preserved = ' Preserve all other content.';

  try {
    mkdirSync(cwd);
    const statuses = [];
    for (const suffix of [preserved, '']) {
      writeFileSync(snippet, before);
      writeFileSync(other, 'unrelated\n');
      const result = Bun.spawnSync({
        cmd: [...command, '--use-formal-ai', '--', request + suffix],
        cwd,
        env: {
          ...process.env,
          START_APP_FOLDER: join(root, 'app'),
          START_LOG_DIR: join(root, 'logs'),
          START_DISABLE_AUTO_ISSUE: '1',
          START_DISABLE_LOG_UPLOAD: '1',
          START_FORMAL_AI_EFFECTS: 'workspace-write',
        },
        stdout: 'inherit',
        stderr: 'inherit',
      });
      console.log(`CLI exit status: ${result.exitCode}`);
      statuses.push(result.exitCode);
      assert.deepEqual(readFileSync(snippet), Buffer.from(expected));
      assert.deepEqual(readFileSync(other), Buffer.from('unrelated\n'));
      console.log('Independent readback matches the one replacement.');
    }
    assert.deepEqual(statuses, [65, 0]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

async function compareLinkedRecords(rustVerifier) {
  const { ExecutionRecord, ExecutionStore } =
    await import('../../js/src/lib/execution-store.js');
  const appFolder = mkdtempSync(join(tmpdir(), 'start-289-links-audit-'));
  try {
    const store = new ExecutionStore({ appFolder });
    assert.ok(store.useLinks, 'Install clink to run this experiment');

    const record = new ExecutionRecord({ command: 'echo original' });
    store.save(record);
    console.log('After saving in both stores', store.verifyConsistency());

    const drifted = new ExecutionRecord({
      ...record,
      command: 'echo changed',
    });
    assert.equal(store.writeLinksRecord(drifted), true);
    const query = store.execClink('((($id: $s $t)) (($id: $s $t)))', [
      '--changes',
    ]);
    assert.equal(query.success, true);
    assert.match(query.output, /command=echo changed/);
    assert.equal(store.get(record.uuid).command, 'echo original');
    console.log('Text command', store.get(record.uuid).command);
    console.log('Linked command', drifted.command);
    console.log(
      'After changing only the linked command',
      store.verifyConsistency()
    );

    if (rustVerifier) {
      console.log(
        'Rust reads the same stores',
        execFileSync(rustVerifier, [appFolder, record.uuid], {
          encoding: 'utf8',
        }).trim()
      );
    }
  } finally {
    rmSync(appFolder, { recursive: true, force: true });
  }
}

async function reproduceNaturalLanguageRead(binary) {
  assert.ok(binary, 'Pass the path to the compiled Rust start executable');
  const root = mkdtempSync(join(tmpdir(), 'start-289-offline-'));
  const runtimeRoot = fakeCheckout();
  const requests = [];
  const targets = ['formal-ai', 'qwen'];
  const fixture = 'offline read-only sample';
  const read = 'show contents of snippet.mjs';
  const shell = 'echo sample input';
  const shellSlug = 'echo-sample-input';
  const readSlug = 'show-contents-of-snippet-mjs';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      requests.push({
        path: new URL(request.url).pathname,
        method: request.method,
        body: await request.json(),
      });
      return new Response('local target receipt');
    },
  });

  try {
    for (const [edition, entry] of [
      ['JavaScript', [process.execPath, cli]],
      ['Rust', [resolve(binary)]],
    ]) {
      const cwd = join(root, edition, 'workspace');
      const config = join(root, edition, 'config');
      const configDir = join(config, 'start-command');
      mkdirSync(cwd, { recursive: true });
      mkdirSync(configDir, { recursive: true });
      const file = join(cwd, 'snippet.mjs');
      const text = `export const message = '${fixture}';\n`;
      writeFileSync(file, text);
      const base = `http://127.0.0.1:${server.port}`;
      writeFileSync(
        join(configDir, 'natural-language.lino'),
        [
          'natural-language:',
          '  enabled true',
          '  targets:',
          '    "formal-ai"',
          '    "qwen"',
          '  prDir "../pr"',
          '  logDir "receipts"',
          `  formalAiBaseUrl "${base}/formal-ai"`,
          `  qwenBaseUrl "${base}/qwen"`,
          '',
        ].join('\n')
      );
      const env = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => !key.startsWith('START_')
          )
        ),
        XDG_CONFIG_HOME: config,
        START_APP_FOLDER: join(root, edition, 'store'),
        START_LOG_DIR: join(root, edition, 'logs'),
        START_DISABLE_SUBSTITUTIONS: '1',
        START_DISABLE_AUTO_ISSUE: '1',
        START_DISABLE_LOG_UPLOAD: '1',
        START_DISABLE_TRACKING: '1',
        START_FORMAL_AI_ROOT: resolve(runtimeRoot),
        START_FORMAL_AI_EFFECTS: 'read-only',
      };
      env.START_FORMAL_AI_NODE = process.execPath;
      env.START_FORMAL_AI_MEMORY_PATH = join(root, edition, 'requests.jsonl');
      for (const [argv, prompt, stdout] of [
        [['--', shell], shell, 'local target receipt'],
        [['--', shell], shell, 'local target receipt'],
        [['--use-formal-ai', '--', read], read, fixture],
      ]) {
        requests.length = 0;
        const child = Bun.spawn({
          cmd: [...entry, ...argv],
          cwd,
          env,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [code, output, error] = await Promise.all([
          child.exited,
          child.stdout.text(),
          child.stderr.text(),
        ]);
        assert.equal(code, 0, error);
        assert.ok(output.includes(stdout), output);
        assert.deepEqual(
          requests.sort((a, b) => a.path.localeCompare(b.path)),
          targets.map((model) => ({
            path: `/${model}/chat/completions`,
            method: 'POST',
            body: {
              model,
              messages: [{ role: 'user', content: prompt }],
              ...(model === 'formal-ai'
                ? { env: { FORMAL_AI_INSTALL_GRANT: 'workspace' } }
                : {}),
            },
          }))
        );
      }
      assert.equal(readFileSync(file, 'utf8'), text);
      const saved = join(root, edition, 'pr', 'receipts');
      for (const [slug, count] of [
        [shellSlug, 2],
        [readSlug, 1],
      ]) {
        for (const target of targets) {
          const directory = join(saved, slug, target);
          const logs = readdirSync(directory);
          assert.equal(logs.length, count);
          for (const log of logs) {
            assert.match(
              readFileSync(join(directory, log), 'utf8'),
              /Status: 200[\s\S]+local target receipt/
            );
          }
        }
      }
      console.log(
        `${edition}: literal task and offline read completed, fixture bytes unchanged, six receipts saved`
      );
    }
  } finally {
    server.stop(true);
    rmSync(runtimeRoot, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

switch (process.argv[2]) {
  case 'codec-comments':
    await reproduceCodecComments();
    break;
  case 'bun-node-version':
    reproduceBunNodeVersion();
    break;
  case 'command-stream':
    compareCommandStream(process.argv[3]);
    break;
  case 'pty-bytes':
    await reproducePtyByteLoss();
    break;
  case 'pty-bytes-and-pid':
    await verifyPtyBytesAndPid();
    break;
  case 'piped-process-group':
    await reproducePipedProcessGroup();
    break;
  case 'docker-detach-status':
    await reproduceDockerDetachStatus();
    break;
  case 'stacked-screen':
    verifyStackedScreen(process.argv[3], ['screen', 'screen']);
    break;
  case 'stacked-screen-docker':
    verifyStackedScreen(process.argv[3], ['screen', 'docker']);
    verifyDocumentedIsolationStack(process.argv[3]);
    break;
  case 'stacked-screen-nine':
    verifyStackedScreen(process.argv[3], Array(9).fill('screen'));
    break;
  case 'stacked-mixed':
    verifyStackedScreen(
      process.argv[3],
      ['screen', 'ssh', 'tmux', 'ssh', 'docker'],
      ['_', 'start-stack-first', '_', 'start-stack-second', '_']
    );
    break;
  case 'formal-ai-preservation':
    reproduceFormalAiPreservation(process.argv.slice(3));
    break;
  case 'linked-records':
    await compareLinkedRecords(process.argv[3]);
    break;
  case 'natural-language-read':
    await reproduceNaturalLanguageRead(process.argv[3]);
    break;
  default:
    console.error(
      'Choose codec-comments, bun-node-version, command-stream, docker-detach-status, formal-ai-preservation, linked-records, piped-process-group, pty-bytes, pty-bytes-and-pid, natural-language-read, stacked-screen, stacked-screen-docker, stacked-screen-nine, or stacked-mixed.'
    );
    process.exitCode = 2;
}
