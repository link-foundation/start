/**
 * Request-context bounding for the executing agent (issue #284).
 *
 * The agent loop resends the whole dialog on every round, so a long task grows
 * the request until the target refuses it: one qwen round failed at 196917
 * tokens against its 196608-token limit. `boundAgentMessages` keeps every
 * request under a safe character budget (the `agentContextBudget` config key,
 * `START_NL_AGENT_CONTEXT_BUDGET`, default
 * DEFAULT_AGENT_CONTEXT_BUDGET) by bounding the assembled messages in three
 * escalating phases:
 *
 *   1. Reasoning content (`reasoning_content`, `reasoning`, `thinking`) is
 *      stripped from assistant messages outside the recent window. The model's
 *      thinking is already recorded in the per-target log, so dropping it from
 *      the request costs nothing for the record.
 *   2. Older tool results are compacted: the message stays in place (its
 *      `tool_call_id` and `name` must keep pairing with the assistant
 *      tool-call message) but its content becomes a short pruned marker.
 *   3. If the request is still over budget, whole older rounds are dropped,
 *      oldest first: an assistant tool-call message goes together with the tool
 *      results that answer it, so no pairing is ever left dangling, and
 *      continuation nudges go on their own.
 *   4. If a single recent tool result still exceeds the budget on its own,
 *      the largest contents are clamped in place (unpinned first, largest
 *      first) so the request always fits the connected model's window.
 *
 * Never dropped in any phase: the system message (the configured executing
 * prompt), the handoff trace (also a system message) and the original task
 * prompt (the first user message). The most recent rounds are kept byte-exact
 * so the target keeps the thread it is working on.
 *
 * These helpers live in a sibling module because the mode module already sits
 * near the line cap enforced by check-file-size.
 */

import { DEFAULT_AGENT_CONTEXT_BUDGET } from './natural-language-config.js';
import { THINKING_FIELDS } from './natural-language-trace.js';

// Messages kept byte-exact at the tail of the request: two rounds of one
// planned call each (assistant message, tool result, continuation nudge) is
// enough for the target to keep the thread it is working on.
const CONTEXT_KEEP_MESSAGES = 8;

// Marker replacing the content of an older tool result.
const PRUNED_TOOL_RESULT = '[pruned older tool result';

// Marker replacing the clamped tail of an oversized content (final phase).
const CLAMPED_CONTENT = '[clamped to the context window]';

/**
 * The safe request budget (characters) for one agent round: the configured
 * `agentContextBudget`, or the default when the config declares none.
 * @param {object} [config] - Natural-language configuration
 * @returns {number} The budget in characters
 */
function agentContextBudgetFor(config) {
  const parsed = Number(config?.agentContextBudget);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_AGENT_CONTEXT_BUDGET;
}

/**
 * Characters one message contributes to the assembled request: its JSON is the
 * text the endpoint actually receives, so it is the size that matters.
 * @param {object} message - One chat message
 * @returns {number} The message size in characters
 */
function messageCharacters(message) {
  try {
    return JSON.stringify(message ?? '').length;
  } catch {
    return String(message?.content ?? '').length;
  }
}

/**
 * Total characters of an assembled request.
 * @param {object[]} messages - Chat messages
 * @returns {number} The request size in characters
 */
function contextCharacters(messages) {
  return messages.reduce(
    (total, message) => total + messageCharacters(message),
    0
  );
}

/**
 * Indices that must survive bounding: every system message (the executing
 * system prompt and the handoff trace) and the original task prompt (the first
 * user message). Later user messages are continuation nudges, which may go.
 * @param {object[]} messages - Chat messages
 * @returns {Set<number>} The pinned indices
 */
function pinnedIndexes(messages) {
  const pinned = new Set();
  let taskSeen = false;
  messages.forEach((message, index) => {
    if (message?.role === 'system') {
      pinned.add(index);
      return;
    }
    if (!taskSeen && message?.role === 'user') {
      pinned.add(index);
      taskSeen = true;
    }
  });
  return pinned;
}

/**
 * Strip reasoning content from assistant messages outside the recent window.
 * @param {object[]} messages - Chat messages
 * @param {number} keepFrom - First index kept byte-exact
 * @returns {object[]} The messages without older reasoning
 */
function withoutReasoning(messages, keepFrom) {
  return messages.map((message, index) => {
    if (index >= keepFrom || message?.role !== 'assistant') {
      return message;
    }
    const stripped = { ...message };
    for (const field of THINKING_FIELDS) {
      delete stripped[field];
    }
    return stripped;
  });
}

/**
 * Compact older tool results into a short pruned marker. The message keeps its
 * role, `tool_call_id` and `name` so it still pairs with the assistant
 * tool-call message that asked for it.
 * @param {object[]} messages - Chat messages
 * @param {number} keepFrom - First index kept byte-exact
 * @returns {object[]} The messages with older tool results compacted
 */
function compactToolResults(messages, keepFrom) {
  return messages.map((message, index) => {
    if (index >= keepFrom || message?.role !== 'tool') {
      return message;
    }
    const name = typeof message.name === 'string' ? message.name : 'tool';
    return {
      role: 'tool',
      tool_call_id: message.tool_call_id ?? null,
      name,
      content: `${PRUNED_TOOL_RESULT}: ${name}]`,
    };
  });
}

