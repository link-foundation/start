// These five checks default to the existing offline #255/#258 receipts.
// An interactive, individually approved run can additionally compare one
// case to a real checkout. See docs/offline-replay.md.
import { describe, it, expect, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  CLI,
  cleanup,
  cliEnv,
  fakeCheckout,
  populate,
  readEvidence,
  readLog,
  snapshot,
  tempDir,
} from './fixtures/formal-ai/helpers.js';

const selected = process.env.START_FORMAL_AI_E2E;
const interactive =
  process.stdin.isTTY &&
  !process.env.CI &&
  process.argv.length === 2 &&
  process.argv[1] === import.meta.path &&
  Boolean(process.env.START_FORMAL_AI_ROOT);
const dirs = [];
afterAll(() => cleanup(...dirs));

function execute(request, files, extra, live) {
  const root = tempDir('e2e');
  const cwd = populate(tempDir('e2e-fixture'), files);
  dirs.push(root, cwd);
  const before = snapshot(cwd);
  const env = cliEnv(root, {
    START_NL_MODE: '0',
    START_FORMAL_AI_ROOT: live
      ? process.env.START_FORMAL_AI_ROOT
      : fakeCheckout(),
    START_FORMAL_AI_NODE: live
      ? process.env.START_FORMAL_AI_NODE || 'node'
      : process.execPath,
    ...extra,
  });
  if (live) {
    delete env.START_FORMAL_AI_MEMORY_PATH;
  } else {
    dirs.push(env.START_FORMAL_AI_ROOT);
  }
  const result = spawnSync(
    process.execPath,
    [CLI, '--use-formal-ai', '--', ...request.split(' ')],
    { cwd, env, encoding: 'utf8', timeout: 120000 }
  );
  return { ...result, root, cwd, before, after: snapshot(cwd) };
}

// Compare observable effects to the offline replay even if the live
// assertions later fail. Never save free-form model content or file names.
function observations(result) {
  const { outcome, steps, effects } = readEvidence(readLog(result.root));
  return {
    exit: result.status,
    outcome: outcome.exitCode,
    calls: steps.filter((s) => s.kind === 'tool').map((s) => s.exitCode),
    effects: ['added', 'removed', 'changed'].map((k) => effects[k].length),
  };
}

function run(id, request, files, extra = {}) {
  const offline = execute(request, files, extra, false);
  const recorded = observations(offline);
  if (!interactive || selected !== id) {
    return offline;
  }
  const approval = globalThis.prompt(
    `Live local Formal AI (${id}) for "${request}"? Type "run ${id}" to authorize this single run`
  );
  if (approval !== `run ${id}`) {
    throw new Error('Live run not approved');
  }
  try {
    const live = execute(request, files, extra, true);
    const capture = observations(live);
    console.error(JSON.stringify({ id, ...capture }));
    // The historical #258 edit ends in an obligation_gap (#261).
    // A current live runtime may now explicitly confirm completion.
    if (id === 'edit' && live.status === 0) {
      recorded.exit = 0;
      recorded.outcome = 0;
    }
    expect(capture).toEqual(recorded);
    return live;
  } finally {
    console.error(
      'Review the offline comparison and convert any difference into a receipt test before requesting another live run.'
    );
  }
}

describe.skipIf(process.platform === 'win32')(
  '--use-formal-ai with recorded receipts (#255)',
  () => {
    it(
      'prints the list of files in the current directory',
      () => {
        const result = run('list', 'print list of files in current directory', {
          'a b.txt': 'one\n',
          'ünï cødé.md': '# two\n',
          'sub dir': null,
          plain: '',
        });
        expect(result.status).toBe(0);
        const listed = result.stdout
          .split('\n')
          .filter((line) => line && fs.existsSync(path.join(result.cwd, line)));
        expect(listed.sort()).toEqual(fs.readdirSync(result.cwd).sort());
        expect(result.after).toEqual(result.before);
        const evidence = readEvidence(readLog(result.root));
        expect(evidence.runtime.source).toBe('checkout');
        expect(evidence.outcome.status).toBe('completed');
        expect(evidence.effects).toMatchObject({
          added: [],
          removed: [],
          changed: [],
        });
      },
      { timeout: 150000 }
    );

    it(
      'fails explicitly on an unsupported request',
      () => {
        const result = run('unsupported', 'book me a flight to Paris', {
          'a.txt': 'a',
        });
        expect(result.status).toBe(65);
        expect(result.after).toEqual(result.before);
      },
      { timeout: 150000 }
    );
  }
);

const SNIPPET =
  '// keep this comment\nconst label = "before";\n\n\texport const shown = label;  \n/* "before" stays here */\n';
const EDIT =
  'In snippet.mjs, replace «const label = "before";» with «const label = "after";». Preserve all other content.';

describe.skipIf(process.platform === 'win32')(
  '--use-formal-ai edits with recorded receipts (#258)',
  () => {
    it(
      'reads, edits and reads back one file in workspace-write mode',
      () => {
        const result = run(
          'edit',
          EDIT,
          { 'snippet.mjs': SNIPPET, 'other.txt': 'unrelated\n' },
          { START_FORMAL_AI_EFFECTS: 'workspace-write' }
        );
        const outcome = readEvidence(readLog(result.root)).outcome;
        if (result.status === 65) {
          expect(outcome).toMatchObject({
            status: 'incomplete',
            gapRecord: { schema: 'obligation_gap' },
          });
        } else {
          expect(result.status).toBe(0);
          expect(outcome.status).toBe('completed');
        }
        expect(
          fs.readFileSync(path.join(result.cwd, 'snippet.mjs'), 'utf8')
        ).toBe(
          SNIPPET.replace('const label = "before";', 'const label = "after";')
        );
        expect(
          fs.readFileSync(path.join(result.cwd, 'other.txt'), 'utf8')
        ).toBe('unrelated\n');
        const evidence = readEvidence(readLog(result.root));
        expect(
          evidence.steps.filter((s) => s.kind === 'tool').map((s) => s.command)
        ).toEqual([
          'read snippet.mjs',
          'edit snippet.mjs',
          'sha256sum -- snippet.mjs',
        ]);
        expect(evidence.effects).toMatchObject({
          added: [],
          removed: [],
          changed: ['snippet.mjs'],
        });
      },
      { timeout: 150000 }
    );

    it(
      'exits nonzero with the capability gap in read-only mode',
      () => {
        const result = run('read-only', EDIT, { 'snippet.mjs': SNIPPET });
        expect(result.status).toBe(65);
        expect(result.after).toEqual(result.before);
        const evidence = readEvidence(readLog(result.root));
        expect(evidence.outcome).toMatchObject({
          status: 'capability-gap',
          gap: {
            schema: 'workspace-edit-capability-gap/v1',
            target: 'snippet.mjs',
          },
        });
      },
      { timeout: 150000 }
    );

    it(
      'answers a plain question with exit 0',
      () => {
        const result = run('question', 'What is 2 + 2?', { 'a.txt': 'a' });
        expect(result.status).toBe(0);
        expect(result.stderr).toContain('2 + 2 = 4');
        expect(result.after).toEqual(result.before);
      },
      { timeout: 150000 }
    );
  }
);
