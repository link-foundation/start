/**
 * Rendering helpers for natural-language mode (issue #284).
 *
 * Renderers live here so the client modules stay within the line budget:
 *
 * * The agentic transcript for a target's log file
 *   (renderAgentTranscript) — a human-readable layout: a banner per round
 *   with its content indented, tool results narrated as plain text carrying
 *   the exit code instead of the raw JSON receipt, and the raw response
 *   bodies collected in one labeled appendix at the very end. Every recorded
 *   field (messages, thinking, tool calls, statuses, results, bodies) is
 *   kept; only the layout changes.
 * * The console narration, in two selectable timeline styles: *
 *   - single (default): the one-layer timeline the main start command draws
 *     via output-blocks.js. A bar (`│`) prefixes metadata lines with
 *     10-char padded labels, a dollar (`$`) prefixes tool command lines, and
 *     result markers (`✓` / `✗`) close each command block. Agent speech is
 *     drawn inside the spine: one bar-prefixed line per text line
 *     (`│ <line>`), the speech group surrounded by empty spine lines (a bar
 *     alone with no content) above and below, so speech never breaks the
 *     spine. A command block breaks the spine — a completely empty line, the
 *     dollar command line, the output lines, an empty line, the result marker
 *     on its own line, then the spine resumes immediately with a bar line —
 *     the marker is directly adjacent to the spine line.
 *     Nothing nests: no branch connectors, no indented sub-timelines.
 *   - nested: a git-log-graph style renderer restored as an alternative —
 *     the session header sits on the bar spine, tool call lines sit on a
 *     branch (`├─ $ …`), each result sits one level deeper under a nested
 *     connector (`│ └─` marker, `│` continuation text), speech is indented,
 *     and the session closes with an elbow footer (`└─ ✓ …`) carrying the
 *     verdict.
 *
 * Spacing follows the new spine model in docs/output-guidelines.md: speech
 * sits inside the spine separated by empty spine lines; command blocks break
 * the spine with the empty lines outside; between one agent section and the
 * next agent header a T-shaped handoff separator is drawn: a tee connector
 * (`├`) plus a fixed 50-character run of horizontal box-drawing dashes
 * (`├──…`), surrounded by bar spine lines (`│`) — never by completely empty
 * lines. When an agent
 * round produces neither speech nor tool calls, an explicit line inside the
 * spine reading `(no output)` marks the emptiness instead of a bare verdict.
 * The speech rendering applies to both agent targets (formal-ai and qwen):
 * the renderer set is chosen once from config and drawn for every session.
 *
 * The summary block also carries the logged-targets and final-authority
 * bar metadata lines (summaryLines). The mode is the single source of
 * console rendering — the CLI never re-prints what it already streamed.
 *
 * Embedded JSON (`embedJson`, default false): when false, call and result
 * lines are human-readable with no raw JSON — shell calls show only the
 * command string, file calls show the path, other tools show their most
 * meaningful argument value, and results show the plain first line of the
 * stdout/stderr text extracted from the JSON receipt (the exit-code note
 * stays on the failure marker), truncated near 200 characters. When true,
 * the current raw JSON rendering is kept. The agent name is printed exactly
 * once at the start of the agent's session (header metadata) and once at its
 * end (footer metadata carrying the verdict and rounds). An empty bar line
 * separates sessions, and after all sessions a summary block closes the
 * timeline: the final verdict, total tool calls with ok/failed counts, and
 * the log directory path. Console rendering only — receipts, log files and
 * handoff behavior are built elsewhere and stay byte-identical either way.
 */

import { createSpineGuardedNote } from './spine-sink.js';

import { THINKING_FIELDS } from './natural-language-trace.js';

import {
  createTimelineLine,
  createEmptyTimelineLine,
  createCommandLine,
  createCommandBlockClosing,
  createResultMarkerLine,
  createHandoffSeparatorLine,
  getResultMarker,
} from './output-blocks.js';

// Branch connectors for the nested (git-log-graph) timeline style.
const BRANCH_CONNECTOR = '├─';
const NESTED_RESULT_MARKER = '│ └─';
const NESTED_RESULT_TEXT = '│    ';
const FOOTER_ELBOW = '└─';

// The bar and a space: the speech prefix that keeps every speech line on the
// spine without the padded-label metadata shape.
const TIMELINE_MARKER_PREFIX = '│ ';

