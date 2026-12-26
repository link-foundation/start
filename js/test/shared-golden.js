import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from '../src/lib/args-parser.js';
import { buildNextLevelCommand } from '../src/lib/command-builder.js';
import { splitShellWords } from '../src/lib/shell-utils.js';
import { buildDockerRuntimeArgs } from '../src/lib/docker-runtime-args.js';
import { ExecutionRecord, ExecutionStore } from '../src/lib/execution-store.js';
import { finalizeDetachedExecution } from '../src/lib/detached-finalize.js';
import * as pause from '../src/lib/execution-pause.js';
import { runPauseCase } from './fixtures/pause-golden.js';
import {
  formatRecord,
  enrichDetachedStatus,
} from '../src/lib/status-formatter.js';
import { executionAliases } from '../src/lib/execution-identity.js';
import { buildChain, identityTextLines } from '../src/lib/execution-chain.js';
import { recentDockerOom } from '../src/lib/exit-evidence.js';
import { resolveResourceOptions } from '../src/lib/docker-resource-options.js';
import { initialState, observeBase, evaluate } from '../src/lib/cpu-penalty.js';
import {
  generateIsolationLines,
  parseIsolationMetadata,
} from '../src/lib/output-blocks.js';

const fixtures = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, '../../parity/fixtures/contracts.json')
  )
);

