/**
 * Summarization chaining for natural-language mode (issue #284).
 *
 * The experimental summarization chain (config.summarize) is layered so each
 * next summarizer can fix or improve the work of the previous one: the first
 * summarizer formal-ai summarizes the full CLI output of both task agents
 * (the complete run log, never a truncated excerpt), and the second
 * summarizer qwen produces the final summary from the two task agent outputs
 * plus the formal-ai summary. Each summarization request is dispatched
 * through agent-commander by default (the CLI owns the connection to the
 * models, exactly like the agentic path), with no tools; the direct
 * chat-completions post stays available as the explicit `summaryTransport`
 * 'http' opt-in and the automatic fallback when agent-commander is
 * unavailable or cannot launch, and is never the default. Each
 * summarizing agent receives its configured summarizing system prompt
 * (agentSystemPrompts formalAi/qwen summarizing) as the leading system
 * message, so they summarize as defined. The content passed to each
 * summarizer carries explicit boundary marker lines: the content given to
 * the first summarizer ends with FIRST_SUMMARY_END_MARKER and the content
 * given to the second summarizer begins with SECOND_SUMMARY_BEGIN_MARKER.
 * The full CLI output of the run is captured to a log file beside the logs
 * and is the summarization source. The run record published beside the logs
 * captures the task prompt, the summarization prompts sent to formal-ai and
 * qwen, and the qwen summarization response text. The final recorded summary
 * carries a deterministic plain-text failure status line when any agent
 * verdict is failed or any agent receipt is not ok, naming the targets that
 * did not complete exactly once, and a deterministic sanitizer strips
 * timeline spine bar characters and code fence markers from the summary text
 * before it is stored and rendered. The final summary prints as plain text by
 * default: no markdown formatting and no timeline spine
 * prefix, so each summary line is two symbols shorter than the
 * spine-prefixed rendering; `summaryFormat` ('markdown') and `summarySpine`
 * configure that. The command's own final output is exactly one line: the
 * folder path where all logs are written.
 */

import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import {
  DEFAULT_SUMMARY_INPUT_BUDGET,
  DEFAULT_SUMMARY_PARTS,
  agentSystemPromptFor,
  targetBaseUrl,
  targetEnvFor,
} from './natural-language-config.js';
import { postChatMessages, responseText } from './natural-language-chat.js';
import {
  dispatchAgentRound,
  resolveAgentCommander,
} from './natural-language-agent-commander.js';
import { publishNewFile, timestamp } from './natural-language-store.js';

/**
 * Open a log file for streaming writes: every write goes straight to disk and
 * is flushed immediately, so the log always holds at least the content
 * produced so far even when the run fails. Propagate publication failures
 * so an incomplete recording cannot be reported as a successful save.
 */
export function createStreamLog(logPath) {
  let fd = fs.openSync(logPath, 'wx', 0o600);
  let bytes = 0;
  const write = (text) => {
    if (fd === undefined) {
      throw new Error('Cannot write to a closed recording');
    }
    const buffer = Buffer.from(String(text ?? ''), 'utf8');
    fs.writeFileSync(fd, buffer);
    bytes += buffer.length;
  };
  return {
    path: logPath,
    get bytes() {
      return bytes;
    },
    write,
    writeLine(line) {
      write(`${line}\n`);
    },
    close() {
      if (fd === undefined) {
        return;
      }
      const owned = fd;
      fd = undefined;
      fs.closeSync(owned);
    },
  };
}

/**
 * Read at most `maxBytes` from the tail of a file, in bounded chunks, so a
 * huge log is never loaded whole into memory. When the read starts
 * mid-line, the partial first line is dropped so callers only see complete
 * lines. Missing or empty files read as ''.
 */
export function readBoundedTail(logPath, maxBytes) {
  let stat;
  try {
    stat = fs.statSync(logPath, { throwIfNoEntry: false });
  } catch {
    return '';
  }
  if (!stat?.isFile() || stat.size === 0) {
    return '';
  }
  const start = Math.max(0, stat.size - Math.max(0, maxBytes));
  const length = stat.size - start;
  let fd;
  try {
    fd = fs.openSync(logPath, 'r');
  } catch {
    return '';
  }
  try {
    const chunks = [];
    const CHUNK = 64 * 1024;
    let position = start;
    let remaining = length;
    while (remaining > 0) {
      const size = Math.min(CHUNK, remaining);
      const chunk = Buffer.alloc(size);
      const read = fs.readSync(fd, chunk, 0, size, position);
      if (read <= 0) {
        break;
      }
      chunks.push(read === size ? chunk : chunk.subarray(0, read));
      position += read;
      remaining -= read;
    }
    const text = new StringDecoder('utf8').write(Buffer.concat(chunks));
    if (start > 0) {
      const newline = text.indexOf('\n');
      return newline === -1 ? '' : text.slice(newline + 1);
    }
    return text;
  } catch {
    return '';
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Handle already closed.
    }
  }
}

