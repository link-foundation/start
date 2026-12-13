const { describe, it, expect } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  loadNaturalLanguageConfig,
  DEFAULT_TARGETS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_AGENT_TIME_BUDGET_MS,
  DEFAULT_EXECUTION_MODE,
  configFilePath,
} = require('../src/lib/natural-language-config');

/** Create an isolated empty config home so tests never read the real ~/.config. */
function isolatedEnv(extra) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nlcfg-'));
  return { tmp, env: { XDG_CONFIG_HOME: tmp, ...extra } };
}

describe('natural-language-config loadNaturalLanguageConfig', () => {
  it('defaults to disabled with both targets', () => {
    const { tmp, env } = isolatedEnv();
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.enabled).toBe(false);
    expect(cfg.targets).toEqual(DEFAULT_TARGETS);
    expect(cfg.logDir).toBeNull();
    expect(cfg.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    expect(cfg.executionMode).toBe(DEFAULT_EXECUTION_MODE);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('defaults the timeout to the generous ceiling', () => {
    const { tmp, env } = isolatedEnv();
    expect(loadNaturalLanguageConfig(env).timeoutMs).toBe(300000);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('defaults the per-agent time budget to 24 hours', () => {
    const { tmp, env } = isolatedEnv();
    expect(loadNaturalLanguageConfig(env).agentTimeBudgetMs).toBe(
      DEFAULT_AGENT_TIME_BUDGET_MS
    );
    expect(DEFAULT_AGENT_TIME_BUDGET_MS).toBe(24 * 60 * 60 * 1000);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('defaults execution to sequential', () => {
    const { tmp, env } = isolatedEnv();
    expect(loadNaturalLanguageConfig(env).executionMode).toBe('sequential');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('env enables natural language mode', () => {
    const { tmp, env } = isolatedEnv({ START_NL_MODE: '1' });
    expect(loadNaturalLanguageConfig(env).enabled).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('env sets a single target', () => {
    const { tmp, env } = isolatedEnv({ START_NL_TARGETS: 'qwen' });
    expect(loadNaturalLanguageConfig(env).targets).toEqual(['qwen']);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('keeps only known targets', () => {
    const { tmp, env } = isolatedEnv({ START_NL_TARGETS: 'qwen,gpt' });
    expect(loadNaturalLanguageConfig(env).targets).toEqual(['qwen']);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads target base urls from env', () => {
    const { tmp, env } = isolatedEnv({
      START_NL_FORMAL_AI_BASE_URL: 'http://a',
      START_NL_QWEN_BASE_URL: 'http://b',
    });
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.formalAiBaseUrl).toBe('http://a');
    expect(cfg.qwenBaseUrl).toBe('http://b');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads the timeout from env, falling back when invalid', () => {
    const { tmp, env } = isolatedEnv({ START_NL_TIMEOUT_MS: '60000' });
    expect(loadNaturalLanguageConfig(env).timeoutMs).toBe(60000);
    const bad = isolatedEnv({ START_NL_TIMEOUT_MS: 'not-a-number' });
    expect(loadNaturalLanguageConfig(bad.env).timeoutMs).toBe(
      DEFAULT_TIMEOUT_MS
    );
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(bad.tmp, { recursive: true, force: true });
  });

  it('reads the agent time budget from env, falling back when invalid', () => {
    const { tmp, env } = isolatedEnv({
      START_NL_AGENT_TIME_BUDGET_MS: '43200000',
    });
    expect(loadNaturalLanguageConfig(env).agentTimeBudgetMs).toBe(43200000);
    const bad = isolatedEnv({
      START_NL_AGENT_TIME_BUDGET_MS: 'not-a-number',
    });
    expect(loadNaturalLanguageConfig(bad.env).agentTimeBudgetMs).toBe(
      DEFAULT_AGENT_TIME_BUDGET_MS
    );
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(bad.tmp, { recursive: true, force: true });
  });

  it('reads the execution mode from env, ignoring unknown values', () => {
    const { tmp, env } = isolatedEnv({ START_NL_EXECUTION_MODE: 'parallel' });
    expect(loadNaturalLanguageConfig(env).executionMode).toBe('parallel');
    const bad = isolatedEnv({ START_NL_EXECUTION_MODE: 'chaotic' });
    expect(loadNaturalLanguageConfig(bad.env).executionMode).toBe(
      DEFAULT_EXECUTION_MODE
    );
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(bad.tmp, { recursive: true, force: true });
  });

  it('reads a config file when env is absent', () => {
    const { tmp, env } = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(env)), { recursive: true });
    fs.writeFileSync(
      configFilePath(env),
      JSON.stringify({
        enabled: true,
        targets: ['qwen'],
        logDir: '/tmp/logs',
        timeoutMs: 120000,
        executionMode: 'parallel',
      })
    );
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.enabled).toBe(true);
    expect(cfg.targets).toEqual(['qwen']);
    expect(cfg.logDir).toBe('/tmp/logs');
    expect(cfg.timeoutMs).toBe(120000);
    expect(cfg.executionMode).toBe('parallel');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('env wins over the config file', () => {
    const { tmp, env } = isolatedEnv({ START_NL_MODE: '1' });
    fs.mkdirSync(path.dirname(configFilePath(env)), { recursive: true });
    fs.writeFileSync(configFilePath(env), JSON.stringify({ enabled: false }));
    expect(loadNaturalLanguageConfig(env).enabled).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('tolerates a malformed config file', () => {
    const { tmp, env } = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(env)), { recursive: true });
    fs.writeFileSync(configFilePath(env), 'not json');
    expect(loadNaturalLanguageConfig(env).enabled).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
