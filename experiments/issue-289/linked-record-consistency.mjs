#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ExecutionRecord,
  ExecutionStore,
} from '../../js/src/lib/execution-store.js';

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

  const rustVerifier = process.argv[2];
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
