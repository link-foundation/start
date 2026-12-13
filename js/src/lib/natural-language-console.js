/**
 * Rendering helpers for natural-language mode (issue #284).
 *
 * Renderers live here so the client modules stay within the line budget:
 *
 * * The byte-exact agentic transcript for a target's log file
 *   (renderAgentTranscript) — unchanged output, extracted for size.
 * * The console narration, in two selectable timeline styles:
 *
 *   - single (default): the one-layer timeline the main start command draws
 *     via output-blocks.js. A bar (`│`) prefixes metadata lines with
 *     10-char padded labels, a dollar (`$`) prefixes tool command lines, and
 *     result markers (`✓` / `✗`) appear directly after the command they
 *     close. Agent speech is printed as plain un-prefixed lines. Nothing
 *     nests: no branch connectors, no indented sub-timelines.
 *   - nested: a git-log-graph style renderer restored as an alternative —
 *     the session header sits on the bar spine, tool call lines sit on a
 *     branch (`├─ $ …`), each result sits one level deeper under a nested
 *     connector (`│ └─` marker, `│` continuation text), speech is indented,
 *     and the session closes with an elbow footer (`└─ ✓ …`) carrying the
 *     verdict.
 *
 * Spacing follows the issue-96 timeline example: an empty bar line separates
 * the session header metadata from the first command line, the command line is
 * followed by its output lines, then the check/cross marker, then the bar
 * metadata lines, and an empty bar line separates sessions. Blank bar lines
 * appear around multi-line output exactly like the example.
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

const {
  createTimelineLine,
  createEmptyTimelineLine,
  createCommandLine,
  getResultMarker,
} = require('./output-blocks');

// Branch connectors for the nested (git-log-graph) timeline style.
const BRANCH_CONNECTOR = '├─';
const NESTED_RESULT_MARKER = '│ └─';
const NESTED_RESULT_TEXT = '│    ';
const FOOTER_ELBOW = '└─';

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

/**
 * Truncate text to a bounded width, marking the cut with an ellipsis. Newlines
 * collapse to spaces so the result stays a single timeline line.
 * @param {string} text - Raw text
 * @param {number} [width] - Maximum characters kept
 * @returns {string} Single-line truncated text
 */
function truncateText(text, width = 200) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length <= width ? flat : `${flat.slice(0, width)}…`;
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
 * The label after the dollar: the tool name plus either the raw (truncated)
 * arguments JSON or — when embedJson is false — the plain most meaningful
 * argument value with no raw JSON.
 * @param {string} name - Tool name
 * @param {string|null} args - Raw arguments JSON from the tool call
 * @param {boolean} embedJson - Keep the raw JSON rendering
 * @returns {string} The rendered label
 */
