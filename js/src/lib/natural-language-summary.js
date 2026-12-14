/**
 * Summarization chaining for natural-language mode (issue #284).
 *
 * The experimental summarization chain (config.summarize): formal-ai
 * summarizes the combined run record, then qwen produces the final summary.
 * Plain chat completions, no tools. Each summarizing agent receives its
 * configured summarizing system prompt (agentSystemPrompts formalAi/qwen
 * summarizing) as the leading system message, so they summarize as defined.
 * The run record published beside the logs captures the task prompt and the
 * summarization prompts sent to formal-ai and qwen. The final summary prints
 * as plain text by default: no markdown formatting and no timeline spine
 * prefix, so each summary line is two symbols shorter than the
 * spine-prefixed rendering; `summaryFormat` ('markdown') and `summarySpine`
 * configure that.
 */

import path from 'node:path';

import {
  agentSystemPromptFor,
  targetBaseUrl,
  targetEnvFor,
} from './natural-language-config.js';
import { postChatMessages, responseText } from './natural-language-chat.js';
import { publishNewFile, timestamp } from './natural-language-store.js';

// Experimental summarization chaining (config.summarize): formal-ai summarizes
// the combined run record, then qwen produces the final summary. Plain chat
// completions, no tools.
const SUMMARY_INSTRUCTION =
  'Summarize the run record of this task. When the task expected a full reading of content, the summary reproduces that content completely. Summarize away the executed commands and tool noise. Keep the result short.';

