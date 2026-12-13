import { describe, it, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadShadowConfig,
  DEFAULT_TARGETS,
  configFilePath,
} from '../src/lib/shadow-config.js';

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
      'shadow:\n  # only mirror to Qwen\n  enabled true\n  targets:\n    "qwen"\n  logDir "receipts #1" # retained hash'
    );
    const cfg = loadShadowConfig(env);
    expect(cfg.enabled).toBe(true);
    expect(cfg.targets).toEqual(['qwen']);
    expect(cfg.logDir).toBe('receipts #1');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('env wins over the config file', () => {
    const { tmp, env } = isolatedEnv({ START_SHADOW_MODE: '1' });
    fs.mkdirSync(path.dirname(configFilePath(env)), { recursive: true });
    fs.writeFileSync(configFilePath(env), 'shadow:\n  enabled false\n');
    expect(loadShadowConfig(env).enabled).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('rejects JSON, malformed documents and duplicate keys without exposing values', () => {
    const { tmp, env } = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(env)), { recursive: true });
    const diagnostics = [];
    for (const file of [
      '{"enabled":true}',
      'shadow:\n  enabled true unexpected\n',
      'shadow:\n  enabled false\n  enabled true\n  logDir "private value"\n',
    ]) {
      fs.writeFileSync(configFilePath(env), file);
      expect(
        loadShadowConfig(env, (message) => diagnostics.push(message)).enabled
      ).toBe(false);
    }
    expect(diagnostics).toHaveLength(3);
    expect(diagnostics.join(' ')).not.toContain('private value');
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