function callLabel(name, args, embedJson) {
  const label = TOOL_LABELS[name] ?? name;
  if (embedJson) {
    const argsText = truncateText(args);
    return argsText && argsText !== 'null' ? `${label} ${argsText}` : label;
  }
  const plain = plainArgumentText(args);
  return plain ? `${label} ${truncateText(plain)}` : label;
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
 * @param {string} target - Agent name
 * @param {boolean} ok - Whether the agent's run settled successfully
 * @param {string} detail - Round detail or failure text
 * @returns {string[]} The rendered footer lines
 */
function sessionFooterLines(target, ok, detail) {
  const exitCode = ok ? 0 : 1;
  const label = ok ? 'verdict' : 'error';
  const verdict = ok ? 'succeeded' : 'failed';
  const value = detail ? `${verdict} — ${detail}` : verdict;
  return [
    getResultMarker(exitCode),
    createTimelineLine('agent', target),
    createTimelineLine(label, value),
  ];
}

/**
 * The agent's speech as plain un-prefixed lines, shown when it happens.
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
 * Narrate one planned tool call as a dollar-prefixed command line: the tool
 * name plus either its raw (truncated) arguments JSON (embedJson true) or —
 * the default — its most meaningful argument value with no raw JSON, bounded
 * at ~200 characters.
 * @param {string} name - Tool name
 * @param {string|null} args - Raw arguments JSON from the tool call
 * @param {{embedJson?: boolean}} [options] - Rendering options
 * @returns {string} The rendered command line
 */
function toolCallLine(name, args, options = {}) {
  return createCommandLine(callLabel(name, args, options.embedJson === true));
}

/**
 * Narrate one executed tool call's result: its output narration lines
 * first — the plain stdout/stderr text from the JSON receipt by default, or
 * the raw lines when embedJson is true — then the check or cross marker
 * that closes the call. A failed result also carries the exit code on its
 * marker line when the receipt has one.
 * @param {{ok: boolean, output: string}} result - Execution result
 * @param {{embedJson?: boolean}} [options] - Rendering options
 * @returns {string[]} The rendered narration lines and the closing marker
 */
function toolResultLines(result, options = {}) {
  const exitCode = result?.ok ? 0 : (exitCodeOf(result?.output) ?? 1);
  const marker = getResultMarker(exitCode);
  const note =
    !result?.ok && exitCodeOf(result?.output) !== null
      ? `exit ${exitCodeOf(result?.output)}`
      : null;
  const markerLine = note ? `${marker} ${note}` : marker;
  // The documented issue-96 shape: the output lines first, then the
  // check/cross marker that closes the call, then the metadata lines.
  return [
    ...outputLines(result?.output, options.embedJson === true),
    markerLine,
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
  const lines = narrationLines(output, embedJson);
  if (lines.length === 0) {
    return [];
  }
  // A single-line result sits tight under its command; multi-line output is
  // surrounded by empty bar lines so the block reads as its own output.
  if (lines.length === 1) {
    return [truncateText(lines[0])];
  }
  return ['', ...lines.map((line) => truncateText(line)), ''];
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
    getResultMarker(1),
    truncateText(`round ${round} failed — ${error || 'no error text'}`),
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
 * An empty bar line separating two session blocks.
 * @returns {string} The empty timeline line
 */
function sessionSeparator() {
  return createEmptyTimelineLine();
}

/**
 * Build the final summary block drawn after all sessions: bar-prefixed
 * metadata lines for the final verdict, total tool calls with ok and failed
 * counts, and the log directory path. No agent name is repeated here.
 * @param {object} summary - {verdict, total, ok, failed, logDir}
 * @returns {string[]} The rendered summary lines
 */
function summaryLines({ verdict, total, ok, failed, logDir }) {
  return [
    createEmptyTimelineLine(),
    createTimelineLine('verdict', verdict),
    createTimelineLine('calls', `${total} (${ok} ok, ${failed} failed)`),
    createTimelineLine('logs', logDir),
  ];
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
 * One executed result one level deeper under a nested connector: its
 * narration text sits on the `│` column and the closing marker hangs off
 * `│ └─` after the text.
 * @param {{ok: boolean, output: string}} result - Execution result
 * @param {{embedJson?: boolean}} [options] - Rendering options
 * @returns {string[]} The nested text lines and the closing marker line
 */
function nestedToolResultLines(result, options = {}) {
  const lines = toolResultLines(result, options);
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
 * @param {boolean} ok - Whether the agent's run settled successfully
 * @param {string} detail - Round detail or failure text
 * @returns {string[]} The rendered elbow footer lines
 */
function nestedSessionFooterLines(target, ok, detail) {
  const exitCode = ok ? 0 : 1;
  const label = ok ? 'verdict' : 'error';
  const verdict = ok ? 'succeeded' : 'failed';
  const value = detail ? `${verdict} — ${detail}` : verdict;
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
    `${NESTED_RESULT_TEXT}${truncateText(`round ${round} failed — ${error || 'no error text'}`)}`,
  ];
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
    noteLine: sessionNoteLine,
    summary: summaryLines,
    speech: nested ? nestedSpeechLines : speechLines,
    call: (name, args) =>
      nested
        ? nestedToolCallLine(name, args, { embedJson })
        : toolCallLine(name, args, { embedJson }),
    result: (result) =>
      nested
        ? nestedToolResultLines(result, { embedJson })
        : toolResultLines(result, { embedJson }),
    roundFailure: nested ? nestedRoundFailureLines : roundFailureLines,
  };
}

/**
 * Render the byte-exact agentic transcript for a target log: every round's
 * request, response, planned tool calls and executed results.
 * @param {object} agent - {rounds, executed} from runAgentTarget
 * @returns {string[]} Log lines
 */
function renderAgentTranscript(agent) {
  const lines = ['', '=== Agentic execution transcript ==='];
  for (const round of agent.rounds ?? []) {
    lines.push('', `--- Round ${round.round} ---`);
    lines.push('Request messages:');
    for (const message of round.request.messages) {
      if (message.role === 'tool') {
        lines.push(
          `  [tool ${message.name} -> ${message.tool_call_id}] ${message.content}`
        );
      } else if (Array.isArray(message.tool_calls)) {
        lines.push(`  [${message.role}] ${message.content}`);
        for (const call of message.tool_calls) {
          lines.push(
            `    tool_call ${call.function.name}(${call.function.arguments})`
          );
        }
      } else {
        lines.push(`  [${message.role}] ${message.content}`);
      }
    }
    lines.push(
      `Response status: ${round.receipt.ok ? round.receipt.status : 'error'}`
    );
    if (round.receipt.error) {
      lines.push(`Response error: ${round.receipt.error}`);
    }
    if (round.receipt.body) {
      lines.push('Response body:');
      lines.push(round.receipt.body);
    }
    for (const result of round.toolResults) {
      lines.push(
        `Executed ${result.name} (id ${result.tool_call_id}) ok=${result.ok}:`
      );
      lines.push(result.output);
    }
  }
  lines.push('', `Executed tool calls: ${(agent.executed ?? []).length}`);
  for (const entry of agent.executed ?? []) {
    lines.push(
      `  round ${entry.round}: ${entry.name} ok=${entry.ok} args=${entry.arguments}`
    );
  }
  return lines;
}

module.exports = {
  createRenderers,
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
  truncateText,
};