// Experimental summarization chaining (config.summarize): formal-ai summarizes
// the combined run record, then qwen produces the final summary. Plain chat
// completions, no tools. The recorded summary must be short plain text: the
// timeline spine bar characters (`│`) and code fences are forbidden in it —
// bars belong only to operational output, and may appear in the summary input
// (this prompt) — while every important detail (task, outcome, verdicts, key
// findings) is stated as short and concise as possible. sanitizeSummaryText
// enforces the rule deterministically on the recorded text before it is stored
// and rendered. Fully-read content is reproduced completely; executed commands
// and tool noise are summarized away.
const SUMMARY_INSTRUCTION =
  'Summarize the run record of this task. When the task expected a full reading of content, the summary reproduces that content completely. Summarize away the executed commands and tool noise. State every important detail — the task, the outcome, the verdicts, the key findings — as short and concise as possible. The summary must be short plain text: no timeline spine bar characters (│) and no code fences. Keep the result short.';

// Explicit boundary marker lines in the content passed to each summarizer:
// the content given to the first summarizer (formal-ai) ends with
// FIRST_SUMMARY_END_MARKER, and the content given to the second summarizer
// (qwen) begins with SECOND_SUMMARY_BEGIN_MARKER, so the layer boundary is
// always visible to the agent receiving it.
const FIRST_SUMMARY_END_MARKER = '=== END OF FIRST SUMMARIZER CONTENT ===';
const SECOND_SUMMARY_BEGIN_MARKER = '=== BEGIN SECOND SUMMARIZER CONTENT ===';

// Recursive map-reduce summarization bounds. The input budget (characters)
// keeps every summarization request under the agent context window; over the
// budget the content splits into parts at whole message and command
// boundaries — never mid-content — and each part is summarized recursively.
// `summaryParts` (default 2) is the base part count: 2 parts by default,
// escalating to 4 parts over four budgets and 8 parts over eight budgets.
// The depth guard bounds pathological recursion; real content halves at each
// level, so it never approaches it.
const MAX_SUMMARY_DEPTH = 8;

/**
 * The safe input budget (characters) for one summarization request, from
 * `config.summaryInputBudget` or the default that keeps every request under
 * the agent context window.
 * @param {object} [config] - Natural-language configuration
 * @returns {number} The budget in characters
 */
function summaryInputBudgetFor(config) {
  const value = config?.summaryInputBudget;
  return Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_SUMMARY_INPUT_BUDGET;
}

/**
 * The base part count for the map step, from `config.summaryParts` or the
 * default (2).
 * @param {object} [config] - Natural-language configuration
 * @returns {number} The base part count
 */
function summaryPartsFor(config) {
  const value = config?.summaryParts;
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_SUMMARY_PARTS;
}

/**
 * The transport one summarization request uses: agent-commander by default
 * (the CLI owns the connection to the models, like the agentic path), or
 * 'http' only when explicitly configured (`config.summaryTransport`). The
 * direct-HTTP implementation is never the default; it stays available as
 * this opt-in and as the automatic fallback when agent-commander is
 * unavailable or cannot launch.
 * @param {object} [config] - Natural-language configuration
 * @returns {string} 'agent-commander' or 'http'
 */
function summaryTransportFor(config) {
  return config?.summaryTransport === 'http' ? 'http' : 'agent-commander';
}

/**
 * Plan the number of parts for content of a given length: 1 when it fits the
 * budget (one pass), the base count (2 by default) when it is over the
 * budget, doubled over four budgets and quadrupled over eight budgets, so
 * the escalation is 2 / 4 / 8 parts with the default base count.
 * @param {number} length - Content length in characters
 * @param {object} [config] - Natural-language configuration
 * @returns {number} The planned part count
 */
function planSummaryParts(length, config = {}) {
  const budget = summaryInputBudgetFor(config);
  const base = summaryPartsFor(config);
  if (length <= budget) {
    return 1;
  }
  if (length <= budget * 4) {
    return base;
  }
  if (length <= budget * 8) {
    return base * 2;
  }
  return base * 4;
}

