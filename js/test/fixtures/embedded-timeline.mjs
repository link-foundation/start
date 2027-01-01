import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';

const contract = JSON.parse(
  readFileSync(
    new URL('../../../parity/fixtures/contracts.json', import.meta.url),
    'utf8'
  )
)['embedded-timeline'];
const argv = [...process.argv];
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const listeners = () => signals.map((name) => process.listeners(name));
process.on('SIGINT', () => {});
const before = listeners();
const checkCaller = () => {
  assert.deepEqual(process.argv, argv);
  assert.deepEqual(listeners(), before);
  assert.equal(process.env.START_323_INHERITED, 'parent');
  assert.equal(process.env.START_323_OVERRIDE, 'original');
};

const { createStartBlock, createFinishBlock, runCommand } =
  await import('start-command/timeline');
checkCaller();
const metadata = { sessionId: 'embed', timestamp: 'now' };
assert.equal(
  createStartBlock({ ...metadata, command: 'model run' }),
  contract.start
);
assert.equal(
  createFinishBlock({ ...metadata, exitCode: 7, logPath: 'test.log' }),
  contract.finish
);

const file = process.execPath;
process.env.COMMAND_STREAM_TRACE = 'true';
await assert.rejects(runCommand({ file }), /COMMAND_STREAM_TRACE=false/);
process.env.COMMAND_STREAM_TRACE = 'false';
await assert.rejects(runCommand({ file, argv: 'unsafe' }), TypeError);
assert.deepEqual(
  await runCommand({ file: 'start-no-such-executable-323', logger: null }),
  { status: 127, signal: null }
);

// A failed consumer should reject the call and release the running child.
await assert.rejects(
  runCommand({
    file,
    argv: ['-e', 'process.stdout.write("data");setTimeout(()=>{},5000)'],
    logger: null,
    stdout: async () => {
      throw new Error('consumer stopped');
    },
  }),
  /consumer stopped/
);

const chunks = [];
const logs = [];
const result = await runCommand({
  file,
  argv: [
    '-e',
    'console.log(JSON.stringify([process.argv.slice(1),process.env.START_323_INHERITED,process.env.START_323_CHILD,process.env.START_323_OVERRIDE]));process.exitCode=7',
    '--',
    contract.model,
    'line\nbreak',
    '',
    '--flag',
  ],
  env: { START_323_CHILD: 'child', START_323_OVERRIDE: 'changed' },
  stdout: new Writable({
    highWaterMark: 1,
    write(chunk, encoding, done) {
      assert.equal(logs.length, 1);
      chunks.push(chunk);
      done();
    },
  }),
  logger: (block) => logs.push(block),
});
assert.deepEqual(JSON.parse(Buffer.concat(chunks)), [
  [contract.model, 'line\nbreak', '', '--flag'],
  'parent',
  'child',
  'changed',
]);
assert.deepEqual(result, { status: 7, signal: null });
assert.equal(logs.length, 2);
assert.ok(logs[0].includes(contract.model));
assert.ok(logs[0].includes('line\\x0abreak'));
assert.ok(logs[1].startsWith('\n✗\n│ finish '));
assert.ok(logs[1].includes('\n│ exit      7\n'));
assert.ok(!logs.join('').includes('undefined'));
checkCaller();

// Only a live consumer can abort this child before its fallback exit.
const controller = new AbortController();
const streams = { stdout: '', stderr: '' };
const receive = (name) => (chunk) => {
  checkCaller();
  streams[name] += chunk;
  if (streams.stdout === 'ready' && streams.stderr === 'working') {
    controller.abort();
  }
};
const cancellationLog = [];
const stopped = await runCommand({
  file,
  argv: [
    '-e',
    'process.stdout.write("ready");process.stderr.write("working");setTimeout(()=>process.exit(0),5000)',
  ],
  signal: controller.signal,
  stdout: receive('stdout'),
  stderr: receive('stderr'),
  logger: (block) => cancellationLog.push(block),
});
assert.deepEqual(streams, { stdout: 'ready', stderr: 'working' });
assert.notEqual(stopped.status, 0);
if (process.platform !== 'win32') {
  assert.ok(cancellationLog[1].includes('│ signal    SIGTERM'));
  assert.deepEqual(stopped, { status: 143, signal: 'SIGTERM' });
}
checkCaller();

const cancelled = await runCommand({
  file,
  argv: ['-e', 'console.log("unexpected")'],
  signal: controller.signal,
  logger: null,
});
assert.deepEqual(cancelled, { status: 143, signal: 'SIGTERM' });

// The parent still owns its exit and can launch another command.
assert.deepEqual(
  await runCommand({
    file,
    argv: [
      '-e',
      'process.stderr.write("progress\\r100%\\n");console.log(JSON.stringify({ok:true}))',
    ],
  }),
  { status: 0, signal: null }
);
checkCaller();
