/**
 * Issue #257: an HTTP 5xx reply of the Formal AI runtime keeps its bounded,
 * sanitized cause (error type, message and body preview) and the attempt
 * count in the final error and in the evidence, also after bounded retries,
 * without a fallback and without exposing credentials or the environment.
 *
 * The offline stand-in replays the exact 500 body a released start discarded:
 * {"error":{"message":"Aborted(Error: LocalProductWasmForbidden). ...",
 * "type":"formal_ai_error"}}.
 */
const { describe, it, expect, beforeAll, afterAll } = require('bun:test');
const { spawn, spawnSync } = require('child_process');
const http = require('http');
const path = require('path');
const { resolveBounds, EXIT } = require('../src/lib/formal-ai-policy');
const {
  ProtocolError,
  createClient,
  httpErrorDetails,
  sanitizeDiagnostic,
} = require('../src/lib/formal-ai-client');
const { runFormalAiTask } = require('../src/lib/formal-ai');
const {
  CAPTURED_500,
  createFakeServer,
} = require('./fixtures/formal-ai/replay.cjs');
const {
  CLI,
  cleanup,
  cliEnv,
  fakeCheckout,
  readEvidence,
  readLog,
  receiptFixture,
  sentRequests,
  snapshot,
  tempDir,
} = require('./fixtures/formal-ai/helpers.cjs');

const CAUSE =
  'Aborted(Error: LocalProductWasmForbidden). Build with -sASSERTIONS for more info.';

let server;
let baseUrl;
const dirs = [];

beforeAll(async () => {
  server = createFakeServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
  server.close();
  cleanup(...dirs);
});

const ask = (request) => [{ role: 'user', content: request }];

/** One client request against the stand-in; resolves to the thrown error. */
async function failure(request, { maxRetries = 0, token = null } = {}) {
  const bounds = { ...resolveBounds({}), maxRetries };
  const client = createClient({
    baseUrl,
    bounds,
    deadline: Date.now() + bounds.timeoutMs,
    token,
  });
  try {
    await client.complete(ask(request));
  } catch (error) {
    return { error, requests: client.requests };
  }
  throw new Error('expected the request to fail');
}