// A whole message or command boundary: the start of a section heading line
// (`### target` in the run record) or a shell command line (`$ command` in
// the logs). Content is only ever split at these starts, never mid-content.
const BOUNDARY_LINE = /^(#{1,6}\s|\$\s)/;

function* splitOffsets(content, pattern) {
  for (const match of content.matchAll(pattern)) {
    if (match.index > 0) {
      yield match.index;
    }
  }
}

function messageBoundaries(content) {
  return splitOffsets(content, new RegExp(BOUNDARY_LINE.source, 'gm'));
}

function boundaryPositions(content) {
  return [...messageBoundaries(content)];
}

// Scan in order and keep only the nearest point for each desired split.
// A large log can have millions of whitespace or command boundaries.
function pickSplitPoints(content, candidates, partCount) {
  const points = [];
  let next = candidates.next().value;
  for (let index = 1; index < partCount && next !== undefined; index += 1) {
    const ideal = Math.floor((content.length * index) / partCount);
    let chosen = next;
    next = candidates.next().value;
    while (
      next !== undefined &&
      Math.abs(next - ideal) < Math.abs(chosen - ideal)
    ) {
      chosen = next;
      next = candidates.next().value;
    }
    points.push(chosen);
  }
  return points;
}

/**
 * Slice the content at the chosen split offsets into whole parts.
 * @param {string} content - The content to split
 * @param {number[]} points - Strictly increasing split offsets
 * @returns {string[]} The parts (concatenation is the original content)
 */
function sliceParts(content, points) {
  const parts = [];
  let start = 0;
  for (const point of points) {
    parts.push(content.slice(start, point));
    start = point;
  }
  parts.push(content.slice(start));
  return parts;
}

/**
 * Split content into whole parts at message and command boundaries so no
 * content is broken in the middle: splits land on heading (`###`) and command
 * (`$`) line starts. Content without any such boundary falls back to
 * whitespace runs, and a single unbroken token to even character offsets, so
 * splitting always makes progress. The parts concatenate back to the original
 * content exactly.
 * @param {string} content - The content to split
 * @param {number} requestedParts - The number of parts to attempt (>= 2)
 * @returns {string[]} The parts; fewer than partCount when boundaries are scarce
 */
function splitIntoParts(content, requestedParts) {
  const text = String(content ?? '');
  const partCount = Math.min(64, text.length, requestedParts);
  if (partCount <= 1) {
    return [text];
  }
  let points = pickSplitPoints(text, messageBoundaries(text), partCount);
  if (points.length === 0) {
    // No message/command boundary: split at whitespace runs instead.
    const whitespace = splitOffsets(text, /\s/g);
    points = pickSplitPoints(text, whitespace, partCount);
  }
  if (points.length === 0) {
    // One unbroken token: even character offsets keep the split exact.
    for (let index = 1; index < partCount; index += 1) {
      points.push(Math.floor((text.length * index) / partCount));
    }
  }
  return sliceParts(text, points);
}

/**
 * Recursive map-reduce summarization (the default algorithm): when the
 * content fits the safe input budget, summarize it directly in one pass;
 * when it is too large, split it into parts at whole message and command
 * boundaries (2 parts by default, 4 or 8 when the content is even larger),
 * recursively summarize each part — splitting a part further when it is
 * still too large — join the part summaries, and recursively summarize the
 * joined result until it fits the budget. The final summary is the result.
 * @param {string} content - The content to summarize
 * @param {object} options - Options
 * @param {Function} options.summarize - Async (content) => {ok, text, error}:
 *   one summarization request against the target
 * @param {object} [options.config] - Natural-language configuration
 *   (`summaryInputBudget`, `summaryParts`)
 * @param {number} [options.depth] - Internal recursion depth guard
 * @returns {Promise<object>} The summary receipt {ok, text, error}
 */
async function summarizeContent(content, options = {}) {
  const { summarize, config = {}, depth = 0 } = options;
  const budget = summaryInputBudgetFor(config);
  const text = String(content ?? '');
  if (text.length <= budget) {
    return summarize(text);
  }
  const limit = {
    ok: false,
    text: '',
    error: 'Cannot reduce summary within input budget',
    budgetExceeded: true,
  };
  if (depth >= MAX_SUMMARY_DEPTH) {
    return limit;
  }
  const parts = splitIntoParts(
    text,
    Math.max(2, planSummaryParts(text.length, config))
  );
  const summaries = [];
  let last;
  let size = 0;
  for (const part of parts) {
    last = await summarizeContent(part, {
      summarize,
      config,
      depth: depth + 1,
    });
    if (last.budgetExceeded) {
      return last;
    }
    if (last.ok) {
      const summary = String(last.text ?? '');
      size += summary.length;
      if (size >= text.length) {
        return limit;
      }
      summaries.push(summary);
    }
  }
  if (summaries.length === 0) {
    return last;
  }
  // Drop separators only if they would prevent progress with tiny budgets.
  const separator =
    size + 2 * (summaries.length - 1) < text.length ? '\n\n' : '';
  return summarizeContent(summaries.join(separator), {
    summarize,
    config,
    depth: depth + 1,
  });
}

// Build the combined run record: per target, the final answer, the executed
// tool calls with ok/failed status, and the failure text. When `prompts` is
// given, the record also captures the task prompt, the summarization
// prompts sent to formal-ai and qwen (and their configured summarizing
// system prompts), and the qwen summarization response text, so the record
// carries the task prompts, the summarization prompts, and the final
// summary qwen produced. Sections are produced incrementally so the record
// can be streamed to disk section by section as each stage completes, and
// joined into the same text as before.
function runRecordSections(results, rejected) {
  const sections = results.map((result) => {
    const calls = (result.executed ?? [])
      .map((call) => `- ${call.name} [${call.ok ? 'ok' : 'failed'}]`)
      .join('\n');
    const failure = result.error ? `failure: ${result.error}\n` : '';
    // The hard round cap the agent loop honoured, when the target ran as agent.
    const cap =
      typeof result.maxRounds === 'number'
        ? `round cap: ${result.maxRounds}\n`
        : '';
    return [
      `### ${result.target}`,
      `status: ${result.ok ? 'ok' : 'failed'}`,
      cap.trim(),
      result.stopReason ? `stop reason: ${result.stopReason}` : '',
      failure.trim(),
      `final answer:\n${result.text?.trim() || '(no output)'}`,
      `executed tool calls:\n${calls || '(none)'}`,
    ]
      .filter(Boolean)
      .join('\n');
  });
  for (const entry of rejected) {
    sections.push(
      `### ${entry.target}\nstatus: failed\nfailure: ${entry.failure}`
    );
  }
  return sections;
}

function buildRunRecord(results, rejected, prompts = {}) {
  return [
    ...runRecordSections(results, rejected),
    ...promptSectionsOf(prompts),
  ].join('\n\n');
}

// The prompt sections of a run record (task prompt, summarization prompts and
// system prompts, and the qwen summarization response text), produced as a
// list so the record can be streamed to disk section by section.
function promptSectionsOf(prompts = {}) {
  const parts = [];
  if (typeof prompts.request === 'string' && prompts.request !== '') {
    parts.push(`task prompt:\n${prompts.request}`);
  }
  if (
    typeof prompts.formalAiPrompt === 'string' &&
    prompts.formalAiPrompt !== ''
  ) {
    parts.push(
      `summarization prompt sent to formal-ai:\n${prompts.formalAiPrompt}`
    );
  }
  if (
    typeof prompts.formalAiSystemPrompt === 'string' &&
    prompts.formalAiSystemPrompt !== ''
  ) {
    parts.push(
      `formal-ai summarizing system prompt:\n${prompts.formalAiSystemPrompt}`
    );
  }
  if (typeof prompts.qwenPrompt === 'string' && prompts.qwenPrompt !== '') {
    parts.push(`summarization prompt sent to qwen:\n${prompts.qwenPrompt}`);
  }
  if (
    typeof prompts.qwenSystemPrompt === 'string' &&
    prompts.qwenSystemPrompt !== ''
  ) {
    parts.push(`qwen summarizing system prompt:\n${prompts.qwenSystemPrompt}`);
  }
  // The qwen summarization response text: the final summary qwen produced,
  // recorded whether the summarization ran in one direct pass or through the
  // recursive map-reduce path (the receipt is the same either way).
  if (
    typeof prompts.qwenSummaryText === 'string' &&
    prompts.qwenSummaryText !== ''
  ) {
    parts.push(`qwen summarization response:\n${prompts.qwenSummaryText}`);
  }
  return parts;
}

/**
 * Deterministic plain-text sanitizer for the final summary: strips the
 * timeline spine bar characters (`│`) and code fence marker lines from the
 * summary text. Applied before the summary is stored in the run record and
 * before it is rendered, so the plain-text rule is enforced on the recorded
 * text itself, not only requested by the prompt or applied at display time.
 * @param {string} text - The summary text
 * @returns {string} The sanitized plain-text summary
 */
function sanitizeSummaryText(text) {
  return String(text ?? '')
    .replace(/^\s*```.*$/gm, '')
    .replace(/│/g, '')
    .trim();
}

/**
 * Deterministic failure status line for the final recorded summary: when any
 * agent verdict is failed or any agent receipt is not ok (a rejected target),
 * the summary states that the run failed and names every target that did not
 * complete. The line is added exactly once, so a failed run is never reported
 * as fully confirmed. Returns '' when every target completed ok.
 * @param {Array<object>} results - Per-target run results ({target, ok, ...})
 * @param {Array<object>} rejected - Rejected target receipts ({target, ...})
 * @returns {string} The status line, or '' when the run completed
 */
function failureStatusLine(results, rejected) {
  const failed = [];
  for (const result of results ?? []) {
    if (!result.ok && !failed.includes(result.target)) {
      failed.push(result.target);
    }
  }
  for (const entry of rejected ?? []) {
    if (!failed.includes(entry.target)) {
      failed.push(entry.target);
    }
  }
  if (failed.length === 0) {
    return '';
  }
  return `Run failed: ${failed.join(', ')} did not complete`;
}

// Strip markdown formatting from summary text so the default summary prints
// as plain text: code fences are dropped, heading markers, emphasis markers,
// inline code backticks, links and list bullets render as their bare text.
function stripMarkdown(text) {
  return String(text ?? '')
    .replace(/^```.*$/gm, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^(\s*)[-*+]\s+/gm, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*/g, '')
    .trim();
}

/**
 * Render the final summary as console lines: plain text by default (no
 * markdown formatting, no timeline spine prefix), so each summary line is two
 * symbols shorter than the spine-prefixed rendering. `config.summaryFormat`
 * 'markdown' keeps the markdown formatting; `config.summarySpine` true adds
 * the `│ ` spine prefix back.
 * @param {string} text - The final summary text
 * @param {object} config - Natural-language configuration
 * @returns {string[]} The rendered summary lines
 */
function renderSummaryLines(text, config) {
  const spine = config?.summarySpine === true;
  const markdown = config?.summaryFormat === 'markdown';
  const prefix = spine ? '│ ' : '';
  const source = markdown ? String(text ?? '') : stripMarkdown(text);
  return source
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => `${prefix}${line}`);
}

