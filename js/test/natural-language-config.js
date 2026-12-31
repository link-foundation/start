import { describe, it, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  loadNaturalLanguageConfig,
  DEFAULT_TARGETS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_AGENT_TIME_BUDGET_MS,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_EXECUTION_MODE,
  DEFAULT_TIMELINE_STYLE,
  DEFAULT_EMBED_JSON,
  DEFAULT_TARGET_ENV,
  SUMMARY_FORMATS,
  DEFAULT_SUMMARY_FORMAT,
  DEFAULT_SUMMARY_SPINE,
  DEFAULT_AGENT_SYSTEM_PROMPTS,
  DEFAULT_AGENT_CONTEXT_BUDGET,
  DEFAULT_AGENT_MODELS,
  KNOWN_TARGETS,
  AGENT_COMMANDER_TOOLS,
  agentSystemPromptFor,
  agentToolFor,
  agentModelFor,
  agentModelsFor,
  parseAgentModels,
  configFilePath,
  targetEnvFor,
} from '../src/lib/natural-language-config.js';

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

  it('defaults the round cap to unlimited', () => {
    const { tmp, env } = isolatedEnv();
    expect(loadNaturalLanguageConfig(env).maxRounds).toBe(DEFAULT_MAX_ROUNDS);
    expect(DEFAULT_MAX_ROUNDS).toBe(null);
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
    fs.mkdirSync(path.dirname(configFilePath(file.env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(file.env, 'json'),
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
    fs.mkdirSync(path.dirname(configFilePath(file.env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(file.env, 'json'),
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
    fs.mkdirSync(path.dirname(configFilePath(file.env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(file.env, 'json'),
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

  it('reads the round cap from env, falling back when invalid', () => {
    const { tmp, env } = isolatedEnv({ START_NL_MAX_ROUNDS: '7' });
    expect(loadNaturalLanguageConfig(env).maxRounds).toBe(7);
    const bad = isolatedEnv({ START_NL_MAX_ROUNDS: 'not-a-number' });
    expect(loadNaturalLanguageConfig(bad.env).maxRounds).toBe(
      DEFAULT_MAX_ROUNDS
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
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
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
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({ enabled: false })
    );
    expect(loadNaturalLanguageConfig(env).enabled).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('tolerates a malformed config file', () => {
    const { tmp, env } = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(configFilePath(env, 'json'), 'not json');
    expect(loadNaturalLanguageConfig(env).enabled).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('natural-language-config targetEnv', () => {
  // Write a config file into an isolated config home and load it.
  const withFile = (extra) => {
    const { tmp, env } = isolatedEnv(extra);
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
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
      configFilePath(env, 'json'),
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
      configFilePath(env, 'json'),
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
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({ targetEnv: [] })
    );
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

describe('natural-language-config summary output', () => {
  it('defaults the summary to plain text without the spine prefix', () => {
    const { tmp, env } = isolatedEnv();
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.summaryFormat).toBe(DEFAULT_SUMMARY_FORMAT);
    expect(DEFAULT_SUMMARY_FORMAT).toBe('plain');
    expect(cfg.summarySpine).toBe(DEFAULT_SUMMARY_SPINE);
    expect(DEFAULT_SUMMARY_SPINE).toBe(false);
    expect(SUMMARY_FORMATS).toEqual(['plain', 'markdown']);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads summaryFormat and summarySpine from env', () => {
    const { tmp, env } = isolatedEnv({
      START_NL_SUMMARY_FORMAT: 'markdown',
      START_NL_SUMMARY_SPINE: '1',
    });
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.summaryFormat).toBe('markdown');
    expect(cfg.summarySpine).toBe(true);
    const bad = isolatedEnv({ START_NL_SUMMARY_FORMAT: 'chaotic' });
    expect(loadNaturalLanguageConfig(bad.env).summaryFormat).toBe(
      DEFAULT_SUMMARY_FORMAT
    );
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(bad.tmp, { recursive: true, force: true });
  });

  it('reads summaryFormat and summarySpine from the config file', () => {
    const { tmp, env } = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({ summaryFormat: 'markdown', summarySpine: true })
    );
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.summaryFormat).toBe('markdown');
    expect(cfg.summarySpine).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('env wins over the config file for the summary keys', () => {
    const { tmp, env } = isolatedEnv({ START_NL_SUMMARY_SPINE: '0' });
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({ summarySpine: true })
    );
    expect(loadNaturalLanguageConfig(env).summarySpine).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('keeps every existing config key alongside the new ones', () => {
    const { tmp, env } = isolatedEnv();
    const cfg = loadNaturalLanguageConfig(env);
    for (const key of [
      'enabled',
      'targets',
      'agentTargets',
      'logDir',
      'prDir',
      'formalAiBaseUrl',
      'qwenBaseUrl',
      'timeoutMs',
      'agentTimeBudgetMs',
      'maxRounds',
      'executionMode',
      'handoffTrace',
      'summarize',
      'timelineStyle',
      'embedJson',
      'targetEnv',
      'agentModels',
      'agentSystemPrompts',
      'summaryFormat',
      'summarySpine',
    ]) {
      expect(cfg).toHaveProperty(key);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('natural-language-config agentSystemPrompts', () => {
  it('defaults every prompt to the empty string', () => {
    const { tmp, env } = isolatedEnv();
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.agentSystemPrompts).toEqual(DEFAULT_AGENT_SYSTEM_PROMPTS);
    expect(agentSystemPromptFor('formal-ai', 'executing', cfg)).toBe('');
    expect(agentSystemPromptFor('qwen', 'summarizing', cfg)).toBe('');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads the formalAi and qwen prompts from the config file', () => {
    const { tmp, env } = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({
        agentSystemPrompts: {
          formalAi: { executing: 'exec-formal', summarizing: 'sum-formal' },
          qwen: { executing: 'exec-qwen', summarizing: 'sum-qwen' },
        },
      })
    );
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.agentSystemPrompts).toEqual({
      formalAi: { executing: 'exec-formal', summarizing: 'sum-formal' },
      qwen: { executing: 'exec-qwen', summarizing: 'sum-qwen' },
      pi: { executing: '', summarizing: '' },
    });
    expect(agentSystemPromptFor('formal-ai', 'executing', cfg)).toBe(
      'exec-formal'
    );
    expect(agentSystemPromptFor('qwen', 'summarizing', cfg)).toBe('sum-qwen');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('env overrides win over the config file per prompt', () => {
    const { tmp, env } = isolatedEnv({
      START_NL_FORMAL_AI_EXECUTING_SYSTEM_PROMPT: 'env-exec',
      START_NL_QWEN_SUMMARIZING_SYSTEM_PROMPT: 'env-sum',
    });
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({
        agentSystemPrompts: {
          formalAi: { executing: 'file-exec', summarizing: 'file-sum' },
          qwen: { executing: 'file-exec-q', summarizing: 'file-sum-q' },
        },
      })
    );
    const cfg = loadNaturalLanguageConfig(env);
    expect(agentSystemPromptFor('formal-ai', 'executing', cfg)).toBe(
      'env-exec'
    );
    expect(agentSystemPromptFor('formal-ai', 'summarizing', cfg)).toBe(
      'file-sum'
    );
    expect(agentSystemPromptFor('qwen', 'summarizing', cfg)).toBe('env-sum');
    expect(agentSystemPromptFor('qwen', 'executing', cfg)).toBe('file-exec-q');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads the pi prompts from the config file and env overrides', () => {
    const { tmp, env } = isolatedEnv({
      START_NL_PI_EXECUTING_SYSTEM_PROMPT: 'env-exec-pi',
    });
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({
        agentSystemPrompts: {
          pi: { executing: 'file-exec-pi', summarizing: 'file-sum-pi' },
        },
      })
    );
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.agentSystemPrompts.pi).toEqual({
      executing: 'env-exec-pi',
      summarizing: 'file-sum-pi',
    });
    expect(agentSystemPromptFor('pi', 'executing', cfg)).toBe('env-exec-pi');
    expect(agentSystemPromptFor('pi', 'summarizing', cfg)).toBe('file-sum-pi');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('drops non-string prompt entries back to the empty default', () => {
    const { tmp, env } = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({
        agentSystemPrompts: {
          formalAi: { executing: 42, summarizing: 'kept' },
          qwen: 'nonsense',
        },
      })
    );
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.agentSystemPrompts).toEqual({
      formalAi: { executing: '', summarizing: 'kept' },
      qwen: { executing: '', summarizing: '' },
      pi: { executing: '', summarizing: '' },
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('agentSystemPromptFor returns empty for an unknown target role', () => {
    const { tmp, env } = isolatedEnv();
    const cfg = loadNaturalLanguageConfig(env);
    expect(agentSystemPromptFor('formal-ai', 'unknown', cfg)).toBe('');
    expect(agentSystemPromptFor('other', 'executing', cfg)).toBe('');
    expect(agentSystemPromptFor('formal-ai', 'executing', {})).toBe('');
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('natural-language-config agentModels and agent tools', () => {
  it('maps every known target to its agent-commander tool', () => {
    expect(KNOWN_TARGETS).toEqual(['formal-ai', 'qwen', 'pi']);
    expect(AGENT_COMMANDER_TOOLS).toEqual({
      'formal-ai': 'opencode',
      qwen: 'opencode',
      pi: 'pi',
    });
    expect(agentToolFor('formal-ai')).toBe('opencode');
    expect(agentToolFor('qwen')).toBe('opencode');
    expect(agentToolFor('pi')).toBe('pi');
    // Unknown targets keep the historical opencode tool.
    expect(agentToolFor('other')).toBe('opencode');
  });

  it('defaults agentModels to empty so targets dispatch by name', () => {
    const { tmp, env } = isolatedEnv();
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.agentModels).toEqual(DEFAULT_AGENT_MODELS);
    expect(agentModelFor('pi', cfg)).toBeNull();
    expect(agentModelFor('formal-ai', cfg)).toBeNull();
    expect(agentModelFor('qwen', cfg)).toBeNull();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads a single pattern and a provider map from the config file', () => {
    const { tmp, env } = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({
        agentModels: {
          pi: {
            'formal-ai': 'formal-ai/formal-ai:high',
            qwen: 'qwen/qwen4-35b-a3b-gsq-rco-iq3_xxs:high',
          },
          'formal-ai': 'strata/qwen',
        },
      })
    );
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.agentModels).toEqual({
      pi: {
        'formal-ai': 'formal-ai/formal-ai:high',
        qwen: 'qwen/qwen4-35b-a3b-gsq-rco-iq3_xxs:high',
      },
      'formal-ai': 'strata/qwen',
    });
    // A provider map dispatches its first declared pattern through
    // agentModelFor, and every declared pattern through agentModelsFor.
    expect(agentModelFor('pi', cfg)).toBe('formal-ai/formal-ai:high');
    expect(agentModelsFor('pi', cfg)).toEqual([
      'formal-ai/formal-ai:high',
      'qwen/qwen4-35b-a3b-gsq-rco-iq3_xxs:high',
    ]);
    expect(agentModelFor('formal-ai', cfg)).toBe('strata/qwen');
    expect(agentModelsFor('formal-ai', cfg)).toEqual(['strata/qwen']);
    expect(agentModelFor('qwen', cfg)).toBeNull();
    expect(agentModelsFor('qwen', cfg)).toEqual([]);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('drops unknown targets and empty or invalid entries', () => {
    expect(
      parseAgentModels({
        other: 'x',
        'formal-ai': 42,
        qwen: '   ',
        pi: { '': 'x', qwen: 7, formalAi: 'ok' },
      })
    ).toEqual({
      pi: { formalAi: 'ok' },
    });
    expect(parseAgentModels(undefined)).toEqual({});
    expect(parseAgentModels(null)).toEqual({});
    expect(parseAgentModels([])).toEqual({});
    expect(parseAgentModels('nonsense')).toEqual({});
  });

  it('agentModelFor tolerates a missing or malformed declaration', () => {
    expect(agentModelFor('pi', {})).toBeNull();
    expect(agentModelFor('pi', { agentModels: null })).toBeNull();
    expect(agentModelFor('pi', { agentModels: [] })).toBeNull();
    expect(agentModelFor('pi', { agentModels: { pi: '' } })).toBeNull();
    expect(agentModelFor('pi', { agentModels: { pi: [] } })).toBeNull();
  });

  it('agentModelsFor yields a single pattern as a one-element array', () => {
    expect(
      agentModelsFor('formal-ai', {
        agentModels: { 'formal-ai': 'strata/qwen' },
      })
    ).toEqual(['strata/qwen']);
    expect(
      agentModelsFor('pi', { agentModels: { pi: 'qwen/qwen4:high' } })
    ).toEqual(['qwen/qwen4:high']);
  });

  it('agentModelsFor yields the filtered entries of an array declaration', () => {
    expect(
      agentModelsFor('pi', {
        agentModels: {
          pi: [
            'formal-ai/formal-ai:high',
            '',
            42,
            null,
            'qwen/qwen4-35b-a3b-gsq-rco-iq3_xxs:high',
          ],
        },
      })
    ).toEqual([
      'formal-ai/formal-ai:high',
      'qwen/qwen4-35b-a3b-gsq-rco-iq3_xxs:high',
    ]);
    expect(agentModelsFor('pi', { agentModels: { pi: [] } })).toEqual([]);
    expect(agentModelsFor('pi', { agentModels: { pi: ['', 7] } })).toEqual([]);
  });

  it('agentModelsFor yields map values in declaration order', () => {
    expect(
      agentModelsFor('pi', {
        agentModels: {
          pi: {
            formalAi: 'formal-ai/formal-ai:high',
            qwen: 'qwen/qwen4-35b-a3b-gsq-rco-iq3_xxs:high',
          },
        },
      })
    ).toEqual([
      'formal-ai/formal-ai:high',
      'qwen/qwen4-35b-a3b-gsq-rco-iq3_xxs:high',
    ]);
    // Non-string and empty entries are filtered out of the map values.
    expect(
      agentModelsFor('pi', { agentModels: { pi: { a: '', b: 5, c: 'ok' } } })
    ).toEqual(['ok']);
  });

  it('agentModelsFor yields nothing for an undeclared or malformed target', () => {
    expect(agentModelsFor('pi', {})).toEqual([]);
    expect(agentModelsFor('pi', { agentModels: null })).toEqual([]);
    expect(agentModelsFor('pi', { agentModels: [] })).toEqual([]);
    expect(agentModelsFor('pi', { agentModels: { pi: '' } })).toEqual([]);
    expect(agentModelsFor('pi', { agentModels: { pi: 42 } })).toEqual([]);
    expect(agentModelsFor('other', { agentModels: { pi: 'x' } })).toEqual([]);
  });
});

describe('natural-language-config agentContextBudget', () => {
  it('defaults to a budget comfortably under a typical context window', () => {
    const { tmp, env } = isolatedEnv();
    expect(DEFAULT_AGENT_CONTEXT_BUDGET).toBe(240000);
    expect(loadNaturalLanguageConfig(env).agentContextBudget).toBe(
      DEFAULT_AGENT_CONTEXT_BUDGET
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads the budget from the environment', () => {
    const { tmp, env } = isolatedEnv({ START_NL_AGENT_CONTEXT_BUDGET: '5000' });
    expect(loadNaturalLanguageConfig(env).agentContextBudget).toBe(5000);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads the budget from the config file', () => {
    const { tmp, env } = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({ agentContextBudget: 8000 })
    );
    expect(loadNaturalLanguageConfig(env).agentContextBudget).toBe(8000);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('lets the environment win and falls back on invalid values', () => {
    const { tmp, env } = isolatedEnv({
      START_NL_AGENT_CONTEXT_BUDGET: 'not-a-number',
    });
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({ agentContextBudget: 8000 })
    );
    // An invalid environment value falls back to the config file.
    expect(loadNaturalLanguageConfig(env).agentContextBudget).toBe(8000);
    fs.rmSync(tmp, { recursive: true, force: true });
    const override = isolatedEnv({ START_NL_AGENT_CONTEXT_BUDGET: '5000' });
    fs.mkdirSync(path.dirname(configFilePath(override.env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(override.env, 'json'),
      JSON.stringify({ agentContextBudget: 8000 })
    );
    expect(loadNaturalLanguageConfig(override.env).agentContextBudget).toBe(
      5000
    );
    fs.rmSync(override.tmp, { recursive: true, force: true });
    const bare = isolatedEnv({ START_NL_AGENT_CONTEXT_BUDGET: '0' });
    expect(loadNaturalLanguageConfig(bare.env).agentContextBudget).toBe(
      DEFAULT_AGENT_CONTEXT_BUDGET
    );
    fs.rmSync(bare.tmp, { recursive: true, force: true });
  });
});

describe('natural-language.lino', () => {
  it('prefers indented settings over JSON and allows per-key overrides', () => {
    const { tmp, env } = isolatedEnv();
    const file = configFilePath(env);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        path.join(path.dirname(file), 'natural-language.json'),
        '{"enabled":false}'
      );
      fs.writeFileSync(
        file,
        `natural-language:
  enabled true
  targets:
    formal-ai
    qwen
  agentTargets:
    qwen
  agentCommander "wrapper path"
  agentCommanderProtocol stdin
  agentCleanup false
  agentHistoryBytes 777
  agentMaxOutputBytes 888
  targetEnv:
    formal-ai:
      ACCESS "read only"
  agentSystemPrompts:
    qwen:
      executing "List files"
`
      );
      const settings = loadNaturalLanguageConfig(env);
      expect(settings).toMatchObject({
        enabled: true,
        targets: ['formal-ai', 'qwen'],
        agentTargets: ['qwen'],
        agentCommander: 'wrapper path',
        agentCommanderProtocol: 'stdin',
        agentCleanup: false,
        agentHistoryBytes: 777,
        agentMaxOutputBytes: 888,
      });
      expect(targetEnvFor('formal-ai', settings)).toEqual({
        ACCESS: 'read only',
      });
      expect(agentSystemPromptFor('qwen', 'executing', settings)).toBe(
        'List files'
      );
      expect(
        loadNaturalLanguageConfig({
          ...env,
          START_NL_TARGETS: 'qwen formal-ai',
          START_NL_AGENT_COMMANDER: 'another',
          START_NL_AGENT_COMMANDER_PROTOCOL: 'native',
          START_NL_AGENT_CLEANUP: 'yes',
          START_NL_AGENT_HISTORY_BYTES: '999',
          START_NL_AGENT_MAX_OUTPUT_BYTES: '222',
        })
      ).toMatchObject({
        targets: ['qwen', 'formal-ai'],
        agentCommander: 'another',
        agentCommanderProtocol: 'native',
        agentCleanup: true,
        agentHistoryBytes: 999,
        agentMaxOutputBytes: 222,
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
  it('does not activate a fallback file when the primary configuration is malformed', () => {
    const { tmp, env } = isolatedEnv();
    try {
      const file = configFilePath(env);
      expect(path.basename(file)).toBe('natural-language.lino');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        path.join(path.dirname(file), 'natural-language.json'),
        '{"enabled":true}'
      );
      fs.writeFileSync(
        file,
        'natural-language:\n  enabled false\n  enabled true\n'
      );
      expect(loadNaturalLanguageConfig(env)).toMatchObject({
        enabled: false,
        agentCleanup: true,
        agentCommanderProtocol: 'auto',
        agentHistoryBytes: 33554432,
        agentMaxOutputBytes: 33554432,
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
