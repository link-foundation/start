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

const { renderAgentTranscript } = require('./natural-language-console');

// The indent applied to every line of a section's content, so a log reads as
// a hierarchy of labels and indented content instead of one flat column.
const SECTION_INDENT = '  ';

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
 * Indent every line of a text block so it reads as content under its section
 * label instead of a flat column.
 * @param {string} text - The section content (multi-line allowed)
 * @returns {string[]} The indented lines
 */
function indentedBlock(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => `${SECTION_INDENT}${line}`);
}

/**
 * Build the per-target log text, laid out for a human reader. The order of
 * sections is fixed so the sequence of events can be recovered later: system
 * messages written once at the very top (the handoff trace and any seeded cue),
 * then every prompt sent to the target, then the agentic transcript - every
 * request, every thinking / reasoning block the model returned (reasoning_content
 * is never lost), every speech, and every executed command with its output and
 * exit status - then the final speech, the final thinking block, and the finish
 * stamp. Every section's content is indented under its label, and the raw
 * receipt body is parked in one labeled appendix at the end instead of being
 * dumped inline, so nothing recorded is lost.
 * @param {object} log - Log inputs
 * @param {object} log.receipt - {ok, status, error, body}
 * @param {object|null} log.agent - {rounds, executed, systemMessages, finalReasoning, progress} or null
 * @param {string} log.startedAt - Session start timestamp
 * @param {string} log.taskName - Task folder name
 * @param {string} log.request - The task text
 * @param {string|null} log.baseUrl - Target endpoint URL (or null)
 * @returns {string} The full log text
 */
function agentLog({ receipt, agent, startedAt, taskName, request, baseUrl }) {
  const systemMessages = agent?.systemMessages ?? [];
  const lines = [
    '=== Start Command Natural Language Log ===',
    `Timestamp: ${startedAt}`,
    `Task: ${taskName}`,
    `Target: ${receipt.target}`,
    `Endpoint: ${baseUrl || '(not configured)'}`,
  ];
  // System messages: written once, at the top of the log, before the prompts.
  for (const message of systemMessages) {
    lines.push('', '=== System message ===', ...indentedBlock(message.content));
  }
  // Prompts: the task text is the primary prompt; the transcript below carries
  // every continuation and follow-up prompt sent to the target.
  lines.push(
    '',
    '=== Prompts ===',
    `${SECTION_INDENT}Request: ${request}`,
    '='.repeat(50),
    ''
  );

  lines.push(
    receipt.error
      ? `${SECTION_INDENT}Error: ${receipt.error}`
      : `${SECTION_INDENT}Status: ${receipt.status}`
  );
  if (agent) {
    // The full agentic transcript: prompts, thinking, speech, commands with
    // output and exit status.
    lines.push(...renderAgentTranscript(agent));
    // The final speech, recorded even when the last round drew nothing else.
    if (agent.progress?.speech) {
      lines.push(
        '',
        '=== Final speech ===',
        ...indentedBlock(agent.progress.speech)
      );
    }
    // The final round's thinking, when the model provided any.
    if (agent.finalReasoning) {
      lines.push(
        '',
        '=== Thinking ===',
        ...indentedBlock(agent.finalReasoning)
      );
    }
  }
  // The raw receipt body is kept verbatim, in the appendix at the very end.
  if (receipt.body) {
    lines.push(
      '',
      '=== Raw receipt body (appendix) ===',
      ...indentedBlock(receipt.body)
    );
  }
  lines.push('', '='.repeat(50), `Finished: ${timestamp()}`);
  return lines.join('\n');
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
  agentLog,
  claimTaskDir,
  fileStamp,
  promptFolderName,
  promptMarkdown,
  publishNewFile,
  resolveLogDir,
  resolveTaskDir,
  timestamp,
};