describe('5xx diagnostics of the Formal AI client (#257)', () => {
  it('keeps the captured cause when no retry is allowed', async () => {
    const { error, requests } = await failure(
      'synthetic: server error (captured #257)'
    );
    expect(error).toBeInstanceOf(ProtocolError);
    expect(error.exitCode).toBe(EXIT.PROTOCOL);
    expect(error.message).toBe(
      `Formal AI returned HTTP 500: formal_ai_error: ${CAUSE}`
    );
    expect(error.details).toEqual({
      httpStatus: 500,
      errorType: 'formal_ai_error',
      errorMessage: CAUSE,
      bodyPreview: CAPTURED_500,
      bodyChars: CAPTURED_500.length,
      attempts: 1,
    });
    expect(requests).toBe(1);
  });

  it('keeps the cause and the attempt count after bounded retries', async () => {
    const { error, requests } = await failure(
      'synthetic: server error (captured #257)',
      { maxRetries: 1 }
    );
    expect(error.exitCode).toBe(EXIT.PROTOCOL);
    expect(error.message).toBe(
      `Formal AI returned HTTP 500: formal_ai_error: ${CAUSE} (after 1 retry)`
    );
    expect(error.details).toMatchObject({
      httpStatus: 500,
      errorType: 'formal_ai_error',
      errorMessage: CAUSE,
      attempts: 2,
    });
    expect(requests).toBe(2);
  });

  it('never exposes the token, authorization values or control characters', async () => {
    const token = 'sk-test-0123456789';
    const { error } = await failure('synthetic: server error with secrets', {
      maxRetries: 1,
      token,
    });
    const text = JSON.stringify({ message: error.message, ...error.details });
    expect(text).not.toContain(token);
    expect(text).not.toContain('sk-live-abcdef');
    expect(text).not.toContain('\u0007');
    expect(error.details).toMatchObject({
      httpStatus: 503,
      errorType: 'upstream_error',
      attempts: 2,
    });
    expect(error.message).toContain('HTTP 503: upstream_error: proxy refused');
    expect(error.message).toContain('[REDACTED]');
  });

  it('bounds and sanitizes any body', () => {
    const long = `${'x'.repeat(2000)}`;
    const details = httpErrorDetails(502, long, []);
    expect(details.bodyChars).toBe(2000);
    expect(details.bodyPreview.length).toBeLessThan(600);
    expect(details.bodyPreview).toContain('[1500 more chars]');
    expect(details.errorMessage).toBeNull();
    expect(httpErrorDetails(500, '', [])).toMatchObject({
      bodyPreview: '',
      bodyChars: 0,
      errorType: null,
      errorMessage: null,
    });
    expect(httpErrorDetails(500, '{"error":"plain text"}', [])).toMatchObject({
      errorMessage: 'plain text',
    });
    expect(
      sanitizeDiagnostic(
        'Authorization: Basic dXNlcjpwYXNz\nproxy-authorization: Bearer abc password=hunter2 secret-value',
        500,
        ['secret-value']
      )
    ).not.toMatch(/dXNlcjpwYXNz|abc|hunter2|secret-value|\n/);
  });

  it('keeps 4xx bodies and does not retry them', async () => {
    const error4xx = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"error":{"message":"bad tools","type":"invalid_request"}}');
      });
    });
    await new Promise((resolve) => error4xx.listen(0, '127.0.0.1', resolve));
    try {
      const bounds = { ...resolveBounds({}), maxRetries: 2 };
      const client = createClient({
        baseUrl: `http://127.0.0.1:${error4xx.address().port}`,
        bounds,
        deadline: Date.now() + bounds.timeoutMs,
      });
      const error = await client.complete(ask('x')).catch((e) => e);
      expect(error.message).toBe(
        'Formal AI returned HTTP 400: invalid_request: bad tools'
      );
      expect(error.details).toMatchObject({ httpStatus: 400, attempts: 1 });
      expect(client.requests).toBe(1);
    } finally {
      error4xx.close();
    }
  });

  it('records the cause in the task evidence and changes nothing', async () => {
    const cwd = receiptFixture();
    dirs.push(cwd);
    const before = snapshot(cwd);
    const bounds = {
      ...resolveBounds({}),
      maxRetries: 1,
      effects: 'workspace-write',
    };
    const client = createClient({
      baseUrl,
      bounds,
      deadline: Date.now() + bounds.timeoutMs,
    });
    const evidence = await runFormalAiTask({
      request: 'synthetic: server error (captured #257)',
      cwd,
      env: { PATH: process.env.PATH },
      bounds,
      client,
    });
    expect(evidence.outcome).toMatchObject({
      status: 'protocol-error',
      exitCode: EXIT.PROTOCOL,
      message: `Formal AI returned HTTP 500: formal_ai_error: ${CAUSE} (after 1 retry)`,
      diagnostics: {
        httpStatus: 500,
        errorType: 'formal_ai_error',
        errorMessage: CAUSE,
        attempts: 2,
      },
    });
    expect(evidence.steps.filter((s) => s.kind === 'tool')).toEqual([]);
    expect(snapshot(cwd)).toEqual(before);
  });
});

