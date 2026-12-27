import { readFileSync, readdirSync } from 'node:fs';
import { YAML } from 'bun';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'bun:test';
import {
  parseLycheeFailures,
  recheckUnanswered,
} from '../../scripts/recheck-broken-links.mjs';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..'
);

const url = 'https://github.com/owner/repo/blob/main/src/index.js';
const base = { accept: '200..=299', userAgent: 'lychee' };

describe('transient link failures', () => {
  it('classifies cached 503 and rejected 429 as retryable, preserving 404', () => {
    const failures = parseLycheeFailures(
      [
        `- [503] <${url}> | Error (cached)`,
        `- [ERROR] <${url}> | Rejected status code: 429 Too Many Requests`,
        `- [404] <${url}> | Not Found`,
      ].join('\n')
    );
    expect(failures.map((item) => item.retryable)).toEqual([true, true, false]);
  });

  it('backs off between transient answers and recovers only on success', async () => {
    let now = 0;
    const waits = [];
    const statuses = [503, 429, 200];
    const result = await recheckUnanswered([url], {
      ...base,
      nowFn: () => now,
      sleepFn: async (ms) => {
        waits.push(ms);
        now += ms;
      },
      fetchImpl: async () => ({ status: statuses.shift() }),
    });
    expect(result.recovered).toEqual([url]);
    expect(waits).toEqual([5000, 10000]);
  });

  it('uses authenticated contents GET for GitHub blob and tree throttling', async () => {
    for (const kind of ['blob', 'tree']) {
      const page = `https://github.com/owner/repo/${kind}/release%2Fv1/src/a%20b.js`;
      const calls = [];
      const result = await recheckUnanswered([page], {
        ...base,
        githubToken: 'test-token',
        fetchImpl: async (target, init) => {
          calls.push({ target, init });
          return { status: calls.length === 1 ? 503 : 200 };
        },
      });
      expect(result.recovered).toEqual([page]);
      expect(calls[0].init.headers.authorization).toBe(undefined);
      expect(calls[1].target).toBe(
        'https://api.github.com/repos/owner/repo/contents/src/a%20b.js?ref=release%2Fv1'
      );
      expect(calls[1].init.method).toBe('GET');
      expect(calls[1].init.headers.authorization).toBe('Bearer test-token');
      expect(calls[1].init.redirect).toBe('error');
    }
  });

  it('does not recover on an API denial and keeps credentials off unrelated hosts', async () => {
    let now = 0;
    const calls = [];
    const result = await recheckUnanswered(
      [url, 'https://other.example/page'],
      {
        ...base,
        githubToken: 'test-token',
        budgetSeconds: 1,
        nowFn: () => now,
        fetchImpl: async (target, init) => {
          calls.push({ target, init });
          now += 100;
          return {
            status: target.startsWith('https://api.github.com/') ? 401 : 503,
          };
        },
      }
    );
    expect(result.recovered).toEqual([]);
    expect(result.stillBroken.length).toBe(2);
    const other = calls.find((call) =>
      call.target.startsWith('https://other.example/')
    );
    expect(other.init.headers.authorization).toBe(undefined);
  });

  it('never retries a definitive 404 or uses an API answer to hide it', async () => {
    let calls = 0;
    const result = await recheckUnanswered([url], {
      ...base,
      githubToken: 'test-token',
      fetchImpl: async () => {
        calls++;
        return { status: 404 };
      },
    });
    expect(calls).toBe(1);
    expect(result.recovered).toEqual([]);
  });

  it('bounds persistent 503 errors by the shared wall-clock budget', async () => {
    let now = 0;
    let calls = 0;
    const result = await recheckUnanswered([url], {
      ...base,
      budgetSeconds: 16,
      nowFn: () => now,
      sleepFn: async (ms) => {
        now += ms;
      },
      fetchImpl: async () => {
        calls++;
        return { status: 503 };
      },
    });
    expect(calls).toBe(3);
    expect(result.recovered).toEqual([]);
    expect(result.stillBroken.length).toBe(1);
  });

  it('uses the verified exact Bun setup in every workflow, including link retries', () => {
    const dir = path.join(root, '.github/workflows');
    const local = './.github/actions/setup-bun';
    for (const file of readdirSync(dir).filter((name) =>
      /\.ya?ml$/.test(name)
    )) {
      const text = readFileSync(path.join(dir, file), 'utf8');
      expect(text).not.toContain('oven-sh/setup-bun@');
      for (const { steps = [] } of Object.values(YAML.parse(text).jobs)) {
        const setupIndex = steps.findIndex((step) => step.uses === local);
        const firstUse = steps.findIndex((step) => /\bbunx?\s/.test(step.run));
        if (firstUse >= 0) {
          expect(setupIndex).toBeGreaterThanOrEqual(0);
          expect(setupIndex).toBeLessThan(firstUse);
        }
        if (setupIndex >= 0) {
          // A relative action must come from the workflow's own checkout.
          const checkout = steps
            .slice(0, setupIndex)
            .findLast((step) => step.uses?.startsWith('actions/checkout@'));
          expect(checkout).toBeDefined();
          expect(checkout.with?.ref ?? '${{ github.sha }}').toBe(
            '${{ github.sha }}'
          );
        }
      }
    }
    const action = YAML.parse(
      readFileSync(path.join(root, local, 'action.yml'), 'utf8')
    );
    const [setup, verify] = action.runs.steps;
    expect(setup.uses).toMatch(/^oven-sh\/setup-bun@[a-f0-9]{40}$/);
    expect(setup.with['bun-version']).toMatch(/^1\.\d+\.\d+$/);
    expect(verify.run).toContain('bun --version');
  });
});