/**
 * Drop the oldest droppable round: an assistant tool-call message together
 * with the tool results answering it (so no pairing is left dangling), or, when
 * no such round is left, the oldest continuation nudge. Pinned indices and the
 * recent window are never touched.
 * @param {object[]} messages - Chat messages
 * @param {Set<number>} pinned - Indices that must survive
 * @param {number} keepFrom - First index kept byte-exact
 * @returns {object[]} The messages with the oldest round dropped
 */
function dropOldestRound(messages, pinned, keepFrom) {
  for (let index = 0; index < keepFrom; index += 1) {
    if (pinned.has(index) || messages[index]?.role !== 'assistant') {
      continue;
    }
    const removed = new Set([index]);
    for (let at = index + 1; at < messages.length; at += 1) {
      if (messages[at]?.role !== 'tool') {
        break;
      }
      removed.add(at);
    }
    return messages.filter((_, at) => !removed.has(at));
  }
  for (let index = 0; index < keepFrom; index += 1) {
    if (!pinned.has(index)) {
      return messages.filter((_, at) => at !== index);
    }
  }
  return messages;
}

/**
 * Clamp oversized contents so a single message can never blow the budget.
 * Phases 1-3 compact or drop whole rounds; what they cannot fix is one
 * oversized recent message (a huge tool result kept byte-exact with its round)
 * that exceeds the budget on its own. When that happens, the largest unpinned
 * contents are clamped (largest first) until the request fits the connected
 * model's window. Pinned messages (the system prompt, the handoff trace and
 * the task prompt) are never touched, and when no single message is oversized
 * the bounded list is returned as is — older rounds were already dropped, and
 * the newest round stays byte-exact.
 * @param {object[]} messages - The bounded messages (cloned)
 * @param {number} limit - Character budget
 * @returns {object[]} The clamped messages
 */
function clampOversizedContents(messages, limit) {
  const oversized = (list) =>
    list.some(
      (message, index) =>
        typeof message?.content === 'string' &&
        message.content.length > limit &&
        !pinnedIndexes(list).has(index)
    );
  if (!oversized(messages)) {
    return messages;
  }
  const total = () => contextCharacters(messages);
  const pinned = pinnedIndexes(messages);
  const order = messages
    .map((_, index) => index)
    .filter((index) => !pinned.has(index))
    .sort(
      (a, b) => messageCharacters(messages[b]) - messageCharacters(messages[a])
    );
  for (const index of order) {
    if (total() <= limit && !oversized(messages)) {
      break;
    }
    const message = messages[index];
    if (typeof message?.content !== 'string') {
      continue;
    }
    const keep = Math.max(0, message.content.length - (total() - limit) - 48);
    if (keep >= message.content.length) {
      continue;
    }
    messages[index] = {
      ...message,
      content: `${message.content.slice(0, keep)}\n${CLAMPED_CONTENT}`,
    };
  }
  return messages;
}

/**
 * Bound one agent round's assembled messages to the safe character budget,
 * keeping the system message, the handoff trace, the original task prompt and
 * the most recent rounds intact. Returns a copy: the caller's history is never
 * modified, so later rounds and the log still hold the full transcript.
 * @param {object[]} messages - The assembled request messages
 * @param {number} [budget] - Safe character budget (config agentContextBudget)
 * @param {number} [keepMessages] - Trailing messages kept byte-exact
 * @returns {object[]} The bounded request messages
 */
function boundAgentMessages(
  messages,
  budget,
  keepMessages = CONTEXT_KEEP_MESSAGES
) {
  if (!Array.isArray(messages)) {
    return [];
  }
  const limit = agentContextBudgetFor({ agentContextBudget: budget });
  let current = messages.map((message) => ({ ...message }));
  if (contextCharacters(current) <= limit) {
    return current;
  }
  const recentStart = () => Math.max(0, current.length - keepMessages);
  current = withoutReasoning(current, recentStart());
  if (contextCharacters(current) <= limit) {
    return current;
  }
  current = compactToolResults(current, recentStart());
  // Escalating phase: whole older rounds go, oldest first, until the request
  // fits or nothing droppable is left (pinned text alone may exceed the budget).
  for (let dropped = 0; dropped < current.length; dropped += 1) {
    if (contextCharacters(current) <= limit) {
      break;
    }
    const next = dropOldestRound(
      current,
      pinnedIndexes(current),
      recentStart()
    );
    if (next.length === current.length) {
      break;
    }
    current = next;
  }
  // Final phase: a single recent tool result can still exceed the budget on
  // its own; clamp the largest contents so the request fits the window.
  return clampOversizedContents(current, limit);
}

export {
  CONTEXT_KEEP_MESSAGES,
  PRUNED_TOOL_RESULT,
  agentContextBudgetFor,
  boundAgentMessages,
  compactToolResults,
  contextCharacters,
  dropOldestRound,
  messageCharacters,
  pinnedIndexes,
  withoutReasoning,
};