// The explicit marker drawn inside the spine when an agent round produces
// neither speech nor tool calls, so the emptiness is visible instead of a
// bare verdict.
const NO_OUTPUT_MARKER = '(no output)';

// Labels printed after the dollar for tools whose call is really a file
// operation: `$ read <path>` and `$ write <path>` read like the shell command
// they stand in for, instead of the raw tool name.
const TOOL_LABELS = Object.freeze({
  read_file: 'read',
  read: 'read',
  write_file: 'write',
  write: 'write',
  create_file: 'write',
});

// Shell tool names: the dollar prefix already symbolizes running a command in
// a shell, so the tool name is redundant and never printed on the command
// line — the command string stands alone after the dollar.
const SHELL_TOOL_NAMES = new Set([
  'run_shell_command',
  'shell',
  'bash',
  'exec_command',
  'run_command',
  'run_terminal_command',
]);

// Argument keys carrying the most meaningful value of a tool call, in
// priority order: shell calls lead with `command`, file calls with `path`.
const MEANINGFUL_ARG_KEYS = Object.freeze([
  'command',
  'path',
  'filePath',
  'file_path',
  'query',
  'url',
  'input',
  'text',
  'content',
]);

// Flatten text to a single timeline line (newlines collapse to spaces).
// Command lines are never truncated — the full command is always printed.
function flattenText(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The plain first line of raw text, trimmed.
 * @param {string} text - Raw text
 * @returns {string} First line, trimmed
 */
function firstLineOf(text) {
  return String(text ?? '')
    .split('\n')[0]
    .trim();
}

/**
 * Extract the exit code from a tool output receipt when it carries one.
 * @param {string} output - Raw tool output (a JSON receipt for shell results)
 * @returns {number|null} The exit code, or null when the output has none
 */
function exitCodeOf(output) {
  try {
    const code = JSON.parse(output)?.exit_code;
    return typeof code === 'number' ? code : null;
  } catch {
    return null;
  }
}

/**
 * Extract the most meaningful value from a tool call's arguments JSON: the
 * command for shell calls, the path for file calls, or the first meaningful
 * string value for any other tool. Returns null when the arguments carry no
 * usable value (or are not a JSON object).
 * @param {string|null} args - Raw arguments JSON from the tool call
 * @returns {string|null} The plain value, or null
 */
function plainArgumentText(args) {
  let parsed;
  try {
    parsed = JSON.parse(String(args ?? ''));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  for (const key of MEANINGFUL_ARG_KEYS) {
    const value = parsed[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return value;
    }
  }
  for (const value of Object.values(parsed)) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value;
    }
  }
  return null;
}

/**
 * The label after the dollar. Shell tool calls render as the command string
 * alone (the dollar already symbolizes the shell, so the tool name is
 * dropped). File calls keep their tool label. The command text is printed in
 * full — never truncated — with newlines flattened to spaces.
 * @param {string} name - Tool name
 * @param {string|null} args - Raw arguments JSON from the tool call
 * @param {boolean} embedJson - Keep the raw JSON rendering
 * @returns {string} The rendered label
 */
function callLabel(name, args, embedJson) {
  if (SHELL_TOOL_NAMES.has(name)) {
    const plain = flattenText(plainArgumentText(args));
    return plain;
  }
  const label = TOOL_LABELS[name] ?? name;
  if (embedJson) {
    const argsText = flattenText(args);
    return argsText && argsText !== 'null' ? `${label} ${argsText}` : label;
  }
  const plain = flattenText(plainArgumentText(args));
  return plain ? `${label} ${plain}` : label;
}

/**
 * The plain narration text of an executed tool result: when embedJson is
 * false, the first line of the stdout/stderr/content/error text extracted
 * from the JSON receipt (or, for a path receipt, the path with its outcome);
 * when embedJson is true, the raw first line of the output.
 * @param {string} output - Raw tool output (a JSON receipt or plain text)
 * @param {boolean} embedJson - Keep the raw JSON rendering
 * @returns {string} The plain text for the result line
 */