describe('5xx diagnostics through the CLI (#257)', () => {
  const checkout = fakeCheckout();
  const MOCK_ENTRY = path.join(checkout, 'js', 'server', 'main.mjs');
  const mocks = [];

  afterAll(() => {
    for (const mock of mocks) {
      mock.child.kill('SIGKILL');
    }
  });

  /** Ask a helper process for a free IPv4 loopback port. */
  function freePort() {
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        "const s = require('net').createServer();" +
          "s.listen(0, '127.0.0.1', () => {" +
          'process.stdout.write(String(s.address().port));' +
          's.close();' +
          '});',
      ],
      { encoding: 'utf8', timeout: 10000 }
    );
    if (result.status !== 0 || !result.stdout) {
      throw new Error('no free loopback port for the mock server');
    }
    return Number(result.stdout);
  }

  /**
   * Start the offline stand-in as its own process on the IPv4 literal address.
   * Windows CI resolves the hostname `localhost` to ::1 first, so the spawned
   * CLI must dial the literal 127.0.0.1 through START_FORMAL_AI_URL — the
   * environment variable the CLI reads for its Formal AI endpoint (see
   * src/lib/formal-ai-runtime.js) — never a hostname. The stand-in is a child
   * process because the spawnSync below blocks this process's event loop, and
   * readiness is probed through helper processes too. Every request body goes
   * to `log`, so sentRequests(root) keeps working.
   */
  function startMock(log) {
    const port = freePort();
    const child = spawn(
      process.execPath,
      [
        MOCK_ENTRY,
        '--agent-mode',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--silent',
      ],
      {
        cwd: checkout,
        env: { PATH: process.env.PATH || '', FORMAL_AI_MEMORY_PATH: log },
        stdio: 'ignore',
      }
    );
    child.unref();
    mocks.push({ child });
    const url = `http://127.0.0.1:${port}`;
    const probe =
      `fetch(${JSON.stringify(`${url}/api/openai/v1/models`)})` +
      '.then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));';
    const deadline = Date.now() + 30000;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      const status = spawnSync(process.execPath, ['-e', probe], {
        timeout: 5000,
      }).status;
      if (status === 0) {
        ready = true;
        break;
      }
      const until = Date.now() + 100;
      while (Date.now() < until) {
        // Busy wait: the event loop stays blocked, the stand-in answers from
        // its own process, and the probe is a fresh process each round.
      }
    }
    if (!ready) {
      child.kill('SIGKILL');
      throw new Error('the mock server did not become ready');
    }
    return { child, url };
  }

  it('exits 70 with the cause in stderr, log and evidence', () => {
    const root = tempDir('cli-257');
    const cwd = receiptFixture();
    dirs.push(checkout, root, cwd);
    const before = snapshot(cwd);
    const mock = startMock(path.join(root, 'requests.jsonl'));
    const result = spawnSync(
      process.execPath,
      [CLI, '--use-formal-ai', '--', 'synthetic: server error (captured #257)'],
      {
        cwd,
        env: cliEnv(root, {
          // The endpoint the CLI dials: the explicit IPv4 literal and the port
          // the mock listens on. A URL runtime reports no version, so it is
          // used with START_FORMAL_AI_ALLOW_UNVERIFIED=1 (and cannot be paired
          // with START_FORMAL_AI_ROOT). START_FORMAL_AI_MAX_RETRIES stays 0 so
          // the evidence carries the first attempt only, and
          // XDG_CONFIG_HOME keeps the run away from the operator's global
          // natural-language configuration.
          START_FORMAL_AI_URL: mock.url,
          START_FORMAL_AI_ALLOW_UNVERIFIED: '1',
          START_FORMAL_AI_MAX_RETRIES: '0',
          XDG_CONFIG_HOME: path.join(root, 'config'),
        }),
        encoding: 'utf8',
        timeout: 60000,
      }
    );
    expect(result.status).toBe(EXIT.PROTOCOL);
    expect(result.stderr).toContain(CAUSE);
    expect(sentRequests(root)).toHaveLength(1);
    expect(snapshot(cwd)).toEqual(before);
    const log = readLog(root);
    const evidence = readEvidence(log);
    expect(evidence.outcome).toMatchObject({
      status: 'protocol-error',
      exitCode: EXIT.PROTOCOL,
      message: `Formal AI returned HTTP 500: formal_ai_error: ${CAUSE}`,
      diagnostics: {
        httpStatus: 500,
        errorType: 'formal_ai_error',
        errorMessage: CAUSE,
        bodyPreview: CAPTURED_500,
        attempts: 1,
      },
    });
    expect(evidence.formalAiRequests).toBe(1);
    // The evidence never carries the environment.
    expect(JSON.stringify(evidence)).not.toContain(process.env.PATH);
  });
});
