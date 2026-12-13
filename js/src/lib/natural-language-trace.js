/**
 * Trace handoff helpers for natural-language mode (issue #284).
 *
 * When the `handoffTrace` config option is enabled, the target that runs after
 * an agent target receives a compact trace of what the previous agent did:
 * every executed tool call with its ok/failed status, the agent's final answer
 * truncated to a reasonable length, and any failure text. The trace is
 * delivered as an additional system message placed before the user task
 * message, so the next agent sees the work already done and does not recheck
 * it. Plain target receipts are never handed off — only agent-target traces.
 *
 * These helpers live in a sibling module because
 * src/lib/natural-language-mode.js sits at the line cap enforced by
 * check-file-size, so the wiring in the mode file stays within budget.
 */

const { TRUNCATION_MARKER } = require('./natural-language-config');

const TRACE_ANSWER_BYTE_LIMIT = 2000;
const TRACE_FAILURE_BYTE_LIMIT = 500;

/**
 * Clamp text to a byte limit, appending a marker when the text was cut.
 * @param {string} text - Raw text
 * @param {number} limit - Maximum byte length kept
 * @returns {string} The clamped text
 */
function clampTraceText(text, limit) {
  const buffer = Buffer.from(String(text ?? ''), 'utf8');
  if (buffer.length <= limit) {
    return buffer.toString('utf8');
  }
  const head = buffer.subarray(0, limit).toString('utf8');
  return `${head}${TRUNCATION_MARKER}`;
}

/**
 * Build a compact trace of what one agent target did, for handoff to the
 * next target: every executed tool call with its name and ok/failed status,
 * the final answer truncated, and any failure text. Only agent-target traces
 * are built — plain receipts stay as they are.
 * @param {string} target - Agent name
 * @param {object} agent - {receipt, executed} from runAgentTarget
 * @param {string} text - The agent's final answer text
 * @param {boolean} settled - Whether the agent settled with a final answer
 * @returns {string} The trace text for the system message
 */
function buildTrace(target, agent, text, settled) {
  const lines = [
    `Trace of previous target ${target}${settled ? '' : ' (time budget elapsed without settling)'}.`,
  ];
  const executed = agent?.executed ?? [];
  if (executed.length === 0) {
    lines.push('No tool calls were executed.');
  } else {
    for (const entry of executed) {
      lines.push(`- ${entry.name}: ${entry.ok ? 'ok' : 'failed'}`);
    }
  }
  if (text) {
    lines.push(
      `Final answer: ${clampTraceText(text, TRACE_ANSWER_BYTE_LIMIT)}`
    );
  }
  const error = agent?.receipt?.error;
  if (error) {
    lines.push(`Failure: ${clampTraceText(error, TRACE_FAILURE_BYTE_LIMIT)}`);
  }
  if (settled === false && !error) {
    lines.push('Failure: the agent ran out of time without settling.');
  }
  lines.push(
    'Do not recheck this work; it is already done. Continue only with what remains.'
  );
  return lines.join('\n');
}

/**
 * Build the trace system message for the next target: a compact trace of what
 * the previous agent target did (tool calls with ok/failed status, truncated
 * final answer, failure text), or null when handoff is disabled or the
 * previous target was a plain target with no agent trace. The message is
 * placed before the user task message so the next agent sees the work already
 * done and does not recheck it.
 * @param {string|null} target - Previous agent name, or null for no handoff
 * @param {object} agent - {receipt, executed} from runAgentTarget
 * @param {string} text - The agent's final answer text
 * @param {boolean} settled - Whether the agent settled with a final answer
 * @returns {{role: 'system', content: string}|null} The system message
 */
function handoffMessage(target, agent, text, settled) {
  if (!target || !agent) {
    return null;
  }
  return { role: 'system', content: buildTrace(target, agent, text, settled) };
}

module.exports = {
  TRACE_ANSWER_BYTE_LIMIT,
  TRACE_FAILURE_BYTE_LIMIT,
  buildTrace,
  clampTraceText,
  handoffMessage,
};