function plainResultText(output, embedJson) {
  if (embedJson) {
    return firstLineOf(output);
  }
  let parsed;
  try {
    parsed = JSON.parse(String(output ?? ''));
  } catch {
    return firstLineOf(output);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return firstLineOf(output);
  }
  if (typeof parsed.stdout === 'string' && parsed.stdout.trim() !== '') {
    return firstLineOf(parsed.stdout);
  }
  if (typeof parsed.stderr === 'string' && parsed.stderr.trim() !== '') {
    return firstLineOf(parsed.stderr);
  }
  if (typeof parsed.content === 'string' && parsed.content.trim() !== '') {
    return firstLineOf(parsed.content);
  }
  if (typeof parsed.error === 'string' && parsed.error.trim() !== '') {
    return firstLineOf(parsed.error);
  }
  if (typeof parsed.path === 'string' && parsed.path.trim() !== '') {
    if (parsed.ok === true || parsed.success === true) {
      return typeof parsed.bytes === 'number'
        ? `${parsed.path} (${parsed.bytes} bytes written)`
        : `${parsed.path} written`;
    }
    return parsed.error ? `${parsed.path}: ${parsed.error}` : parsed.path;
  }
  // A JSON receipt with no meaningful text (e.g. an empty-output shell
  // receipt) narrates as nothing — the raw JSON is never shown.
  return '';
}

/**
 * The session header: bar-prefixed metadata lines with 10-char padded labels.
 * The agent name is printed exactly once here; the endpoint is the detail
 * line when the target is configured, otherwise the failure text. Identical
 * in both timeline styles (the header always sits on the bar spine).
 * @param {string} target - Agent name
 * @param {string} detail - Endpoint URL or the failure text
 * @returns {string[]} The rendered header lines
 */
function sessionHeaderLines(target, detail) {
  const label = detail.includes('://') ? 'endpoint' : 'error';
  return [
    createTimelineLine('agent', target),
    createTimelineLine(label, detail),
  ];
}

/**
 * The session footer (single style): the result marker first, then
 * bar-prefixed metadata lines repeating the agent name once with the verdict
 * and the round count (or the failure text when the session failed).
/**
 * Normalize a footer verdict argument: `true`/`false` map to
 * 'succeeded'/'failed' (the settled shape), strings pass through so a verdict
 * can name the work actually done ('succeeded', 'failed', 'no progress').
 * @param {boolean|string} verdict - Verdict name or settled boolean
 * @returns {string} The verdict name
 */
function normalizeVerdict(verdict) {
  if (typeof verdict === 'string') {
    return verdict;
  }
  return verdict === true ? 'succeeded' : 'failed';
}

/**
 * The verdict of an agent session, reflecting actual work instead of mere
 * settling: succeeded requires at least one successful tool call, and never
 * for a session made only of failed tool calls; failed with a work note when
 * the session ran only failing tool calls; for a delegated dispatch
 * (agent-commander, whose target does its agentic work internally so tool calls
 * are invisible here) a settled answer is the work product and succeeds; failed
 * with the no tool calls note when a non-delegated session settles with speech
 * but zero tool calls, because an agent that only answers did no work; no
 * progress when it settles with no tool calls and no speech. The settled detail
 * stays on the line.
 * @param {boolean} ok - Whether the receipt settled successfully
 * @param {object} [progress] - {okCalls, failedCalls, speech, delegated} from the run
 * @param {string|null} detail - Settled detail (e.g. 'settled after 2 round(s)')
 * @returns {{verdict: string, detail: string|null}} The verdict and its detail
 */
function agentVerdict(ok, progress, detail) {
  if (ok !== true) {
    return { verdict: 'failed', detail };
  }
  const okCalls = progress?.okCalls ?? 0;
  const failedCalls = progress?.failedCalls ?? 0;
  const speech = String(progress?.speech ?? '').trim();
  if (okCalls > 0) {
    return { verdict: 'succeeded', detail };
  }
  if (failedCalls > 0) {
    const note = `all ${failedCalls} tool call(s) failed`;
    return { verdict: 'failed', detail: detail ? `${note}, ${detail}` : note };
  }
  if (speech !== '') {
    // A delegated dispatch (agent-commander) ran the target's agentic work
    // internally, so its tool calls are invisible to this loop. The settled
    // answer is the work product: judge it as succeeded instead of reporting a
    // false "no tool calls" failure.
    if (progress?.delegated === true) {
      return { verdict: 'succeeded', detail };
    }
    const note = 'no tool calls';
    return { verdict: 'failed', detail: detail ? `${note}, ${detail}` : note };
  }
  return { verdict: 'no progress', detail };
}

