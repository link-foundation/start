/**
 * Chat-completions request helpers for natural-language mode (issue #284).
 *
 * The client module exceeds the line budget with the plan-execute-feed loop,
 * the tool executors and the console narration, so the request helpers live
 * here: one POST to a target's OpenAI-compatible chat completions endpoint
 * with a time and size limit, a single-turn wrapper for the plain
 * question-answering path, the tool-call argument parser and the per-target
 * continuation nudge. Receipts are byte-identical to the shapes built before
 * the extraction; only their home module changed.
 */

const { AbortController, setTimeout, clearTimeout } = globalThis;
import { DEFAULT_TIMEOUT_MS } from './natural-language-config.js';

const DEFAULT_CHAT_PATH = '/chat/completions';
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * POST one chat completion to a target endpoint with a time and size limit.
 * @param {string} baseUrl - Target base URL
 * @param {string} target - Target model
 * @param {Array<object>} messages - Conversation messages
 * @param {object} [options] - Options
 * @param {number} [options.timeoutMs] - Request time limit
 * @param {Array<object>} [options.tools] - Advertised tool set (agentic mode)
 * @param {string} [options.toolChoice] - Tool choice ('auto' enables planning)
 * @param {object} [options.env] - Environment variables declared for the target
 *   (sent as the `env` body field when non-empty; the formal-ai endpoint
 *   accepts the extra field, verified against /api/openai/v1/chat/completions)
 * @returns {Promise<object>} Receipt {ok, status, body, error}
 */
async function postChatMessages(baseUrl, target, messages, options = {}) {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, tools, toolChoice, env } = options;
  if (!baseUrl) {
    return {
      ok: false,
      status: null,
      body: '',
      error: 'endpoint not configured',
    };
  }
  const url = `${baseUrl.replace(/\/+$/, '')}${DEFAULT_CHAT_PATH}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const payload = { model: target, messages };
    if (Array.isArray(tools) && tools.length > 0) {
      payload.tools = tools;
      payload.tool_choice = toolChoice || 'auto';
    }
    // A target's declared environment rides in the request body. Empty is
    // omitted so the plain request shape stays byte-identical.
    if (env !== undefined && env !== null && Object.keys(env).length > 0) {
      payload.env = { ...env };
    }
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: options.signal
        ? globalThis.AbortSignal.any([options.signal, controller.signal])
        : controller.signal,
    });
    const chunks = [];
    let bytes = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > MAX_RESPONSE_BYTES) {
          controller.abort();
          throw new Error('response too large');
        }
        chunks.push(chunk);
      }
    }
    const body = new globalThis.TextDecoder().decode(Buffer.concat(chunks));
    return { ok: response.ok, status: response.status, body, error: null };
  } catch (error) {
    return { ok: false, status: null, body: '', error: error.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST one single-turn chat completion to a target endpoint.
 * @param {string} baseUrl - Target base URL
 * @param {string} target - Target model
 * @param {string} request - Task text
 * @param {object} [options] - Options (see postChatMessages)
 * @param {object|null} [options.traceMessage] - A trace system message placed
 *   before the user task message so the target sees what was already done
 * @param {object} [options.env] - Environment variables declared for the target
 * @returns {Promise<object>} Receipt {ok, status, body, error}
 */
function postChatCompletion(baseUrl, target, request, options = {}) {
  const { traceMessage: trace = null, ...requestOptions } = options;
  const messages = [];
  if (trace) {
    messages.push(trace);
  }
  messages.push({ role: 'user', content: request });
  return postChatMessages(baseUrl, target, messages, requestOptions);
}

// Parse a tool call's JSON arguments, tolerating malformed input.
function parseToolCallArguments(call) {
  try {
    const parsed = JSON.parse(call?.function?.arguments ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

// Continuation nudge after a tool round: formal-ai's planner matches its seeded
// `agentic_continuation` cue as a whole message and restores the task from
// history, so it gets the bare cue; other targets get the task restated so the
// work to continue is unambiguous.
function continuationNudge(target, request) {
  if (target === 'formal-ai') {
    return 'please continue';
  }
  return `The task is not complete yet. The task is: "${request}". Continue executing it with the tools until every part of the task has actually been done. When the whole task is finished, give the final answer.`;
}

/**
 * Display text for a target response: the chat message content when the body
 * is an OpenAI-shaped JSON reply, otherwise the raw body text.
 * @param {string} body - Raw response body
 * @returns {string} The display text, trimmed
 */
function responseText(body) {
  if (!body) {
    return '';
  }
  try {
    const parsed = JSON.parse(body);
    const content = parsed?.choices?.[0]?.message?.content;
    if (typeof content === 'string') {
      return content.trim();
    }
  } catch {
    // Not JSON; the endpoint returned plain text.
  }
  return body.trim();
}

export {
  DEFAULT_CHAT_PATH,
  MAX_RESPONSE_BYTES,
  continuationNudge,
  parseToolCallArguments,
  postChatCompletion,
  postChatMessages,
  responseText,
};
