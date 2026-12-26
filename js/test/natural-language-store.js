import { describe, it, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  accumulateTaskFolder,
  claimTaskDir,
  promptMarkdown,
} from '../src/lib/natural-language-store.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nl-store-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe('natural-language-store accumulateTaskFolder', () => {
  it('copies prompt, agent logs, run record and summary artifacts', () => {
    const root = tempDir();
    const logDir = path.join(root, 'logs');
    const datasetDir = path.join(root, 'dataset');
    const request = 'list me files';
    // A finished local task folder: the prompt, one agent log subfolder, the
    // CLI-output log, the run record and the summary convergence marker.
    const { dir: taskDir } = claimTaskDir(logDir, request);
    const stamp = '2024-01-01T00-00-00-000Z';
    fs.mkdirSync(path.join(taskDir, 'qwen'), { recursive: true });
    const agentLog = path.join(taskDir, 'qwen', `${stamp}.log`);
    fs.writeFileSync(agentLog, '=== agent log ===\n');
    const cliOutput = path.join(taskDir, `${stamp}.cli-output.log`);
    fs.writeFileSync(cliOutput, 'cli output\n');
    const runRecord = path.join(taskDir, `${stamp}.run-record.txt`);
    fs.writeFileSync(runRecord, 'run record\n');
    const summary = path.join(taskDir, `${stamp}.summary-convergence.json`);
    fs.writeFileSync(summary, '{"converged": true}\n');

    fs.writeFileSync(path.join(taskDir, 'notes.md'), 'private');
    fs.writeFileSync(path.join(taskDir, 'qwen', 'old.log'), 'prior run');
    const datasetTaskDir = accumulateTaskFolder(
      datasetDir,
      taskDir,
      request,
      stamp
    );

    try {
      // The dataset folder is a distinct claim beside the local task folder.
      expect(datasetTaskDir).not.toBe(taskDir);
      expect(path.dirname(datasetTaskDir)).toBe(datasetDir);
      // The prompt is published once by the dataset claim.
      expect(
        fs.readFileSync(path.join(datasetTaskDir, 'prompt.md'), 'utf8')
      ).toBe(promptMarkdown(request));
      expect(fs.existsSync(path.join(datasetTaskDir, 'notes.md'))).toBe(false);
      expect(fs.existsSync(path.join(datasetTaskDir, 'qwen', 'old.log'))).toBe(
        false
      );
      expect(
        fs.readFileSync(
          path.join(datasetTaskDir, 'qwen', `${stamp}.log`),
          'utf8'
        )
      ).toBe('=== agent log ===\n');
      // The run record and summary artifacts land beside them.
      expect(
        fs.readFileSync(
          path.join(datasetTaskDir, path.basename(cliOutput)),
          'utf8'
        )
      ).toBe('cli output\n');
      expect(
        fs.readFileSync(
          path.join(datasetTaskDir, path.basename(runRecord)),
          'utf8'
        )
      ).toBe('run record\n');
      expect(
        fs.readFileSync(
          path.join(datasetTaskDir, path.basename(summary)),
          'utf8'
        )
      ).toBe('{"converged": true}\n');
      // The local task folder keeps its own working copy.
      expect(fs.existsSync(agentLog)).toBe(true);
      expect(fs.existsSync(runRecord)).toBe(true);
      expect(fs.existsSync(summary)).toBe(true);
    } finally {
      cleanup(root);
    }
  });
});

it('reserves room for suffixes even on a full length slug and skips non-directories', () => {
  const root = tempDir();
  try {
    const slug = 'a'.repeat(255);
    fs.writeFileSync(path.join(root, 'x'), 'unrelated');
    expect(claimTaskDir(root, 'x').name).toBe('x-2');
    expect(claimTaskDir(root, slug).name).toBe(slug);
    const second = claimTaskDir(root, slug + '!');
    expect(second.name).toBe('a'.repeat(253) + '-2');
    expect(claimTaskDir(root, slug + '!').reused).toBe(true);
  } finally {
    cleanup(root);
  }
});
