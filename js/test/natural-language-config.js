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
  DEFAULT_TIMELINE_STYLE,
  DEFAULT_EMBED_JSON,
  DEFAULT_TARGET_ENV,
  configFilePath,
  targetEnvFor,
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

  it('defaults handoffTrace to false', () => {
    const { tmp, env } = isolatedEnv();
    expect(loadNaturalLanguageConfig(env).handoffTrace).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads handoffTrace from env and the config file', () => {
    const { tmp, env } = isolatedEnv({ START_NL_HANDOFF_TRACE: '1' });
    expect(loadNaturalLanguageConfig(env).handoffTrace).toBe(true);
    const off = isolatedEnv({ START_NL_HANDOFF_TRACE: '0' });
    expect(loadNaturalLanguageConfig(off.env).handoffTrace).toBe(false);
    const file = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(file.env)), { recursive: true });
    fs.writeFileSync(
      configFilePath(file.env),
      JSON.stringify({ handoffTrace: true })
    );
    expect(loadNaturalLanguageConfig(file.env).handoffTrace).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(off.tmp, { recursive: true, force: true });
    fs.rmSync(file.tmp, { recursive: true, force: true });
  });

  it('defaults the timeline style to single', () => {
    const { tmp, env } = isolatedEnv();
    expect(loadNaturalLanguageConfig(env).timelineStyle).toBe('single');
    expect(DEFAULT_TIMELINE_STYLE).toBe('single');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('defaults embedJson to false', () => {
    const { tmp, env } = isolatedEnv();
    expect(loadNaturalLanguageConfig(env).embedJson).toBe(false);
    expect(DEFAULT_EMBED_JSON).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads timelineStyle from env and the config file', () => {
    const { tmp, env } = isolatedEnv({ START_NL_TIMELINE_STYLE: 'nested' });
    expect(loadNaturalLanguageConfig(env).timelineStyle).toBe('nested');
    const bad = isolatedEnv({ START_NL_TIMELINE_STYLE: 'chaotic' });
    expect(loadNaturalLanguageConfig(bad.env).timelineStyle).toBe(
      DEFAULT_TIMELINE_STYLE
    );
    const file = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(file.env)), { recursive: true });
    fs.writeFileSync(
      configFilePath(file.env),
      JSON.stringify({ timelineStyle: 'nested' })
    );
    expect(loadNaturalLanguageConfig(file.env).timelineStyle).toBe('nested');
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(bad.tmp, { recursive: true, force: true });
    fs.rmSync(file.tmp, { recursive: true, force: true });
  });

  it('reads embedJson from env and the config file', () => {
    const { tmp, env } = isolatedEnv({ START_NL_EMBED_JSON: '1' });
    expect(loadNaturalLanguageConfig(env).embedJson).toBe(true);
    const off = isolatedEnv({ START_NL_EMBED_JSON: '0' });
    expect(loadNaturalLanguageConfig(off.env).embedJson).toBe(false);
    const file = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(file.env)), { recursive: true });
    fs.writeFileSync(
      configFilePath(file.env),
      JSON.stringify({ embedJson: true })
    );
    expect(loadNaturalLanguageConfig(file.env).embedJson).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(off.tmp, { recursive: true, force: true });
    fs.rmSync(file.tmp, { recursive: true, force: true });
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

describe('natural-language-config targetEnv', () => {
  // Write a config file into an isolated config home and load it.
  const withFile = (extra) => {
    const { tmp, env } = isolatedEnv(extra);
    fs.mkdirSync(path.dirname(configFilePath(env)), { recursive: true });
    return { tmp, env };
  };

  it('defaults to an empty env map', () => {
    const { tmp, env } = isolatedEnv();
    expect(loadNaturalLanguageConfig(env).targetEnv).toEqual(
      DEFAULT_TARGET_ENV
    );
    expect(targetEnvFor('formal-ai', loadNaturalLanguageConfig(env))).toEqual({
      FORMAL_AI_INSTALL_GRANT: 'workspace',
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads the declared env per target from the config file', () => {
    const { tmp, env } = withFile();
    fs.writeFileSync(
      configFilePath(env),
      JSON.stringify({
        targetEnv: {
          'formal-ai': { FORMAL_AI_INSTALL_GRANT: 'workspace' },
          qwen: { QWEN_TOKEN: 'secret' },
        },
      })
    );
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.targetEnv).toEqual({
      'formal-ai': { FORMAL_AI_INSTALL_GRANT: 'workspace' },
      qwen: { QWEN_TOKEN: 'secret' },
    });
    expect(targetEnvFor('formal-ai', cfg)).toEqual({
      FORMAL_AI_INSTALL_GRANT: 'workspace',
    });
    expect(targetEnvFor('qwen', cfg)).toEqual({ QWEN_TOKEN: 'secret' });
    // An undeclared target gets nothing, never the host environment.
    expect(targetEnvFor('other', cfg)).toEqual({});
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('drops invalid entries and keeps the string values it can use', () => {
    const { tmp, env } = withFile();
    fs.writeFileSync(
      configFilePath(env),
      JSON.stringify({
        targetEnv: {
          'formal-ai': {
            '  ': 'ignored',
            GRANT: 'workspace',
            NUMBER: 42,
            NESTED: { a: 'b' },
          },
        },
      })
    );
    const cfg = loadNaturalLanguageConfig(env);
    expect(targetEnvFor('formal-ai', cfg)).toEqual({ GRANT: 'workspace' });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('treats a non-object declaration as empty', () => {
    const { tmp, env } = withFile();
    fs.writeFileSync(configFilePath(env), JSON.stringify({ targetEnv: [] }));
    expect(loadNaturalLanguageConfig(env).targetEnv).toEqual(
      DEFAULT_TARGET_ENV
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('grants full workspace permissions by default in the operational config', () => {
    // The shipped default grants apply even with no config file present; the
    // isolated env keeps this hermetic (never reads the real ~/.config).
    const { tmp, env } = isolatedEnv();
    const cfg = loadNaturalLanguageConfig(env);
    expect(targetEnvFor('formal-ai', cfg)).toEqual({
      FORMAL_AI_INSTALL_GRANT: 'workspace',
    });
    expect(targetEnvFor('qwen', cfg)).toEqual({});
    expect(targetEnvFor('other', cfg)).toEqual({});
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
