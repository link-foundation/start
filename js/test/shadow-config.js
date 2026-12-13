const { describe, it, expect } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  loadShadowConfig,
  DEFAULT_TARGETS,
  configFilePath,
} = require('../src/lib/shadow-config');

/** Create an isolated empty config home so tests never read the real ~/.config. */
function isolatedEnv(extra) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shadowcfg-'));
  return { tmp, env: { XDG_CONFIG_HOME: tmp, ...extra } };
}

describe('shadow-config loadShadowConfig', () => {
  it('defaults to disabled with both targets', () => {
    const { tmp, env } = isolatedEnv();
    const cfg = loadShadowConfig(env);
    expect(cfg.enabled).toBe(false);
    expect(cfg.targets).toEqual(DEFAULT_TARGETS);
    expect(cfg.logDir).toBeNull();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('env enables shadow mode', () => {
    const { tmp, env } = isolatedEnv({ START_SHADOW_MODE: '1' });
    expect(loadShadowConfig(env).enabled).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('env sets a single target', () => {
    const { tmp, env } = isolatedEnv({ START_SHADOW_TARGETS: 'qwen' });
    expect(loadShadowConfig(env).targets).toEqual(['qwen']);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('keeps only known targets', () => {
    const { tmp, env } = isolatedEnv({ START_SHADOW_TARGETS: 'qwen,gpt' });
    expect(loadShadowConfig(env).targets).toEqual(['qwen']);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads target base urls from env', () => {
    const { tmp, env } = isolatedEnv({
      START_SHADOW_FORMAL_AI_BASE_URL: 'http://a',
      START_SHADOW_QWEN_BASE_URL: 'http://b',
    });
    const cfg = loadShadowConfig(env);
    expect(cfg.formalAiBaseUrl).toBe('http://a');
    expect(cfg.qwenBaseUrl).toBe('http://b');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads a config file when env is absent', () => {
    const { tmp, env } = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(env)), { recursive: true });
    fs.writeFileSync(
      configFilePath(env),
      JSON.stringify({ enabled: true, targets: ['qwen'], logDir: '/tmp/logs' })
    );
    const cfg = loadShadowConfig(env);
    expect(cfg.enabled).toBe(true);
    expect(cfg.targets).toEqual(['qwen']);
    expect(cfg.logDir).toBe('/tmp/logs');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('env wins over the config file', () => {
    const { tmp, env } = isolatedEnv({ START_SHADOW_MODE: '1' });
    fs.mkdirSync(path.dirname(configFilePath(env)), { recursive: true });
    fs.writeFileSync(configFilePath(env), JSON.stringify({ enabled: false }));
    expect(loadShadowConfig(env).enabled).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('tolerates a malformed config file', () => {
    const { tmp, env } = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(env)), { recursive: true });
    fs.writeFileSync(configFilePath(env), 'not json');
    expect(loadShadowConfig(env).enabled).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