/**
 * The session footer (single style): the result marker first, then
 * bar-prefixed metadata lines repeating the agent name once with the verdict
 * and the round count (or the failure text when the session failed).
 * @param {string} target - Agent name
 * @param {boolean|string} verdict - `true`/`false` for the settled shape, or
 *   an explicit verdict name ('succeeded', 'failed', 'no progress') that
 *   reflects the work the target actually did
 * @param {string} detail - Round detail, work note or failure text
 * @returns {string[]} The rendered footer lines
 */
function sessionFooterLines(target, verdict, detail) {
  const name = normalizeVerdict(verdict);
  const exitCode = name === 'succeeded' ? 0 : 1;
  const label = name === 'failed' ? 'error' : 'verdict';
  const value = detail ? `${name} — ${detail}` : name;
  return [
    getResultMarker(exitCode),
    createTimelineLine('agent', target),
    createTimelineLine(label, value),
  ];
}

/**
 * The agent's speech as plain text lines (used by the nested style, which
 * indents them under the branch column).
 * @param {string} text - The agent's speech (multi-line answers allowed)
 * @returns {string[]} The speech lines, un-prefixed
 */
function speechLines(text) {
  return String(text ?? '')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => line);
}

/**
 * The agent's speech inside the spine (single style, part 1 of the new spec):
 * one line per text line, each prefixed with a bar and a space (`│ <line>`),
 * the group surrounded by empty spine lines (a bar alone with no content)
 * above and below. Speech never breaks the spine — every line stays on the
 * bar. Empty speech renders as nothing. Applies to both agent targets
 * (formal-ai and qwen) because the renderer set is drawn for every session.
 * @param {string} text - The agent's speech (multi-line answers allowed)
 * @returns {string[]} The bar-prefixed speech lines wrapped in empty spine
 *   lines, or an empty array when the speech is empty
 */
function spineSpeechLines(text) {
  const lines = speechLines(text);
  if (lines.length === 0) {
    return [];
  }
  const prefix = createEmptyTimelineLine();
  return [
    prefix,
    ...lines.map((line) => `${TIMELINE_MARKER_PREFIX}${line}`),
    prefix,
  ];
}

/**
 * The no-output marker (part 2 of the new spec): an explicit line inside the
 * spine reading `(no output)`, drawn when an agent round produces neither
 * speech nor tool calls, so the emptiness is visible instead of a bare
 * verdict.
 * @returns {string} The bar-prefixed no-output line
 */
function noOutputLine() {
  return `${TIMELINE_MARKER_PREFIX}${NO_OUTPUT_MARKER}`;
}

/**
 * The T-shaped agent handoff separator (part 4 of the new spec): a proper T
 * junction — a tee connector (`├`) plus a fixed 50-character run of
 * horizontal box-drawing dashes — drawn between one agent section and the
 * next agent header, surrounded by bar spine lines (never completely empty
 * lines). The block is built here so every caller draws the same shape.
 * @returns {string[]} Bar spine line, T-shaped separator line, bar spine line
 */
function handoffSeparatorLines() {
  return [
    createEmptyTimelineLine(),
    createHandoffSeparatorLine(),
    createEmptyTimelineLine(),
  ];
}

/**
 * Narrate one planned tool call as a dollar-prefixed command line: shell
 * calls draw the full command string alone (no tool name, no truncation),
 * other tools draw their label plus either the raw arguments JSON
 * (embedJson true) or the plain most meaningful argument value — always in
 * full.
 * @param {string} name - Tool name
 * @param {string|null} args - Raw arguments JSON from the tool call
 * @param {{embedJson?: boolean}} [options] - Rendering options
 * @returns {string} The rendered command line
 */
function toolCallLine(name, args, options = {}) {
  return createCommandLine(callLabel(name, args, options.embedJson === true));
}

/**
 * Narrate one executed tool call as a command block that breaks the spine
 * (part 3 of the new spec). The block is: the dollar command line, which
 * attaches directly to the spine line above it (no empty line between them),
 * exactly one empty line, the output lines, exactly one empty line, the
 * result marker on its own line (with the parenthesized exit note on failure,
 * e.g. `✗ (exit 3)`), then the spine resumes immediately with a bar line —
 * the marker is directly adjacent to the spine line. When the result has no
 * output the two empty lines coincide, so the block reads command, empty
 * line, marker, bar spine line. Speech never sits between the marker and the
 * spine resume — the closing sequence is emitted in one piece.
 * @param {string} name - Tool name (the command label under the dollar)
 * @param {string|null} args - Raw arguments JSON from the tool call
 * @param {{ok: boolean, output: string}} result - Execution result
 * @param {{embedJson?: boolean}} [options] - Rendering options
 * @returns {string[]} The rendered block lines
 */