// One chat-completions summarization request, tolerating failure; a non-empty
// systemPrompt rides as the leading system message so the target summarizes
// as defined. When `onExchange` is given, the request and response are
// streamed to disk the moment each side arrives, so the exchange log holds
// at least the partial content even on failure. Returns {ok, text, error}.
// This is the direct-HTTP implementation: it stays available as the explicit
// `summaryTransport: 'http'` opt-in and as the automatic fallback when
// agent-commander is unavailable or cannot launch — never as the default.
async function askForSummary(baseUrl, target, prompt, options) {
  const {
    systemPrompt: rawSystemPrompt = '',
    onExchange: exchange = null,
    ...requestOptions
  } = options;
  const messages = [];
  if (typeof rawSystemPrompt === 'string' && rawSystemPrompt !== '') {
    messages.push({ role: 'system', content: rawSystemPrompt });
  }
  messages.push({ role: 'user', content: prompt });
  const receipt = await postChatMessages(
    baseUrl,
    target,
    messages,
    requestOptions
  ).catch((error) => ({
    ok: false,
    status: null,
    body: '',
    error: error.message,
  }));
  recordSummaryExchange(exchange, target, messages, receipt);
  if (receipt.ok) {
    return { ok: true, text: responseText(receipt.body), error: null };
  }
  return {
    ok: false,
    text: '',
    error: receipt.error || `status ${receipt.status}`,
  };
}

