/**
 * Failure handler for start-command
 *
 * Handles command failures - detects repository, uploads logs, creates issues
 */

import { execFileSync } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { getTimestamp } from './isolation.js';
import { sanitizeText } from './log-sanitizer.js';
import { uploadLogPath } from './log-uploader.js';

/**
 * Handle command failure - detect repository, upload log, create issue
 * @param {object} config - Configuration object
 * @param {string} cmdName - Command name
 * @param {string} fullCommand - Full command that was executed
 * @param {number} exitCode - Exit code of the command
 * @param {string} logPath - Path to the log file
 */
async function handleFailure(config, cmdName, fullCommand, exitCode, logPath) {
  console.log('');

  // Check if auto-issue is disabled
  if (config.disableAutoIssue) {
    if (config.verbose) {
      console.log('Auto-issue creation disabled via START_DISABLE_AUTO_ISSUE');
    }
    return;
  }

  // Try to detect repository for the command
  const repoInfo = detectRepository(cmdName);

  if (!repoInfo) {
    console.log('Repository not detected - automatic issue creation skipped');
    return;
  }

  console.log(`Detected repository: ${repoInfo.url}`);

  // Check if gh CLI is available and authenticated
  if (!isGhAuthenticated()) {
    console.log(
      'GitHub CLI not authenticated - automatic issue creation skipped'
    );
    console.log('Run "gh auth login" to enable automatic issue creation');
    return;
  }

  // Try to upload log
  let logUrl = null;
  if (config.disableLogUpload) {
    if (config.verbose) {
      console.log('Log upload disabled via START_DISABLE_LOG_UPLOAD');
    }
  } else {
    logUrl = await uploadLog(logPath, { verbose: config.verbose });
    if (logUrl) {
      console.log(`Log uploaded: ${logUrl}`);
    }
  }

  // Check if we can create issues in this repository
  if (!canCreateIssue(repoInfo.owner, repoInfo.repo)) {
    console.log('Cannot create issue in repository - skipping issue creation');
    return;
  }

  // Create issue
  const issueUrl = createIssue(
    repoInfo,
    fullCommand,
    exitCode,
    logUrl,
    logPath
  );
  if (issueUrl) {
    console.log(`Issue created: ${issueUrl}`);
  }
}

function toolOutput(command, args) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

function packagePathMatch(value) {
  return Array.from(
    value.matchAll(
      /(?:^|[/\\'"\s])node_modules[/\\]((?:@[^/\\'"\s]+[/\\])?[^@/\\'"\s]+)/g
    )
  ).at(-1);
}

function installedRepository(packageDir) {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')
    );
    const { repository, bugs } = manifest;
    return (
      parseGitUrl(repository?.url ?? repository) ??
      parseGitUrl(bugs?.url ?? bugs)
    );
  } catch {
    return null;
  }
}

function registryRepository(packageName) {
  for (const manager of ['bun', 'npm']) {
    for (const field of ['repository.url', 'bugs.url']) {
      const bun = manager === 'bun';
      const args = bun
        ? ['info', packageName, field, '--json']
        : ['view', packageName, field];
      let url = toolOutput(manager, args);
      if (bun) {
        try {
          url = JSON.parse(url);
        } catch {
          continue;
        }
      }
      const repo = parseGitUrl(url);
      if (repo) {
        return repo;
      }
    }
  }
  return null;
}

function bunShimTarget(commandPath) {
  const extension = path.extname(commandPath);
  if (extension.toLowerCase() !== '.exe') {
    return null;
  }
  try {
    const sidecar = fs.openSync(
      `${commandPath.slice(0, -extension.length)}.bunx`,
      'r'
    );
    let data;
    try {
      // Bun's Windows bin linker limits its sidecar to 32,768 UTF-16 units.
      data = Buffer.alloc(65537);
      data = data.subarray(0, fs.readSync(sidecar, data));
    } finally {
      fs.closeSync(sidecar);
    }

    if (data.length < 8 || data.length % 2 !== 0) {
      return null;
    }
    // Bun's BinLinkingShim v5 stores the quoted UTF-16 path before the
    // optional shebang data, followed by its format and path flags.
    const flags = data.readUInt16LE(data.length - 2);
    if (flags >> 4 !== 2739) {
      return null;
    }
    const hasShebang = (flags & 4) !== 0;
    if (hasShebang && data.length < 18) {
      return null;
    }
    const length = hasShebang
      ? data.readUInt32LE(data.length - 10)
      : data.length - 6;
    if (
      length < 2 ||
      length % 2 !== 0 ||
      length > data.length - 6 ||
      data.readUInt32LE(length) !== 0x22
    ) {
      return null;
    }
    const target = new TextDecoder('utf-16le', { fatal: true }).decode(
      data.subarray(0, length)
    );
    const absolute = (flags & 8) !== 0;
    if (path.isAbsolute(target) !== absolute) {
      return null;
    }
    return absolute ? target : path.resolve(commandPath, '..', '..', target);
  } catch {
    return null;
  }
}

