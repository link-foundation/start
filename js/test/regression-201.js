import { describe, it, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { parseArgs } from '../src/lib/args-parser.js';

describe('wrapper help (#201)', () => {
  for (const flag of ['--help', '-h']) {
    it(`${flag} prints the no-argument usage and exits successfully`, () => {
      const cli = path.join(import.meta.dirname, '../src/bin/cli.js');
      const usage = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
      const result = spawnSync(process.execPath, [cli, flag], {
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toBe(usage.stdout);
      expect(parseArgs([flag]).wrapperOptions.help).toBe(true);
    });
    it(`${flag} after the separator remains part of the command`, () => {
      const result = parseArgs(['--', 'grep', flag]);
      expect(result.wrapperOptions.help).toBe(false);
      expect(result.rawCommand).toEqual(['grep', flag]);
    });
  }
});
