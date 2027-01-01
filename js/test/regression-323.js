import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

// Run as a consumer in fresh processes so even an accidental process.exit(0)
// on import fails the test. Only the child's JSON belongs on stdout.
for (const runtime of ['node', process.execPath]) {
  test(`embedded timeline in ${runtime} (#323)`, () => {
    const result = spawnSync(
      runtime,
      [join(import.meta.dirname, 'fixtures/embedded-timeline.mjs'), '--help'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          START_323_INHERITED: 'parent',
          START_323_OVERRIDE: 'original',
          COMMAND_STREAM_TRACE: 'false',
        },
        timeout: 20000,
      }
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('{"ok":true}\n');
    expect(result.stderr).toMatch(
      /^│ session {3}.+\n│ start .*\n│\n\$ .*\n\nprogress\r100%\n\n✓\n│ finish .+\n│ duration .+\n│ exit {6}0\n│\n│ session {3}.+\n$/
    );
  }, 25000);
}
