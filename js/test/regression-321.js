import { spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { controlExecution } from '../src/lib/execution-control.js';
import { recoverKilledExecution } from '../src/lib/execution-recovery.js';
import { ExecutionRecord, ExecutionStore } from '../src/lib/execution-store.js';

let appFolder;
afterEach(() => fs.rmSync(appFolder, { recursive: true, force: true }));

function open() {
  return new ExecutionStore({ appFolder, useLinks: false });
}

function fixture(options = {}) {
  appFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-321-'));
  const store = open();
  const record = new ExecutionRecord({
    command: 'true',
    options: {
      isolated: 'docker',
      isolationMode: 'detached',
      sessionName: 'box',
      onKillResume: 2,
      ...options,
    },
  });
  store.save(record);
  const calls = [];
  store.useLinks = true;
  store.execClink = () => {
    calls.push('clink');
    return { success: false, output: 'unavailable' };
  };
  return { store, record, calls };
}

for (const [action, verb] of [
  ['stop', 'stop'],
  ['terminate', 'kill'],
]) {
  it(`persists --${action} before dispatch and defers even the pause refresh`, () => {
    const { store, record, calls } = fixture({ paused: true });
    const result = controlExecution(store, 'box', action, (command, args) => {
      calls.push([command, ...args]);
      expect(open().get(record.uuid).options.stopRequestedAt).toBeTruthy();
      return { success: true, stdout: '' };
    });
    expect(result.success).toBe(true);
    expect(calls[0]).toEqual(['docker', verb, 'box']);
    expect(calls).not.toContain('clink');
    const current = open().get(record.uuid);
    expect(current.options).toMatchObject({
      paused: false,
      pauseEndedBy: action,
    });

    // An ordinary write folds the intent and retries the failed mirror later.
    store.save(new ExecutionRecord({ command: 'other' }));
    expect(calls).toContain('clink');
    const mirrored = [];
    store.writeLinksRecord = (latest) => {
      mirrored.push(latest.toObject());
      return true;
    };
    store.save(new ExecutionRecord({ command: 'another' }));
    expect(mirrored).toContainEqual(current.toObject());
  });
}

it('retains recovery suppression when the reply is lost', () => {
  const { store, record, calls } = fixture();
  const result = controlExecution(store, record.uuid, 'stop', () => ({
    success: false,
    status: 1,
    stderr: 'Post /stop: unexpected EOF',
  }));
  expect(result.success).toBe(false);
  expect(calls).toEqual([]);
  expect(
    recoverKilledExecution({
      store: open(),
      executionId: record.uuid,
      exitCode: 137,
      oomKilled: false,
      runner: () => {
        throw new Error('must not restart');
      },
    }).reason
  ).toBe('stop-requested');
});

it('replays only for this attempt and survives a stale watcher save', () => {
  const { record: data, batch } = JSON.parse(
    fs.readFileSync(
      path.resolve(import.meta.dirname, '../../parity/fixtures/contracts.json')
    )
  )['stop-intent'];
  appFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-321-'));
  const store = open();
  const record = new ExecutionRecord(data);
  store.save(record);
  const file = path.join(appFolder, 'observations', '1.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(batch));
  const marker = () => open().get('box').options.stopRequestedAt;
  expect(marker()).toBe(batch[0].stop.at);
  store.save(new ExecutionRecord({ command: 'unrelated' }));
  expect(fs.existsSync(file)).toBe(false);
  record.complete(137);
  store.save(record);
  expect(marker()).toBe(batch[0].stop.at);
  record.attempt.number++;
  store.save(record);
  fs.writeFileSync(file, JSON.stringify(batch));
  expect(marker()).toBeUndefined();
});

it('restores only this marker after a watcher completes during a rejected stop', () => {
  const previous = '2026-01-01T01:00:00Z';
  const { store, record, calls } = fixture({ stopRequestedAt: previous });
  const result = controlExecution(store, 'box', 'stop', () => {
    const current = open().get(record.uuid);
    expect(current.options.stopRequestedAt).not.toBe(previous);
    current.complete(23);
    open().save(current);
    return { success: false, status: 1, stderr: 'permission denied' };
  });
  expect(result.success).toBe(false);
  expect(calls).toEqual([]);
  expect(open().get('box')).toMatchObject({
    status: 'executed',
    exitCode: 23,
    options: { stopRequestedAt: previous },
  });
});

it('does not undo a later successful stop on the same attempt', () => {
  const { store } = fixture();
  let latest;
  controlExecution(store, 'box', 'stop', () => {
    const result = controlExecution(store, 'box', 'terminate', () => ({
      success: true,
      stdout: '',
    }));
    expect(result.success).toBe(true);
    latest = open().get('box').options.stopRequestedAt;
    return { success: false, status: 1, stderr: 'permission denied' };
  });
  expect(latest).toBeTruthy();
  expect(open().get('box').options.stopRequestedAt).toBe(latest);
});

it('does not change a resumed attempt on a late reply', () => {
  const { store, record } = fixture({ paused: true });
  controlExecution(store, record.uuid, 'stop', (_cmd, [verb]) => {
    if (verb === 'stop') {
      record.options.resumeCount = 1;
      open().save(record);
    }
    return { success: true, stdout: '' };
  });
  const { options } = open().get('box');
  expect(options.paused).toBe(true);
  expect(options.stopRequestedAt).toBeUndefined();
});

it('does not signal when intent cannot be persisted', () => {
  const { store, calls } = fixture();
  fs.writeFileSync(path.join(appFolder, 'observations'), 'not a directory');
  const result = controlExecution(store, 'box', 'stop', () => {
    throw new Error('must not signal');
  });
  expect(result.success).toBe(false);
  expect(result.error).toContain('Cannot persist stop intent');
  expect(calls).toEqual([]);
});

it.skipIf(process.platform === 'win32')(
  'dispatches the CLI stop without probing clink and keeps intent after SIGTERM',
  () => {
    fixture();
    const result = spawnSync(
      '/bin/sh',
      [
        path.resolve(
          import.meta.dirname,
          '../../experiments/issue-321/control.sh'
        ),
        appFolder,
        process.execPath,
        path.resolve(import.meta.dirname, '../src/bin/cli.js'),
      ],
      { encoding: 'utf8' }
    );
    expect(result.stdout).toBe('docker stop box\n');
    expect(result.status, result.stderr).toBe(0);
    expect(open().get('box').options.stopRequestedAt).toBeTruthy();
  }
);

it('cancels recovery when the stop reply is lost during resource inspection', () => {
  const { record } = fixture();
  const verbs = [];
  const outcome = recoverKilledExecution({
    store: open(),
    executionId: record.uuid,
    exitCode: 137,
    oomKilled: false,
    runner: (_command, [verb]) => {
      verbs.push(verb);
      if (verb === 'inspect') {
        controlExecution(open(), record.uuid, 'stop', () => ({
          success: false,
          status: 1,
          stderr: 'unexpected EOF',
        }));
      }
      return { success: true, stdout: '' };
    },
    startWatcher: () => {},
  });
  expect(verbs).toEqual(['inspect']);
  expect(outcome.reason).toBe('stop-requested');
  expect(open().get(record.uuid).options.stopRequestedAt).toBeTruthy();
});

it('checks again after reserving the recovery attempt', () => {
  const { record } = fixture();
  const store = open();
  const reserve = store.reserveLaunch.bind(store);
  store.reserveLaunch = (...args) => {
    reserve(...args);
    controlExecution(open(), record.uuid, 'stop', () => ({
      success: false,
      status: null,
    }));
  };
  const outcome = recoverKilledExecution({
    store,
    executionId: record.uuid,
    exitCode: 137,
    oomKilled: false,
    runner: (_command, [verb]) => {
      expect(verb).toBe('inspect');
      return { success: true, stdout: '' };
    },
    startWatcher: () => {},
  });
  expect(outcome.reason).toBe('stop-requested');
  const current = open().get(record.uuid);
  expect(current.options.stopRequestedAt).toBeTruthy();
  expect(current.options.launchPending).not.toBe(true);
});

it('rejects a stale launch reservation that would erase a new stop', () => {
  const { record } = fixture();
  const store = open();
  const stale = store.get(record.uuid);
  controlExecution(store, record.uuid, 'stop', () => ({
    success: false,
    status: null,
  }));
  expect(() => store.reserveLaunch(stale, record)).toThrow('stop intent');
  expect(store.get(record.uuid).options.stopRequestedAt).toBeTruthy();
});
