import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock, test } from 'bun:test';

const container = 'a'.repeat(64);
const startedAt = 'initial cap at startup: 33554432';
const history = (oomKilled) =>
  `1: exit 137, oomKilled=${oomKilled}, oomEvents=0, oomKills=0, resumed at 2026-12-13T21:00:48Z`;

function replay({ dockerEvents = '', loseEveryEvent = false } = {}) {
  const calls = { launches: 0, events: 0, removals: 0 };
  const reply = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  mock.module('node:child_process', () => ({
    spawnSync(program, args, { env }) {
      const logPath = join(env.START_APP_FOLDER, 'recovery.log');
      const capWasRaised = calls.launches > 1 && !loseEveryEvent;
      if (program === process.execPath) {
        if (args[1] === '--isolated') {
          calls.launches++;
          return reply();
        }
        assert.equal(args[1], '--status');
        writeFileSync(
          logPath,
          capWasRaised
            ? 'Recovery memory limit: --memory=32m -> 67108864 (64m)'
            : 'Exit evidence: unavailable (no attributed exit-time OOM or daemon restart evidence)'
        );
        return reply(
          JSON.stringify({
            uuid: 'probe-record',
            logPath,
            status: 'executed',
            exitCode: capWasRaised ? 0 : 1,
            options: {
              recoveryAttempts: 1,
              recoveryHistory: [history(capWasRaised)],
              resourceLimitSpecs: { memory: capWasRaised ? '64m' : '32m' },
              resolvedLimits: { memory: 67108864, memorySwap: 67108864 },
            },
          })
        );
      }

      assert.equal(program, 'docker');
      switch (args[0]) {
        case 'inspect':
          return reply(args[2] === '{{.Id}}' ? container : '67108864 67108864');
        case 'logs':
          return reply(
            `${startedAt}\nrecovery cap at startup: ${capWasRaised ? 67108864 : 33554432}`
          );
        case 'events':
          assert.ok(args.includes(`container=${container}`));
          assert.ok(args.includes('event=oom'));
          calls.events++;
          return reply(dockerEvents);
        case 'info':
          return reply('Docker fixture; cgroup driver fixture v2');
        case 'rm':
          calls.removals++;
          return reply();
        default:
          assert.fail(`Unexpected Docker command ${args[0]}`);
      }
    },
  }));
  return calls;
}

test('retries a missing Docker OOM observation and verifies the recovered cap', async () => {
  const calls = replay();
  await import('./docker-oom-recovery.mjs?unobserved-then-recovered');
  assert.deepEqual(calls, { launches: 2, events: 1, removals: 2 });
});

test('fails immediately when Docker has evidence and the cap was not raised', async () => {
  const calls = replay({ dockerEvents: '1797195647' });
  await assert.rejects(
    import('./docker-oom-recovery.mjs?attributed'),
    /oomKilled=true/
  );
  assert.deepEqual(calls, { launches: 1, events: 1, removals: 1 });
});

test('fails after three attempts without a verified OOM recovery', async () => {
  const calls = replay({ loseEveryEvent: true });
  await assert.rejects(
    import('./docker-oom-recovery.mjs?unobserved'),
    /Docker never provided enough fresh evidence/
  );
  assert.deepEqual(calls, { launches: 3, events: 3, removals: 3 });
});
