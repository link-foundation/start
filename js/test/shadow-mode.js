const { describe, it, expect } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  slugifyRequest,
  promptFolderName,
  promptMarkdown,
  resolveTaskDir,
  runShadowMode,
  MAX_NAME_LENGTH,
  LONG_NAME_MARKER,
} = require('../src/lib/shadow-mode');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-'));
}

describe('shadow-mode slugifyRequest', () => {
  it('turns a task into a kebab-case folder name', () => {
    expect(slugifyRequest('list me files')).toBe('list-me-files');
  });

  it('lowercases and collapses separator runs', () => {
    expect(slugifyRequest('  Clean   UP /tmp  ')).toBe('clean-up-tmp');
  });

  it('keeps short names as-is (no marker)', () => {
    expect(slugifyRequest('ls')).toBe('ls');
    expect(slugifyRequest('a')).toBe('a');
    expect(slugifyRequest('hi')).toBe('hi');
  });

  it('falls back to task for an empty slug', () => {
    expect(slugifyRequest('!!!')).toBe('task');
    expect(slugifyRequest('')).toBe('task');
  });

  it('keeps names under the limit unchanged', () => {
    const slug = slugifyRequest('clean up the temporary build artifacts');
    expect(slug.length).toBeLessThanOrEqual(MAX_NAME_LENGTH);
    expect(slug).not.toContain(LONG_NAME_MARKER);
  });

  it('omits middle words with -_- only over the filename limit', () => {
    const longTask = `super long task ${'word '.repeat(60)}must go to`;
    const slug = slugifyRequest(longTask);
    expect(slug.length).toBeLessThanOrEqual(MAX_NAME_LENGTH);
    expect(slug).toContain(LONG_NAME_MARKER);
    expect(slug.startsWith('super-long-task')).toBe(true);
    expect(slug.endsWith('must-go-to')).toBe(true);
  });
});

describe('shadow-mode promptFolderName', () => {
  it('returns base when free', () => {
    expect(promptFolderName('list-me-files', () => false)).toBe(
      'list-me-files'
    );
  });

  it('appends -2, -3 when taken', () => {
    const taken = new Set(['list-me-files', 'list-me-files-2']);
    expect(promptFolderName('list-me-files', (n) => taken.has(n))).toBe(
      'list-me-files-3'
    );
  });
});

describe('shadow-mode promptMarkdown', () => {
  it('records the request as a fenced block', () => {
    const md = promptMarkdown('list me files');
    expect(md).toContain('# list me files');
    expect(md).toContain('```text');
    expect(md).toContain('list me files');
  });
});

describe('shadow-mode resolveTaskDir', () => {
  it('reports a fresh dir when the prompt is new', () => {
    const tmp = tempDir();
    const r = resolveTaskDir(tmp, 'list me files');
    expect(r.name).toBe('list-me-files');
    expect(r.reused).toBe(false);
    expect(fs.existsSync(path.join(r.dir, 'prompt.md'))).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reuses the folder for the same prompt', () => {
    const tmp = tempDir();
    const first = resolveTaskDir(tmp, 'list me files');
    fs.mkdirSync(first.dir, { recursive: true });
    fs.writeFileSync(
      path.join(first.dir, 'prompt.md'),
      promptMarkdown('list me files')
    );
    const second = resolveTaskDir(tmp, 'list me files');
    expect(second.reused).toBe(true);
    expect(second.name).toBe('list-me-files');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('gives a numbered name to a different prompt with the same slug', () => {
    const tmp = tempDir();
    const first = resolveTaskDir(tmp, 'list me files');
    fs.mkdirSync(first.dir, { recursive: true });
    fs.writeFileSync(
      path.join(first.dir, 'prompt.md'),
      promptMarkdown('list me files')
    );
    const second = resolveTaskDir(tmp, 'list me! files');
    expect(second.reused).toBe(false);
    expect(second.name).toBe('list-me-files-2');
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('shadow-mode runShadowMode', () => {
  it('records a per-task folder with prompt.md and target log subfolders', async () => {
    const tmp = tempDir();
    const config = {
      enabled: true,
      targets: ['formal-ai', 'qwen'],
      logDir: tmp,
      prDir: null,
      formalAiBaseUrl: null,
      qwenBaseUrl: null,
    };
    const summary = await runShadowMode({ request: 'list me files', config });
    expect(summary.taskName).toBe('list-me-files');
    expect(summary.reused).toBe(false);
    expect(fs.existsSync(path.join(summary.taskDir, 'prompt.md'))).toBe(true);
    expect(summary.results).toHaveLength(2);
    expect(fs.existsSync(path.join(summary.taskDir, 'formal-ai'))).toBe(true);
    expect(fs.existsSync(path.join(summary.taskDir, 'qwen'))).toBe(true);
    for (const r of summary.results) {
      expect(fs.existsSync(r.logPath)).toBe(true);
      expect(r.error).toBe('endpoint not configured');
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reuses the folder and accumulates logs for the same task', async () => {
    const tmp = tempDir();
    const config = {
      enabled: true,
      targets: ['qwen'],
      logDir: tmp,
      formalAiBaseUrl: null,
      qwenBaseUrl: null,
    };
    const first = await runShadowMode({ request: 'list me files', config });
    const second = await runShadowMode({ request: 'list me files', config });
    expect(second.reused).toBe(true);
    expect(second.taskDir).toBe(first.taskDir);
    const qwenLogs = fs.readdirSync(path.join(second.taskDir, 'qwen'));
    expect(qwenLogs.length).toBeGreaterThanOrEqual(1);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