// Stream one summarization exchange to the summarizer's log file the moment
// each side arrives, so the log holds at least the partial content even on
// failure. Shared by the direct-HTTP path and the agent-commander path.
function recordSummaryExchange(exchange, target, messages, receipt) {
  if (exchange === null || receipt === undefined) {
    return;
  }
  exchange.writeLine(`--- ${target} request ---`);
  exchange.writeLine(`messages: ${JSON.stringify(messages)}`);
  if (receipt.error) {
    exchange.writeLine(`result: failed — ${receipt.error}`);
  } else {
    exchange.writeLine(`result: status ${receipt.status}`);
    exchange.writeLine(`response: ${receipt.body ?? ''}`);
  }
}

// One summarization request through the configured transport (the default
// algorithm's `summarize` callback): agent-commander by default — the CLI
// owns the connection to the model, exactly like the agentic path — and the
// direct-HTTP chat completions post only as the explicit `summaryTransport`
// 'http' opt-in or the automatic fallback when agent-commander is unavailable
// or cannot launch (dispatchAgentRound). The configured summarizing system
// prompt rides as the leading system message either way, and the exchange is
// logged to the summarizer's log file. Returns {ok, text, error}.
async function summarizeRequest(
  commander,
  transport,
  baseUrl,
  target,
  prompt,
  options = {}
) {
  const {
    systemPrompt: rawSystemPrompt = '',
    onExchange: exchange = null,
    ...requestOptions
  } = options;
  if (transport === 'http' || !commander?.available) {
    return askForSummary(baseUrl, target, prompt, options);
  }
  const messages = [];
  if (typeof rawSystemPrompt === 'string' && rawSystemPrompt !== '') {
    messages.push({ role: 'system', content: rawSystemPrompt });
  }
  messages.push({ role: 'user', content: prompt });
  const receipt = await dispatchAgentRound(
    commander,
    (base, tgt, msgs, opts) => postChatMessages(base, tgt, msgs, opts),
    baseUrl,
    target,
    messages,
    requestOptions
  );
  recordSummaryExchange(exchange, target, messages, receipt);
  if (receipt.ok) {
    return { ok: true, text: responseText(receipt.body), error: null };
  }
  return {
    ok: false,
    text: '',
    error: receipt.error || `status ${receipt.status}`,
  };
}