describe('shared JavaScript and Rust golden contracts', () => {
  it('displays the complete isolated username in the timeline', () => {
    const { diagnostics, timeline } = fixtures['isolation-output'];
    assert.deepEqual(
      generateIsolationLines(parseIsolationMetadata(diagnostics)),
      timeline
    );
  });
  it.skipIf(process.platform === 'win32')(
    'reads a footer written during the Screen liveness probe',
    () => {
      const fixture = fixtures['finishing-screen'];
      const dir = mkdtempSync(join(tmpdir(), 'finishing-screen-'));
      const original = process.env.PATH;
      const previous = process.env.SCREEN_TEST_LOG;
      try {
        const logPath = join(dir, 'output.log');
        process.env.SCREEN_TEST_LOG = logPath;
        process.env.PATH = `${resolve(import.meta.dirname, '../../parity/fixtures/finishing-screen')}:${original}`;
        const record = ExecutionRecord.fromObject({
          ...fixture.record,
          logPath,
        });
        const output = enrichDetachedStatus(record);
        assert.equal(output.status, 'executed');
        assert.equal(output.exitCode, fixture.exitCode);
        assert.equal(output.endTimeSource, fixture.endTimeSource);
      } finally {
        process.env.PATH = original;
        if (previous === undefined) {
          delete process.env.SCREEN_TEST_LOG;
        } else {
          process.env.SCREEN_TEST_LOG = previous;
        }
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  for (const fixture of fixtures['attempt-status-output']) {
    it(`attempt diagnostics: ${fixture.name}`, () => {
      const record = ExecutionRecord.fromObject(
        structuredClone(fixture.record)
      );
      const output = JSON.parse(
        formatRecord(enrichDetachedStatus(record), 'json')
      );
      assert.deepEqual(output.options.exitEvidence, fixture.exitEvidence);
      assert.equal(output.exitReason, fixture.exitReason);
      assert.deepEqual(output.attemptHistory, fixture.attemptHistory);
      assert.deepEqual(record.toObject(), fixture.record);
    });
  }
  const { cases, lines, finishedAt } = fixtures['exit-diagnostics'];
  for (const fixture of cases) {
    it(`exit diagnostics: ${fixture.name}`, () => {
      const directory = mkdtempSync(join(tmpdir(), 'start-exit-golden-'));
      try {
        const logPath = join(directory, 'execution.log');
        writeFileSync(logPath, fixture.log.map((key) => lines[key]).join('\n'));
        const data = {
          ...fixtures['status-output'].record,
          logPath,
          options: { stopRequestedAt: fixture.stopRequestedAt },
        };
        const check = (record) => {
          const output = JSON.parse(formatRecord(record, 'json'));
          assert.deepEqual(
            {
              exitReason: output.exitReason,
              memoryExhausted: output.memoryExhausted,
              memoryExhaustedReason: output.memoryExhaustedReason,
            },
            {
              exitReason: fixture.expected.exitReason,
              memoryExhausted: fixture.expected.memoryExhausted,
              memoryExhaustedReason: fixture.expected.memoryExhaustedReason,
            }
          );
        };
        const record = ExecutionRecord.fromObject({
          ...data,
          exitCode: fixture.exitCode,
          endTime: finishedAt,
          endTimeSource: 'docker-finished-at',
          oomKilled: fixture.oomKilled,
          ...(fixture.legacy && {
            exitReason: fixture.legacy.exitReason,
            memoryExhausted: true,
            memoryExhaustedReason: lines[fixture.legacy.memoryExhaustedLine],
          }),
        });
        check(enrichDetachedStatus(record));

        const store = new ExecutionStore({
          appFolder: directory,
          useLinks: false,
        });
        store.save(
          ExecutionRecord.fromObject({
            ...data,
            status: 'executing',
            exitCode: null,
            endTime: null,
          })
        );
        const result = finalizeDetachedExecution({
          store,
          executionId: record.uuid,
          exitCode: fixture.exitCode,
          finishedAt,
          oomKilled: fixture.oomKilled ?? false,
          running: false,
        });
        assert.equal(result.updated, true, result.reason);
        check(store.get(record.uuid));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
  for (const fixture of fixtures['docker-oom-event']) {
    it(`Docker OOM event: ${fixture.name}`, () => {
      assert.equal(
        recentDockerOom(fixture.events, fixture.finishedAt),
        fixture.recent
      );
    });
  }
  // The fixtures describe the defaults, so a host-wide docker init default
  // (issue #244) or stop grace period (issue #265) must not leak into them.
  const HOST_DEFAULTS = [
    'START_COMMAND_DOCKER_INIT',
    'START_DOCKER_STOP_TIMEOUT',
  ];
  function parseWithoutHostDefaults(argv) {
    const saved = HOST_DEFAULTS.map((name) => [name, process.env[name]]);
    for (const name of HOST_DEFAULTS) {
      delete process.env[name];
    }
    try {
      return parseArgs(argv);
    } finally {
      for (const [name, value] of saved) {
        if (value !== undefined) {
          process.env[name] = value;
        }
      }
    }
  }
  for (const fixture of fixtures['cli-parsing']) {
    it(`CLI parsing: ${fixture.name}`, () => {
      if (fixture.error) {
        assert.throws(
          () => parseWithoutHostDefaults(fixture.argv),
          new RegExp(fixture.error)
        );
        return;
      }
      const parsed = parseWithoutHostDefaults(fixture.argv);
      assert.equal(parsed.command, fixture.command, fixture.name);
      assert.deepEqual(parsed.rawCommand, fixture.rawCommand, fixture.name);
      const expectedOptions = { naturalLanguage: false, ...fixture.options };
      for (const [key, value] of Object.entries(expectedOptions)) {
        // Rust observes an explicit option list (rust/tests/shared_golden.rs),
        // so a fixture may only name options both editions define (#255).
        const label = `${fixture.name} (${key})`;
        assert.ok(
          Object.hasOwn(parsed.wrapperOptions, key),
          `unknown option ${label}`
        );
        assert.deepEqual(parsed.wrapperOptions[key], value, label);
      }
      if (fixture.dockerResourceLimits) {
        assert.deepEqual(
          buildDockerRuntimeArgs(
            resolveResourceOptions(parsed.wrapperOptions)
          ).sort(),
          [...fixture.dockerResourceLimits].sort()
        );
      }
    });
  }
  for (const fixture of fixtures['isolation-stacks']) {
    it(`isolation stack: ${fixture.name}`, () => {
      let argv = [...fixture.options, '--', fixture.command];
      for (const [index, expected] of fixture.levels.entries()) {
        const { wrapperOptions, command } = parseWithoutHostDefaults(argv);
        const { isolated, image, endpoint, session } = wrapperOptions;
        assert.deepEqual({ isolated, image, endpoint, session }, expected);
        assert.equal(wrapperOptions.attached, fixture.attached ?? false);
        assert.equal(command, fixture.command);
        const next = buildNextLevelCommand(wrapperOptions, command);
        if (index + 1 === fixture.levels.length) {
          assert.equal(next, command);
        } else {
          assert.ok(!next.includes('synthetic-secret'));
          argv = splitShellWords(next, 'posix').slice(1);
          const flags = argv.slice(0, argv.indexOf('--'));
          assert.deepEqual(
            flags.filter((flag) =>
              ['--init', '--keep-container-on-fail'].includes(flag)
            ),
            fixture.dockerFlags ?? []
          );
        }
      }
    });
  }
  for (const fixture of fixtures['isolation-arguments']) {
    it(`isolation argv: ${fixture.name}`, () => {
      assert.deepEqual(buildDockerRuntimeArgs(fixture.options), fixture.argv);
    });
  }
  it('uses the same JSON and text status output', () => {
    const fixture = fixtures['status-output'];
    const record = new ExecutionRecord(fixture.record);
    assert.deepEqual(JSON.parse(formatRecord(record, 'json')), fixture.json);
    assert.equal(formatRecord(record, 'text'), fixture.text);
  });
  it('scrubs old assignments and persists a timed out record', () => {
    const fixture = fixtures['execution-options-privacy'];
    const record = ExecutionRecord.fromObject(fixture.legacy);
    assert.deepEqual(record.toObject().options, fixture.options);
    const status = JSON.parse(formatRecord(record, 'json'));
    assert.equal(status.status, 'timed_out');
    assert.equal(status.exitCode, 17);
    assert.deepEqual(status.options, fixture.options);
  });
  it('renders nested status options identically (issue #226)', () => {
    const fixture = fixtures['status-nested-options'];
    const record = ExecutionRecord.fromObject(fixture.record);
    const block = (text, start, isEnd) => {
      const lines = text.split('\n');
      const rest = lines.slice(lines.indexOf(start) + 1);
      const end = rest.findIndex(isEnd);
      return [start, ...(end === -1 ? rest : rest.slice(0, end))];
    };
    const links = formatRecord(record, 'links-notation');
    assert.deepEqual(
      block(links, '  options', (line) => /^ {2}\S/.test(line)),
      fixture.links
    );
    const text = formatRecord(record, 'text');
    assert.deepEqual(
      block(text, 'Options:', (line) => /^\S/.test(line)),
      fixture.text
    );
  });
  it('reports execution names and the continuation chain (issue #231)', () => {
    const fixture = fixtures['status-identity'];
    const records = fixture.records.map((r) => ExecutionRecord.fromObject(r));
    const record = records.find((r) => r.uuid === fixture.uuid);
    const aliases = executionAliases(record);
    const chain = buildChain(records, record).map((r) => r.uuid);
    assert.deepEqual(aliases, fixture.aliases);
    assert.deepEqual(chain, fixture.chain);
    assert.deepEqual(
      identityTextLines({ aliases, continues: record.continues, chain }),
      fixture.text
    );
  });
  for (const fixture of fixtures['pause-control'].cases) {
    it(`pause control (issue #263): ${fixture.name}`, () => {
      const appFolder = mkdtempSync(join(tmpdir(), 'start-263-golden-'));
      try {
        const store = new ExecutionStore({ appFolder, useLinks: false });
        assert.deepEqual(
          runPauseCase(
            { ExecutionRecord, pause },
            store,
            fixtures['pause-control'],
            fixture
          ),
          fixture.expected
        );
      } finally {
        rmSync(appFolder, { recursive: true, force: true });
      }
    });
  }
  for (const fixture of fixtures['execution-record-format']) {
    it(`preserves the complete execution record format (exit ${fixture.exitCode})`, () => {
      assert.deepEqual(ExecutionRecord.fromObject(fixture).toObject(), fixture);
    });
  }
  it('executes the JavaScript source of the generated Rust parity policy', async () => {
    const { minimumRustTestCount } =
      await import('../../scripts/parity-threshold.mjs');
    for (const fixture of fixtures['parity-threshold']) {
      assert.equal(
        minimumRustTestCount(fixture.javascript),
        fixture.minimumRust
      );
    }
  });
  for (const fixture of fixtures['cpu-penalty-state']) {
    it(`CPU state: ${fixture.name}`, () => {
      let state = initialState(fixture.baseCpus, 0, fixture.saved);
      for (const step of fixture.steps) {
        state = observeBase(state, step.baseCpus, step.now);
        const decision = evaluate(
          state,
          { now: step.now, cores: step.cores, daemonCpus: 6, maxGapMs: 50 },
          fixture.config
        );
        assert.equal(decision.action?.kind || null, step.action);
        state = decision.state;
      }
      for (const [key, value] of Object.entries(fixture.expected)) {
        assert.deepEqual(state[key], value, key);
      }
    });
  }
});