function toolResultLines(name, args, result, options = {}) {
  const exitCode = result?.ok ? 0 : (exitCodeOf(result?.output) ?? 1);
  const exitNote =
    !result?.ok && exitCodeOf(result?.output) !== null
      ? `exit ${exitCodeOf(result?.output)}`
      : null;
  // createResultMarkerLine renders the failure note in parentheses, so the
  // marker line reads `✗ (exit 3)`; success markers stay bare.
  const output = outputLines(result?.output, options.embedJson === true);
  // createCommandBlockClosing renders output lines, one empty line, marker,
  // spine resume. The empty separator between the command line and the output
  // is drawn here; with no output lines it would land on the same line as the
  // closing empty line, so the duplicate is dropped to keep exactly one.
  const closing = createCommandBlockClosing(output, exitCode, exitNote);
  return [
    toolCallLine(name, args, options),
    '',
    ...(output.length === 0 ? closing.slice(1) : closing),
  ];
}

// Bounded number of narration lines drawn for one result: enough to read a
// short command's output, short enough that a noisy command cannot flood the
// timeline. The cut is marked with an ellipsis.
const MAX_RESULT_LINES = 20;

/**
 * The narration of one executed result as an array of lines: when embedJson is
 * false the plain stdout/stderr/content/error text from the JSON receipt (or
 * the path receipt outcome), every line kept up to MAX_RESULT_LINES; when
 * embedJson is true the raw lines of the output.
 * @param {string} output - Raw tool output (JSON receipt or plain text)
 * @param {boolean} embedJson - Keep the raw JSON rendering
 * @returns {string[]} The narration lines
 */
function narrationLines(output, embedJson) {
  let parsed;
  try {
    parsed = JSON.parse(String(output ?? ''));
  } catch {
    parsed = null;
  }
  const usable =
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  if (!embedJson && usable) {
    const source =
      ['stdout', 'stderr', 'content', 'error'].find(
        (key) => typeof parsed[key] === 'string' && parsed[key].trim() !== ''
      ) ?? null;
    if (source) {
      return splitNarration(parsed[source]);
    }
    if (typeof parsed.path === 'string' && parsed.path.trim() !== '') {
      const outcome =
        parsed.ok === true || parsed.success === true
          ? typeof parsed.bytes === 'number'
            ? `${parsed.path} (${parsed.bytes} bytes written)`
            : `${parsed.path} written`
          : parsed.error
            ? `${parsed.path}: ${parsed.error}`
            : parsed.path;
      return splitNarration(outcome);
    }
    return [];
  }
  return splitNarration(String(output ?? ''));
}

/**
 * Split narration text into single-line, truncated entries capped at
 * MAX_RESULT_LINES, marking the cut with an ellipsis.
 * @param {string} text - Raw narration text
 * @returns {string[]} The capped narration lines
 */
function splitNarration(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (lines.length <= MAX_RESULT_LINES) {
    return lines;
  }
  return [...lines.slice(0, MAX_RESULT_LINES), '…'];
}

/**
 * The narration text of one executed result as timeline lines. A single line
 * follows the command directly; a multi-line result is surrounded by empty
 * bar lines so the block reads as its own output, exactly like the issue-96
 * timeline example (blank lines around multi-line output).
 * @param {string} output - Raw tool output (JSON receipt or plain text)
 * @param {boolean} embedJson - Keep the raw JSON rendering
 * @returns {string[]} The result text lines, blank-lined when multi-line
 */
function outputLines(output, embedJson) {
  return narrationLines(output, embedJson).map((line) => flattenText(line));
}

/**
 * Narrate a failed round receipt: a cross marker line with the failure text,
 * so the failure is visible in the console output (rendering only).
 * @param {number} round - The failed round number
 * @param {string} error - The failure text
 * @returns {string[]} The rendered marker line and failure text
 */