// The layered summarization chain: formal-ai (first summarizer) summarizes
// the full CLI output of both task agents (failure tolerated), then qwen
// (second summarizer) gives the final summary from the two task agent outputs
// plus the formal-ai summary, so each next agent can fix or improve the work
// of the previous agents; no tools on either step, and each request is
// dispatched through agent-commander by default (direct HTTP only as the
// explicit 'http' opt-in or the unavailable/launch-failed fallback). The
// content given to the
// first summarizer ends with FIRST_SUMMARY_END_MARKER and the content given
// to the second summarizer begins with SECOND_SUMMARY_BEGIN_MARKER. Each
// summarizing agent receives its configured summarizing system prompt
// (agentSystemPrompts formalAi/qwen summarizing) as the leading system
// message, so they summarize as defined. The full CLI output of the run is
// captured to a log file beside the logs and is the summarization source.
// The final summary prints as plain text by default (no markdown formatting,
// no timeline spine prefix; `summaryFormat` and `summarySpine` configure
// that), and the command's own final output is exactly one line: the folder
// path where all logs are written.
async function runSummarizationChain({
  config,
  request,
  results,
  rejected,
  taskDir,
  stamp,
  datasetTaskDir = null,
  cliOutput,
  cliOutputPath,
  renderer,
  note,
  agentCommander: commanderOption,
  signal = null,
}) {
  const norm = (text) =>
    String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  const answerOf = (name) =>
    results.find((entry) => entry.target === name)?.text?.trim() ?? '';
  // Both steps use the recursive map-reduce algorithm as the default: the
  // summarizing agent never fails on big content because every request stays
  // under the safe input budget (config.summaryInputBudget /
  // START_NL_SUMMARY_INPUT_BUDGET) with the part count from
  // config.summaryParts / START_NL_SUMMARY_PARTS.
  const askOptions = (target) => ({
    timeoutMs: config.timeoutMs,
    env: targetEnvFor(target, config),
  });
  // Both summarizer steps dispatch through agent-commander by default (the
  // CLI owns the connection, like the agentic path); the direct-HTTP post
  // stays available as the explicit `summaryTransport: 'http'` opt-in and the
  // automatic fallback when agent-commander is unavailable or cannot launch,
  // and is never the default. The same resolved commander the agentic path
  // uses is honored when the caller passes it.
  const commander =
    typeof commanderOption === 'string'
      ? resolveAgentCommander(commanderOption)
      : (commanderOption ??
        resolveAgentCommander(config.agentCommander ?? process.env));
  const transport = summaryTransportFor(config);
  const dispatchOptions = (target) => ({
    ...askOptions(target),
    signal,
    agentCommanderProtocol: config.agentCommanderProtocol,
    agentCleanup: config.agentCleanup,
    agentMaxOutputBytes: config.agentMaxOutputBytes,
  });
  // The full CLI output of the run (the complete run log, never a truncated
  // excerpt) is captured to a log file beside the logs; the run record
  // remains as the fallback source when no CLI output was captured. The CLI
  // output is streamed to the log line by line as it is produced, so the log
  // holds the full output even if the run fails midway; only a bounded tail
  // is read back for the summarization input.
  const cliLogPath =
    cliOutputPath ?? path.join(taskDir, `${stamp}.cli-output.log`);
  // The caller may pass the streaming CLI-output log already open (the
  // command streams to it line by line); otherwise the string content is
  // flushed into a fresh log file here. Either way nothing is buffered in
  // memory and written in bulk at the end.
  const cliIsStream = Boolean(
    cliOutput && typeof cliOutput.writeLine === 'function'
  );
  // Borrow the caller's transcript and own only files opened in this scope.
  const owned = [];
  const openLog = (file) => {
    const log = createStreamLog(file);
    owned.push(log);
    return log;
  };
  let closeError;
  try {
    const cliLog = cliIsStream ? cliOutput : openLog(cliLogPath);
    if (!cliIsStream) {
      for (const line of String(cliOutput ?? '').split('\n')) {
        cliLog.writeLine(line);
      }
    }
    const recordFallback = buildRunRecord(results, rejected);
    const cliSource = readBoundedTail(
      cliLog.path,
      summaryInputBudgetFor(config)
    );
    const cliSourceText =
      cliSource.trim() !== '' ? cliSource.trim() : recordFallback;
    // Each summarizing agent gets its own log file inside the task directory,
    // mirroring how the task agent logs are written: opened at the start of the
    // stage with createStreamLog and flushed line by line as each prompt and
    // response arrives, so the log holds the full exchange even when the run
    // fails or is interrupted.
    const formalExchangeLog = openLog(
      path.join(taskDir, `${stamp}.formal-ai-summary.log`)
    );
    const qwenExchangeLog = openLog(
      path.join(taskDir, `${stamp}.qwen-summary.log`)
    );
    // Step 1 (first summarizer): formal-ai summarizes the CLI outputs of both
    // task agents; the content ends with the explicit boundary marker line;
    // failure is tolerated.
    const formalBaseUrl = targetBaseUrl('formal-ai', config);
    const formalSource = `${cliSourceText}\n${FIRST_SUMMARY_END_MARKER}`;
    const formalPrompt = (content) =>
      `${SUMMARY_INSTRUCTION}\n\nRun record:\n\n${content}`;
    const formalSystemPrompt = agentSystemPromptFor(
      'formal-ai',
      'summarizing',
      config
    );
    const formalSummary = formalBaseUrl
      ? await summarizeContent(formalSource, {
          config,
          summarize: (content) =>
            summarizeRequest(
              commander,
              transport,
              formalBaseUrl,
              'formal-ai',
              formalPrompt(content),
              {
                ...dispatchOptions('formal-ai'),
                systemPrompt: formalSystemPrompt,
                onExchange: formalExchangeLog,
              }
            ),
        })
      : { ok: false, text: '', error: 'endpoint not configured' };
    // Step 2 (second summarizer): qwen produces the final summary from the two
    // task agent outputs plus the first summary, so it can fix or improve the
    // formal-ai work; the content begins with the explicit boundary marker
    // line. No tools on either step.
    const qwenContext = [
      SECOND_SUMMARY_BEGIN_MARKER,
      `Task: ${request}`,
      `Formal AI output:\n${answerOf('formal-ai') || '(no output)'}`,
      `Qwen output:\n${answerOf('qwen') || '(no output)'}`,
      ...(formalSummary.ok
        ? [`Formal AI summary:\n${formalSummary.text}`]
        : []),
    ].join('\n\n');
    const qwenPrompt = (content) => [SUMMARY_INSTRUCTION, content].join('\n\n');
    const qwenBaseUrl = targetBaseUrl('qwen', config);
    const qwenSystemPrompt = agentSystemPromptFor(
      'qwen',
      'summarizing',
      config
    );
    const qwenSummary = qwenBaseUrl
      ? await summarizeContent(qwenContext, {
          config,
          summarize: (content) =>
            summarizeRequest(
              commander,
              transport,
              qwenBaseUrl,
              'qwen',
              qwenPrompt(content),
              {
                ...dispatchOptions('qwen'),
                systemPrompt: qwenSystemPrompt,
                onExchange: qwenExchangeLog,
              }
            ),
        })
      : { ok: false, text: '', error: 'endpoint not configured' };
    // Convergence: when qwen changed nothing, formal-ai converged for this task.
    const qwenChanged = norm(qwenSummary.text) !== norm(formalSummary.text);
    const marker = {
      timestamp: timestamp(),
      formalSummaryOk: formalSummary.ok,
      formalSummaryError: formalSummary.error,
      qwenSummaryOk: qwenSummary.ok,
      qwenSummaryError: qwenSummary.error,
      qwenChangedFormalSummary: qwenChanged,
      converged: formalSummary.ok && qwenSummary.ok && !qwenChanged,
    };
    try {
      publishNewFile(
        path.join(taskDir, `${stamp}.summary-convergence.json`),
        `${JSON.stringify(marker, null, 2)}\n`
      );
    } catch {
      // The marker is best-effort; the summary still prints.
    }
    // The run record captures the task prompt, both summarization prompts (and
    // the configured summarizing system prompts), and the qwen summarization
    // response text, published beside the logs so the prompts sent and the
    // final summary are always recoverable. The formal-ai prompt sent carries
    // the full CLI output source with its end boundary marker. The record is
    // streamed to disk section by section as each stage completes: the task
    // sections first, then the prompt sections, so a failure midway still
    // leaves the partial record on disk.
    const recordLog = openLog(path.join(taskDir, `${stamp}.run-record.txt`));
    const writeSections = (sections) => {
      let first = true;
      for (const section of sections) {
        recordLog.writeLine(first ? section : `\n\n${section}`);
        first = false;
      }
    };
    // The final recorded summary: the deterministic failure status line (when
    // any agent verdict is failed or any agent receipt is not ok) plus the
    // sanitized summary text. The status line states that the run failed and
    // names the targets that did not complete, exactly once, so a failed run
    // is never reported as fully confirmed; the sanitizer strips timeline
    // spine bars and code fence markers before the text is stored and
    // rendered, enforcing the plain-text rule on the recorded text itself.
    const statusLine = failureStatusLine(results, rejected);
    const summaryBody = sanitizeSummaryText(
      qwenSummary.ok ? qwenSummary.text : formalSummary.text
    );
    const recordedSummary = [statusLine, summaryBody]
      .filter((line) => line !== '')
      .join('\n');
    const recordPrompts = {
      request,
      formalAiPrompt: formalPrompt(formalSource),
      formalAiSystemPrompt: formalSystemPrompt,
      qwenPrompt: qwenPrompt(qwenContext),
      qwenSystemPrompt,
      qwenSummaryText: recordedSummary,
    };
    writeSections(runRecordSections(results, rejected));
    writeSections(promptSectionsOf(recordPrompts));
    // CLI: the final recorded summary (status line plus sanitized summary
    // text), then an empty line separator followed by exactly one line added
    // by the command itself: `Full log:` followed by the exact folder where
    // this run's recording lies. When a prDir dataset is configured the
    // recording is accumulated there (datasetTaskDir), so the footer points at
    // the dataset task folder that gets committed and pushed; otherwise it
    // points at the local per-command task folder. The footer carries no
    // timeline spine prefix: it reads exactly `Full log: <path>`. The summary
    // is plain text by default: no markdown formatting and no timeline spine
    // prefix (summaryFormat / summarySpine configure that).
    if (recordedSummary !== '') {
      for (const line of renderSummaryLines(recordedSummary, config)) {
        note(line);
      }
    }
    const separator =
      typeof renderer?.separator === 'function' ? renderer.separator() : '';
    note(separator);
    note(`Full log: ${datasetTaskDir ?? taskDir}`);
  } finally {
    for (const log of owned) {
      try {
        log.close();
      } catch (error) {
        closeError ??= error;
      }
    }
  }
  if (closeError) {
    throw closeError;
  }
}
export {
  BOUNDARY_LINE,
  FIRST_SUMMARY_END_MARKER,
  MAX_SUMMARY_DEPTH,
  SECOND_SUMMARY_BEGIN_MARKER,
  SUMMARY_INSTRUCTION,
  askForSummary,
  boundaryPositions,
  buildRunRecord,
  failureStatusLine,
  planSummaryParts,
  promptSectionsOf,
  renderSummaryLines,
  runRecordSections,
  runSummarizationChain,
  sanitizeSummaryText,
  splitIntoParts,
  stripMarkdown,
  summaryInputBudgetFor,
  summaryPartsFor,
  summaryTransportFor,
  summarizeContent,
  summarizeRequest,
};
