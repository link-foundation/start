/**
 * Task-folder storage for natural-language mode (issue #284).
 *
 * The log/prompt layout lives here so the client module stays within the line
 * budget: one collection folder holds one folder per task named from the task
 * itself, each holding the prompt as Markdown and a log subfolder per target.
 * Writing is publish-once (link from a temporary file) so a task folder is
 * claimed by exactly one process and never overwritten.
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const { slugifyRequest } = require('./natural-language-config');

/**
 * Current timestamp in the start log format.
 * @returns {string}
 */
function timestamp() {
  return new Date().toISOString().replace('T', ' ').substring(0, 23);
}

/**
 * Filesystem-safe timestamp used in log file names.
 * @returns {string}
 */
function fileStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * Resolve the single collection folder natural-language logs are written to.
 * @param {object} config - Natural-language configuration
 * @param {string} cwd - Working directory
 * @returns {string}
 */
function resolveLogDir(config, cwd) {
  if (config.prDir && (!config.logDir || !path.isAbsolute(config.logDir))) {
    return config.logDir
      ? path.join(config.prDir, config.logDir)
      : config.prDir;
  }
  return config.logDir || path.join(cwd, '.start-nl');
}

/**
 * Return a free folder name: base when free, else base-2, base-3, ...
 * @param {string} base - Desired folder name
 * @param {Function} isTaken - Predicate reporting whether a name is taken
 * @returns {string}
 */
function promptFolderName(base, isTaken) {
  let name = base;
  let n = 2;
  while (isTaken(name)) {
    name = `${base}-${n}`;
    n += 1;
  }
  return name;
}

/**
 * The prompt recorded as Markdown inside the task folder.
 * @param {string} request - Task text
 * @returns {string}
 */
function promptMarkdown(request) {
  return `# ${request}\n\n\`\`\`text\n${request}\n\`\`\`\n`;
}

/**
 * The task folder for a request: its slug folder when no prompt is claimed yet,
 * or a suffixed one, or the existing folder when the same prompt was already
 * recorded there (reused).
 * @param {string} logDir - Collection folder
 * @param {string} request - Task text
 * @returns {{dir: string, name: string, reused: boolean}}
 */
function resolveTaskDir(logDir, request) {
  const base = slugifyRequest(request);
  const markdown = promptMarkdown(request);
  let name = base;
  let n = 2;
  for (;;) {
    const dir = path.join(logDir, name);
    const promptFile = path.join(dir, 'prompt.md');
    try {
      const prompt = fs.lstatSync(promptFile, { throwIfNoEntry: false });
      if (!prompt) {
        return { dir, name, reused: false };
      }
      if (prompt.isFile() && fs.readFileSync(promptFile, 'utf8') === markdown) {
        return { dir, name, reused: true };
      }
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
      // Only a collision at this candidate can be resolved with a suffix.
      fs.lstatSync(dir);
    }
    name = `${base}-${n}`;
    n += 1;
  }
}

/**
 * Publish a file atomically without replacing an existing one.
 * @param {string} destination - File path to publish
 * @param {string} text - File contents
 * @returns {void}
 */
function publishNewFile(destination, text) {
  const temporary = path.join(
    path.dirname(destination),
    `.${randomUUID()}.tmp`
  );
  const fd = fs.openSync(temporary, 'wx');
  try {
    try {
      fs.writeFileSync(fd, text);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(temporary, destination);
  } finally {
    fs.unlinkSync(temporary);
  }
}

/**
 * Claim the task folder for a request, publishing its prompt once. A concurrent
 * claim at the same candidate resolves to a suffixed folder instead of failing.
 * @param {string} logDir - Collection folder
 * @param {string} request - Task text
 * @returns {{dir: string, name: string, reused: boolean}}
 */
function claimTaskDir(logDir, request) {
  for (;;) {
    const task = resolveTaskDir(logDir, request);
    if (task.reused) {
      return task;
    }
    fs.mkdirSync(task.dir, { recursive: true });
    try {
      publishNewFile(path.join(task.dir, 'prompt.md'), promptMarkdown(request));
      return task;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    }
  }
}

module.exports = {
  claimTaskDir,
  fileStamp,
  promptFolderName,
  promptMarkdown,
  publishNewFile,
  resolveLogDir,
  resolveTaskDir,
  timestamp,
};