function roundFailureLines(round, error) {
  return [
    createResultMarkerLine(1),
    flattenText(`round ${round} failed — ${error || 'no error text'}`),
    createEmptyTimelineLine(),
  ];
}

/**
 * A single bar-prefixed metadata line for an inline note (used by callers
 * outside the session blocks).
 * @param {string} label - Label (e.g., 'executed', 'error')
 * @param {string} value - Value for the label
 * @returns {string} The rendered bar-prefixed line
 */
function sessionNoteLine(label, value) {
  return createTimelineLine(label, value);
}

/**
 * The plain session separator: a completely empty line. Agent sections are
 * separated by the T-shaped handoff separator block
 * (handoffSeparatorLines); this stays for non-agent seams.
 * @returns {string} The empty separator line
 */
function sessionSeparator() {
  return '';
}

/**
 * Build the final summary block drawn after all sessions: bar-prefixed
 * metadata lines for the final verdict, total tool calls with ok and failed
 * counts, the logged-targets and final-authority lines (folded in from the
 * CLI so nothing is re-printed — the mode is the single source of console
 * rendering), and the log directory path. No agent name is repeated as a
 * session header; the authority line carries the final authority target and
 * its verdict.
 * @param {object} summary - {verdict, total, ok, failed, logged, authority}
 *   where `logged` names the logged targets and `authority` carries the
 *   final authority target with its verdict (null when no agent ran)
 * @returns {string[]} The rendered summary lines
 */
function summaryLines(summary) {
  const { verdict, total, ok, failed, logged, authority, logDir } = summary;
  const lines = [
    createEmptyTimelineLine(),
    createTimelineLine('verdict', verdict),
    createTimelineLine('calls', `${total} (${ok} ok, ${failed} failed)`),
  ];
  if (logged) {
    lines.push(createTimelineLine('logged', logged));
  }
  if (authority) {
    lines.push(createTimelineLine('authority', authority));
  }
  lines.push(createTimelineLine('logs', logDir));
  return lines;
}

/**
 * A planned tool call on a branch of the nested style: the single-style
 * dollar command line under a git-log branch connector.
 * @param {string} name - Tool name
 * @param {string|null} args - Raw arguments JSON from the tool call
 * @param {{embedJson?: boolean}} [options] - Rendering options
 * @returns {string} The branch-rendered command line
 */
function nestedToolCallLine(name, args, options = {}) {
  return `${BRANCH_CONNECTOR} ${toolCallLine(name, args, options)}`;
}

/**
 * One executed result one level deeper under a nested connector: the branch
 * command line and its narration text sit on the `│` column and the closing
 * marker hangs off `│ └─` after the text.
 * @param {string} name - Tool name
 * @param {string|null} args - Raw arguments JSON from the tool call
 * @param {{ok: boolean, output: string}} result - Execution result
 * @param {{embedJson?: boolean}} [options] - Rendering options
 * @returns {string[]} The nested branch line, text lines and closing marker
 */
function nestedToolResultLines(name, args, result, options = {}) {
  const lines = toolResultLines(name, args, result, options);
  const markerLine = lines.at(-1);
  return [
    ...lines.slice(0, -1).map((line) => `${NESTED_RESULT_TEXT}${line}`),
    `${NESTED_RESULT_MARKER} ${markerLine}`,
  ];
}

/**
 * The agent's speech indented under the branch column (nested style).
 * @param {string} text - The agent's speech
 * @returns {string[]} The indented speech lines
 */
function nestedSpeechLines(text) {
  return speechLines(text).map((line) => `  ${line}`);
}

/**
 * The nested session footer: an elbow (`└─`) carrying the result marker and
 * the agent name once, with the verdict (or failure text) on the continuation
 * line indented under the elbow.
 * @param {string} target - Agent name
 * @param {boolean|string} verdict - Verdict name or settled boolean, naming
 *   the work actually done ('succeeded', 'failed', 'no progress')
 * @param {string} detail - Round detail, work note or failure text
 * @returns {string[]} The rendered elbow footer lines
 */
function nestedSessionFooterLines(target, verdict, detail) {
  const name = normalizeVerdict(verdict);
  const exitCode = name === 'succeeded' ? 0 : 1;
  const label = name === 'failed' ? 'error' : 'verdict';
  const value = detail ? `${name} — ${detail}` : name;
  return [
    `${FOOTER_ELBOW} ${getResultMarker(exitCode)} agent     ${target}`,
    `   ${label.padEnd(10)}${value}`,
  ];
}