// Build the combined run record: per target, the final answer, the executed
// tool calls with ok/failed status, and the failure text. When `prompts` is
// given, the record also captures the task prompt and the summarization
// prompts sent to formal-ai and qwen (and their configured summarizing
// system prompts), so the record carries both the task prompts and the
// summarization prompts.
function buildRunRecord(results, rejected, prompts = {}) {
  const sections = results.map((result) => {
    const calls = (result.executed ?? [])
      .map((call) => `- ${call.name} [${call.ok ? 'ok' : 'failed'}]`)
      .join('\n');
    const failure = result.error ? `failure: ${result.error}\n` : '';
    return [
      `### ${result.target}`,
      `status: ${result.ok ? 'ok' : 'failed'}`,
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
  const promptParts = [];
  if (typeof prompts.request === 'string' && prompts.request !== '') {
    promptParts.push(`task prompt:\n${prompts.request}`);
  }
  if (
    typeof prompts.formalAiPrompt === 'string' &&
    prompts.formalAiPrompt !== ''
  ) {
    promptParts.push(
      `summarization prompt sent to formal-ai:\n${prompts.formalAiPrompt}`
    );
  }
  if (
    typeof prompts.formalAiSystemPrompt === 'string' &&
    prompts.formalAiSystemPrompt !== ''
  ) {
    promptParts.push(
      `formal-ai summarizing system prompt:\n${prompts.formalAiSystemPrompt}`
    );
  }
  if (typeof prompts.qwenPrompt === 'string' && prompts.qwenPrompt !== '') {
    promptParts.push(
      `summarization prompt sent to qwen:\n${prompts.qwenPrompt}`
    );
  }
  if (
    typeof prompts.qwenSystemPrompt === 'string' &&
    prompts.qwenSystemPrompt !== ''
  ) {
    promptParts.push(
      `qwen summarizing system prompt:\n${prompts.qwenSystemPrompt}`
    );
  }
  if (promptParts.length > 0) {
    sections.push(promptParts.join('\n\n'));
  }
  return sections.join('\n\n');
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
// as defined. Returns {ok, text, error}.
async function askForSummary(baseUrl, target, prompt, options) {
  const { systemPrompt: rawSystemPrompt = '', ...requestOptions } = options;
  try {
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
    );
    if (receipt.ok) {
      return { ok: true, text: responseText(receipt.body), error: null };
    }
    const error = receipt.error || `status ${receipt.status}`;
    return { ok: false, text: '', error };
  } catch (error) {
    return { ok: false, text: '', error: error.message };
  }
}

// The experimental summarization chain: formal-ai summarizes the combined
// record (failure tolerated), then qwen gives the final summary from the
// formal-ai output, the qwen output, and the formal-ai summary when it
// succeeded. Each summarizing agent receives its configured summarizing
// system prompt (agentSystemPrompts formalAi/qwen summarizing) as the leading
// system message, so they summarize as defined. The run record published
// beside the logs captures the task prompt and the summarization prompts sent
// to formal-ai and qwen. The final summary prints as plain text by default
// (no markdown formatting, no timeline spine prefix; `summaryFormat` and
// `summarySpine` configure that), then the full log locations, and a
// convergence marker (did qwen add or change anything?).
async function runSummarizationChain({
  config,
  request,
  results,
  rejected,
  taskDir,
  stamp,
  renderer,
  note,
}) {
  const record = buildRunRecord(results, rejected);
  const norm = (text) =>
    String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  const answerOf = (name) =>
    results.find((entry) => entry.target === name)?.text?.trim() ?? '';
  // Step 1: formal-ai summarizes the combined record; failure is tolerated.
  const formalBaseUrl = targetBaseUrl('formal-ai', config);
  const formalPrompt = `${SUMMARY_INSTRUCTION}\n\nRun record:\n\n${record}`;
  const formalSystemPrompt = agentSystemPromptFor(
    'formal-ai',
    'summarizing',
    config
  );
  const formalSummary = formalBaseUrl
    ? await askForSummary(formalBaseUrl, 'formal-ai', formalPrompt, {
        timeoutMs: config.timeoutMs,
        env: targetEnvFor('formal-ai', config),
        systemPrompt: formalSystemPrompt,
      })
    : { ok: false, text: '', error: 'endpoint not configured' };
  // Step 2: qwen produces the final summary; no tools on either step.
  const qwenPrompt = [
    SUMMARY_INSTRUCTION,
    `Task: ${request}`,
    `Formal AI output:\n${answerOf('formal-ai') || '(no output)'}`,
    `Qwen output:\n${answerOf('qwen') || '(no output)'}`,
    ...(formalSummary.ok ? [`Formal AI summary:\n${formalSummary.text}`] : []),
  ].join('\n\n');
  const qwenBaseUrl = targetBaseUrl('qwen', config);
  const qwenSystemPrompt = agentSystemPromptFor('qwen', 'summarizing', config);
  const qwenSummary = qwenBaseUrl
    ? await askForSummary(qwenBaseUrl, 'qwen', qwenPrompt, {
        timeoutMs: config.timeoutMs,
        env: targetEnvFor('qwen', config),
        systemPrompt: qwenSystemPrompt,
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
  // The run record captures the task prompt and both summarization prompts
  // (and the configured summarizing system prompts), published beside the
  // logs so the prompts sent are always recoverable.
  try {
    publishNewFile(
      path.join(taskDir, `${stamp}.run-record.txt`),
      `${buildRunRecord(results, rejected, {
        request,
        formalAiPrompt: formalPrompt,
        formalAiSystemPrompt: formalSystemPrompt,
        qwenPrompt,
        qwenSystemPrompt,
      })}\n`
    );
  } catch {
    // Best-effort; the summary still prints.
  }
  // CLI: only the final summary, then always the full log location. The
  // summary is plain text by default: no markdown formatting and no timeline
  // spine prefix (summaryFormat / summarySpine configure that).
  const finalSummary = qwenSummary.ok ? qwenSummary.text : formalSummary.text;
  if (finalSummary.trim() !== '') {
    for (const line of renderSummaryLines(finalSummary, config)) {
      note(line);
    }
  }
  note(renderer.noteLine('task', taskDir));
  for (const result of results) {
    note(renderer.noteLine('log', `${result.target}: ${result.logPath}`));
  }
}
export {
  SUMMARY_INSTRUCTION,
  askForSummary,
  buildRunRecord,
  renderSummaryLines,
  runSummarizationChain,
  stripMarkdown,
};