/** Detect the repository of an installed JavaScript command. */
function detectRepository(cmdName) {
  const tool = process.platform === 'win32' ? 'where' : 'which';
  const cmdPath = toolOutput(tool, [cmdName]).split(/\r?\n/, 1)[0].trim();
  if (!cmdPath) {
    return null;
  }

  try {
    const realPath = fs.realpathSync(bunShimTarget(cmdPath) ?? cmdPath);
    const installed = packagePathMatch(realPath);
    if (installed) {
      const packageDir = realPath.slice(
        0,
        installed.index + installed[0].length
      );
      return (
        installedRepository(packageDir) ??
        registryRepository(installed[1].replaceAll('\\', '/'))
      );
    }

    const shim = fs.readFileSync(cmdPath, 'utf8');
    const shimPackage = packagePathMatch(shim);
    if (shimPackage) {
      return registryRepository(shimPackage[1].replaceAll('\\', '/'));
    }
    if (shim.startsWith('#!/usr/bin/env node')) {
      return registryRepository(cmdName);
    }
    const npmRoot = toolOutput('npm', ['root', '-g']);
    const npmBin = npmRoot && path.join(path.dirname(npmRoot), 'bin');
    if (path.dirname(cmdPath) === npmBin) {
      return registryRepository(cmdName);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Parse a git URL to extract owner, repo, and normalized URL
 * @param {string} url - Git URL to parse
 * @returns {object|null} Parsed URL info or null
 */
function parseGitUrl(url) {
  if (typeof url !== 'string' || !url) {
    return null;
  }

  const match = url
    .trim()
    .match(
      /^(?:(?:git\+)?(?:https?|ssh|git):\/\/(?:git@)?|git@)?(?:www\.)?github\.com[/:]([a-z0-9-]+)\/([a-z0-9._-]+)(?:[/?#]|$)/i
    );
  if (match) {
    const owner = match[1];
    const repo = match[2].replace(/\.git$/, '');
    if (repo === '' || repo === '.' || repo === '..') {
      return null;
    }
    return {
      owner,
      repo,
      url: `https://github.com/${owner}/${repo}`,
    };
  }

  return null;
}

/**
 * Check if GitHub CLI is authenticated
 * @returns {boolean} True if authenticated
 */
function isGhAuthenticated() {
  try {
    execFileSync('gh', ['auth', 'status'], { stdio: ['pipe', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if gh-upload-log is available
 * @returns {boolean} True if available
 */
function isGhUploadLogAvailable() {
  const isWindows = process.platform === 'win32';
  try {
    const whichCmd = isWindows ? 'where' : 'which';
    execFileSync(whichCmd, ['gh-upload-log'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
}

/** Publish the failure log through the same verified stream as --upload-log. */
async function uploadLog(logPath, options = {}) {
  const result = await uploadLogPath(logPath, options);
  if (!result.success) {
    console.log(`Warning: ${result.error}`);
  }
  return result.url || null;
}

/**
 * Check if we can create an issue in a repository
 * @param {string} owner - Repository owner
 * @param {string} repo - Repository name
 * @returns {boolean} True if we can create issues
 */
function canCreateIssue(owner, repo) {
  try {
    // Check if the repository exists and we have access
    execFileSync('gh', ['repo', 'view', `${owner}/${repo}`, '--json', 'name'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Create an issue in the repository
 * @param {object} repoInfo - Repository info
 * @param {string} fullCommand - Full command that failed
 * @param {number} exitCode - Exit code
 * @param {string|null} logUrl - URL to the log or null
 * @returns {string|null} Issue URL or null
 */
function createIssue(repoInfo, fullCommand, exitCode, logUrl) {
  try {
    fullCommand = sanitizeText(fullCommand);
    const title = `Command failed with exit code ${exitCode}: ${fullCommand.substring(0, 50)}${fullCommand.length > 50 ? '...' : ''}`;

    // Get runtime information
    const runtime = typeof Bun !== 'undefined' ? 'Bun' : 'Node.js';
    const runtimeVersion =
      typeof Bun !== 'undefined' ? Bun.version : process.version;

    let body = `## Command Execution Failure Report\n\n`;
    body += `**Command:** \`${fullCommand}\`\n\n`;
    body += `**Exit Code:** ${exitCode}\n\n`;
    body += `**Timestamp:** ${getTimestamp()}\n\n`;
    body += `### System Information\n\n`;
    body += `- **Platform:** ${process.platform}\n`;
    body += `- **OS Release:** ${os.release()}\n`;
    body += `- **${runtime} Version:** ${runtimeVersion}\n`;
    body += `- **Architecture:** ${process.arch}\n\n`;

    if (logUrl) {
      body += `### Log File\n\n`;
      body += `Full log available at: ${logUrl}\n\n`;
    }

    body += `---\n`;
    body += `*This issue was automatically created by [start-command](https://github.com/link-foundation/start)*\n`;

    // execFileSync passes the title and body as argv entries, so no quoting is
    // involved: the failing command they quote reached the shell verbatim
    // before, and its newlines survived only as the two characters "\n"
    // (CodeQL js/incomplete-sanitization, issue #168).
    const result = execFileSync(
      'gh',
      [
        'issue',
        'create',
        '--repo',
        `${repoInfo.owner}/${repoInfo.repo}`,
        '--title',
        title,
        '--body',
        body,
      ],
      {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );

    // Extract issue URL from output
    const urlMatch = result.match(/https:\/\/github\.com\/[^\s]+/);
    if (urlMatch) {
      return urlMatch[0];
    }

    return null;
  } catch (err) {
    console.log(`Warning: Issue creation failed - ${err.message}`);
    return null;
  }
}

export {
  handleFailure,
  detectRepository,
  parseGitUrl,
  isGhAuthenticated,
  isGhUploadLogAvailable,
  uploadLog,
  canCreateIssue,
  createIssue,
};