/**
 * A failed round receipt on a branch of the nested style: the cross marker
 * on the branch, the failure text on the continuation column.
 * @param {number} round - The failed round number
 * @param {string} error - The failure text
 * @returns {string[]} The rendered branch marker line and failure text
 */
function nestedRoundFailureLines(round, error) {
  return [
    `${BRANCH_CONNECTOR} ${getResultMarker(1)}`,
    `${NESTED_RESULT_TEXT}${flattenText(`round ${round} failed — ${error || 'no error text'}`)}`,
  ];
}

/**
 * Wrap a narration sink so the spine invariant holds (docs/output-guidelines.md):
 * every dollar-prefixed command line is immediately preceded by a bar spine
 * line. When a speech block, footer, summary block or round-failure line sits
 * between a marker and the next command, one lead-in spine line is emitted
 * first; when the previous line is already a bar spine line nothing extra is
 * drawn. Idempotent, so an already-guarded sink passes through unchanged.
 * @param {(line: string) => void} note - The raw narration sink
 * @returns {(line: string) => void} The spine-guarded sink
 */
function spineGuardedNote(note) {
  return createSpineGuardedNote(note);
}

/**
 * Build the renderer set the mode narration draws from config: the timeline
 * style (single default, nested git-log-graph alternative) and embedded-JSON
 * rendering (default false — human-readable lines). Receipts, log files and
 * handoff behavior are untouched either way.
 * @param {object} [config] - Natural-language configuration (or {timelineStyle, embedJson})
 * @returns {object} Renderer functions {header, footer, speech, call, result, roundFailure, separator, noteLine, summary}
 */
function createRenderers(config = {}) {
  const embedJson = config.embedJson === true;
  const nested = config.timelineStyle === 'nested';
  return {
    embedJson,
    header: sessionHeaderLines,
    footer: nested ? nestedSessionFooterLines : sessionFooterLines,
    separator: sessionSeparator,
    handoffSeparator: handoffSeparatorLines,
    noOutput: noOutputLine,
    noteLine: sessionNoteLine,
    summary: summaryLines,
    speech: nested ? nestedSpeechLines : spineSpeechLines,
    spacedSpeech: nested ? nestedSpeechLines : spineSpeechLines,
    call: (name, args) =>
      nested
        ? nestedToolCallLine(name, args, { embedJson })
        : toolCallLine(name, args, { embedJson }),
    result: (name, args, result) =>
      nested
        ? nestedToolResultLines(name, args, result, { embedJson })
        : toolResultLines(name, args, result, { embedJson }),
    roundFailure: nested ? nestedRoundFailureLines : roundFailureLines,
  };
}

/**
 * Split plain text into trimmed, non-empty lines.
 * @param {string} text - Raw text
 * @returns {string[]} The lines, empties dropped
 */
function splitPlainLines(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/**
 * The full plain text of an executed tool result as lines: the
 * stdout/stderr/content/error text extracted from the JSON receipt with every
 * line kept (nothing recorded is dropped), or the plain rendering of the raw
 * output when it is not a receipt. Reuses the plain text helpers of this file
 * so the log narrates the same text the console narrates.
 * @param {string} output - Raw tool output (a JSON receipt or plain text)
 * @returns {string[]} The plain lines
 */
function plainResultBodyLines(output) {
  let parsed;
  try {
    parsed = JSON.parse(String(output ?? ''));
  } catch {
    parsed = null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return splitPlainLines(output);
  }
  const source = ['stdout', 'stderr', 'content', 'error'].find(
    (key) => typeof parsed[key] === 'string' && parsed[key].trim() !== ''
  );
  if (source) {
    return splitPlainLines(parsed[source]);
  }
  const plain = plainResultText(output, false);
  return plain === '' ? [] : [plain];
}

// Transcript layout: one banner per round, everything under it indented, and
// one clearly labeled appendix at the very end holding the raw response bodies
// instead of dumping each body inline between the rounds.
const ROUND_INDENT = '  ';
const DETAIL_INDENT = '    ';
const ROUND_BANNER = '--- Round';
const APPENDIX_MARKER = '=== Raw response bodies (appendix) ===';

/**
 * Render the human-readable agentic transcript for a target log: every round's
 * request (messages, thinking and planned tool calls), the response status,
 * the round thinking, and every executed tool result as plain text carrying
 * the exit code instead of its raw JSON receipt. The raw response bodies are
 * collected in one labeled appendix at the very end, so nothing recorded is
 * lost while the rounds read as a hierarchy.
 * @param {object} agent - {rounds, executed} from runAgentTarget
 * @returns {string[]} Log lines
 */
function renderAgentTranscript(agent) {
  const lines = ['', '=== Agentic execution transcript ==='];
  const bodies = [];
  for (const round of agent.rounds ?? []) {
    lines.push('', `${ROUND_BANNER} ${round.round} ---`);
    lines.push(`${ROUND_INDENT}Request messages:`);
    for (const message of round.request.messages) {
      if (message.role === 'tool') {
        lines.push(
          `${ROUND_INDENT}[tool ${message.name} -> ${message.tool_call_id}] ${message.content}`
        );
      } else {
        // The thinking the model returned for this message is recorded first,
        // whichever OpenAI-compatible reasoning field carried it, so the
        // trace can be recovered later.
        for (const field of THINKING_FIELDS) {
          const value = message[field];
          if (typeof value === 'string' && value !== '') {
            lines.push(`${ROUND_INDENT}[thinking] ${value}`);
          }
        }
        lines.push(`${ROUND_INDENT}[${message.role}] ${message.content}`);
        if (Array.isArray(message.tool_calls)) {
          for (const call of message.tool_calls) {
            lines.push(
              `${DETAIL_INDENT}tool_call ${call.function.name}(${call.function.arguments})`
            );
          }
        }
      }
    }
    lines.push(
      `${ROUND_INDENT}Response status: ${round.receipt.ok ? round.receipt.status : 'error'}`
    );
    if (round.receipt.error) {
      lines.push(`${ROUND_INDENT}Response error: ${round.receipt.error}`);
    }
    // The thinking the target returned for this round, captured from the
    // OpenAI-compatible reasoning field (reasoning_content, reasoning,
    // thinking) so Qwen's thinking is never lost from the log.
    if (round.reasoning) {
      lines.push(`${ROUND_INDENT}Round thinking: ${round.reasoning}`);
    }
    for (const result of round.toolResults) {
      const receiptCode = exitCodeOf(result.output);
      const code = receiptCode ?? (result.ok ? 0 : 1);
      lines.push(
        `${ROUND_INDENT}Executed ${result.name} (id ${result.tool_call_id}) ok=${result.ok}, exit_code=${code}:`
      );
      const plain = plainResultBodyLines(result.output);
      lines.push(
        ...(plain.length === 0
          ? [`${DETAIL_INDENT}(no output)`]
          : plain.map((line) => `${DETAIL_INDENT}${line}`))
      );
    }
    // The raw body is kept verbatim, just parked in the appendix.
    if (round.receipt.body) {
      bodies.push(
        `${ROUND_INDENT}Round ${round.round} response body:`,
        ...splitPlainLines(round.receipt.body).map(
          (line) => `${ROUND_INDENT}${line}`
        )
      );
    }
  }
  lines.push('', `Executed tool calls: ${(agent.executed ?? []).length}`);
  for (const entry of agent.executed ?? []) {
    lines.push(
      `${ROUND_INDENT}round ${entry.round}: ${entry.name} ok=${entry.ok} args=${entry.arguments}`
    );
  }
  if (bodies.length > 0) {
    lines.push('', APPENDIX_MARKER);
    lines.push(...bodies);
  }
  return lines;
}

export {
  agentVerdict,
  createRenderers,
  spineGuardedNote,
  handoffSeparatorLines,
  noOutputLine,
  NO_OUTPUT_MARKER,
  spineSpeechLines,
  TOOL_LABELS,
  nestedRoundFailureLines,
  nestedSessionFooterLines,
  nestedSpeechLines,
  nestedToolCallLine,
  nestedToolResultLines,
  narrationLines,
  outputLines,
  plainArgumentText,
  plainResultText,
  renderAgentTranscript,
  roundFailureLines,
  sessionFooterLines,
  sessionHeaderLines,
  sessionNoteLine,
  sessionSeparator,
  speechLines,
  summaryLines,
  toolCallLine,
  toolResultLines,
  flattenText,
};
