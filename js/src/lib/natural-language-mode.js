/**
 * Natural-language-mode execution for start-command (issue #284).
 *
 * The task is passed to the configured targets (formal-ai and/or qwen), saving
 * one log per target into a per-task folder named from the task; each target is
 * called through its OpenAI-compatible chat completions endpoint when
 * configured. The mode is the single source of console rendering: it streams
 * every session, the summary block and the final authority answer. With
 * `config.summarize` (experimental) streaming and the summary block are
 * silenced and a two-step summarization chain (formal-ai, then qwen; no
 * tools) prints only its final summary plus the log locations. Each
 * summarization request is dispatched through agent-commander by default,
 * like the agentic path; the direct chat-completions post stays available
 * as the `summaryTransport: 'http'` opt-in and the fallback, never the
 * default.
 *
 * Agent targets receive the task with the agentic tool set advertised; each
 * planned call is executed here (shell, file read, file write) and fed back
 * until the target stops planning. Agent targets are opt-in (`agentTargets` /
 * START_NL_AGENT_TARGETS); every round is logged byte-exact for the record.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_AGENT_TARGETS,
  DEFAULT_AGENT_TIME_BUDGET_MS,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_AGENT_CONTEXT_BUDGET,
  SLUG_BYTE_LIMIT,
  TRUNCATION_MARKER,
  agentModelsFor,
  agentSystemPromptFor,
  slugifyRequest,
  slugTruncated,
  targetBaseUrl,
  targetEnvFor,
} from './natural-language-config.js';
// Rendering helpers live in the sibling module (line budget).
import {
  agentVerdict,
  createRenderers,
  renderAgentTranscript,
  sessionHeaderLines,
  spineGuardedNote,
} from './natural-language-console.js';
// Chat-completions and trace handoff helpers live in sibling modules.
import {
  continuationNudge,
  parseToolCallArguments,
  postChatCompletion,
  postChatMessages,
  responseText,
} from './natural-language-chat.js';
import {
  completedTools,
  dispatchAgentRound,
  effectiveContextBudget,
  opencodeConfigPath,
  readOpenCodeModelLimits,
  readPiModelLimits,
  resolveAgentCommander,
} from './natural-language-agent-commander.js';
import {
  SUMMARY_INSTRUCTION,
  buildRunRecord,
  createStreamLog,
  planSummaryParts,
  renderSummaryLines,
  runSummarizationChain,
  splitIntoParts,
  stripMarkdown,
  summarizeContent,
} from './natural-language-summary.js';
import {
  handoffMessage,
  reasoningTextOf,
  THINKING_FIELDS,
} from './natural-language-trace.js';
// Request-context bounding lives in the sibling module (line budget).
import {
  PRUNED_TOOL_RESULT,
  agentContextBudgetFor,
  boundAgentMessages,
  contextCharacters,
} from './natural-language-context.js';
// Task-folder storage lives in the sibling module (line budget).
import {
  accumulateTaskFolder,
  agentLog,
  claimTaskDir,
  fileStamp,
  publishNewFile,
  resolveDatasetDir,
  resolveLogDir,
  timestamp,
} from './natural-language-store.js';

import {
  AGENT_TOOLS,
  DEFAULT_COMMAND_TIMEOUT_MS,
  executeToolCall,
} from './natural-language-tools.js';

// The first choice's assistant message from a chat-completions body, or null.
function assistantMessageOf(body) {
  try {
    const parsed = JSON.parse(body);
    const message = parsed?.choices?.[0]?.message;
    const calls = message?.tool_calls ?? [];
    if (
      !message ||
      typeof message !== 'object' ||
      Array.isArray(message) ||
      !Array.isArray(calls) ||
      calls.some((call) => typeof call?.function?.name !== 'string')
    ) {
      return null;
    }
    return message;
  } catch {
    return null;
  }
}

// Retain complete round records until settlement or a time, round or history limit.
async function runAgentTarget(baseUrl, target, request, options = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    timeBudgetMs = DEFAULT_AGENT_TIME_BUDGET_MS,
    maxRounds = DEFAULT_MAX_ROUNDS,
    cwd = process.cwd(),
    note: rawNote = () => {},
    renderer = createRenderers({}),
    traceMessage: trace = null,
    env = null,
    systemPrompt: rawSystemPrompt = '',
    contextBudget: rawBudget = DEFAULT_AGENT_CONTEXT_BUDGET,
    agentCommander: commanderOption,
    modelLimits: limitsOption,
    agentModel: modelPattern = null,
    piModelLimits: piLimitsOption = null,
  } = options;
  const commander =
    typeof commanderOption === 'string'
      ? resolveAgentCommander(commanderOption)
      : (commanderOption ?? resolveAgentCommander());
  const modelLimits = limitsOption ?? readOpenCodeModelLimits();
  // Never exceed the connected model's window (qwen and pi bounded,
  // formal-ai not): the pi target's ceiling comes from its dispatched model
  // pattern against the pi model definitions.
  const contextBudget = effectiveContextBudget(
    target,
    rawBudget,
    modelLimits,
    piLimitsOption,
    modelPattern
  );
  // Spine invariant (docs/output-guidelines.md).
  const note = spineGuardedNote(rawNote);
  const messages = [];
  if (typeof rawSystemPrompt === 'string' && rawSystemPrompt !== '') {
    messages.push({ role: 'system', content: rawSystemPrompt });
  }
  if (trace) {
    messages.push(trace);
  }
  messages.push({ role: 'user', content: request });
  const rounds = [];
  const executed = [];
  // Per-target progress counts plus the final speech (verdict input).
  let okCalls = 0;
  let failedCalls = 0;
  let finalSpeech = '';
  // The loop always runs at least once and assigns receipt before it is read.
  let receipt;
  // Settled: ok receipt with no tool calls; else unsettled.
  let settled = false;
  let stopReason = null;
  const deadline = Date.now() + timeBudgetMs;
  const historyLimit = options.agentHistoryBytes ?? 32 * 1024 * 1024;
  let roundNumber = 0;
  let historyBytes = 0;
  for (;;) {
    roundNumber += 1;
    const requestMessages = boundAgentMessages(messages, contextBudget);
    if (contextCharacters(requestMessages) > contextBudget) {
      stopReason = 'context-budget';
      receipt = {
        ok: false,
        status: null,
        body: '',
        error: 'required messages exceed the context budget',
      };
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      stopReason = 'time-budget';
      receipt ??= {
        ok: false,
        status: null,
        body: '',
        error: 'time budget elapsed',
      };
      break;
    }
    receipt = await dispatchAgentRound(
      commander,
      postChatMessages,
      baseUrl,
      target,
      requestMessages,
      {
        timeoutMs: Math.min(timeoutMs, remaining),
        tools: AGENT_TOOLS,
        toolChoice: 'auto',
        env,
        cwd,
        // The declared model pattern for this target (pi), null otherwise.
        agentModel: modelPattern,
        agentCommanderProtocol: options.agentCommanderProtocol,
        agentCleanup: options.agentCleanup,
        agentMaxOutputBytes: options.agentMaxOutputBytes,
        signal: options.signal,
      }
    );
    const message = receipt.ok ? assistantMessageOf(receipt.body) : null;
    if (receipt.ok && !message) {
      receipt = { ...receipt, ok: false, error: 'invalid assistant response' };
    }
    if (!receipt.ok && !receipt.error) {
      receipt.error = `HTTP status ${receipt.status}`;
    }
    const calls = receipt.ok ? (message.tool_calls ?? []) : [];
    const historical = receipt.native ? completedTools(receipt.body) : null;
    const round = {
      round: roundNumber,
      request: { messages: requestMessages.map((entry) => ({ ...entry })) },
      receipt,
      // The model's thinking for this round, never lost from the log.
      reasoning: reasoningTextOf(message),
      toolCalls: calls.map((call) => ({
        id: call?.id ?? null,
        name: call?.function?.name ?? null,
        arguments: call?.function?.arguments ?? null,
      })),
      toolResults: [],
    };
    rounds.push(round);
    // A failed round receipt is narrated before breaking: marker plus text.
    if (!receipt.ok) {
      for (const line of renderer.roundFailure(
        roundNumber,
        receipt.error || 'no error text'
      )) {
        note(line);
      }
    }
    const speech =
      receipt.ok && message && typeof message.content === 'string'
        ? message.content
        : '';
    if (Date.now() >= deadline) {
      stopReason = 'time-budget';
      break;
    }
    if (!receipt.ok || calls.length === 0) {
      settled = receipt.ok && calls.length === 0;
      finalSpeech = speech;
      // No-output marker inside the spine (new spec, part 2).
      if (settled && speech.trim() === '') {
        note(renderer.noOutput());
      }
      break;
    }
    const assistantMessage = {
      role: 'assistant',
      content: speech,
      tool_calls: calls,
    };
    // The thinking trace rides back under the target's reasoning field.
    for (const field of THINKING_FIELDS) {
      if (message[field] !== undefined) {
        assistantMessage[field] = message[field];
      }
    }
    messages.push(assistantMessage);
    // Intermediate speech sits inside the spine (new spec, part 1).
    for (const line of historical ? [] : renderer.spacedSpeech(speech)) {
      note(line);
    }
    // Charge the response once. A single batch may contain many calls.
    // Retain each completed result and stop before the next side effect.
    historyBytes += Buffer.byteLength(JSON.stringify(round));
    for (const call of calls) {
      const toolTime = deadline - Date.now();
      if (!historical && toolTime <= 0) {
        stopReason = 'time-budget';
        break;
      }
      const name = call?.function?.name ?? 'unknown';
      const args = call?.function?.arguments ?? null;
      const result = historical
        ? historical(call.id)
        : await executeToolCall(
            call,
            cwd,
            Math.min(commandTimeoutMs, toolTime),
            options
          );

      for (const line of renderer.result(name, args, result)) {
        note(line);
      }
      executed.push({
        round: roundNumber,
        name,
        arguments: args,
        ok: result.ok,
      });
      if (result.ok) {
        okCalls += 1;
      } else {
        failedCalls += 1;
      }
      const toolResult = {
        tool_call_id: call?.id ?? null,
        name,
        ok: result.ok,
        output: result.output,
      };
      round.toolResults.push(toolResult);
      historyBytes += Buffer.byteLength(JSON.stringify(toolResult)) + 1;
      if (!historical && historyBytes >= historyLimit) {
        stopReason = 'history-budget';
        break;
      }
      const toolMessage = {
        role: 'tool',
        tool_call_id: call?.id ?? null,
        name,
        content: result.output,
      };
      // Read results carry source_read metadata; failures are is_error.
      if (result.sourceRead) {
        toolMessage.source_read = result.sourceRead;
        if (!result.ok) {
          toolMessage.is_error = true;
        }
      }
      messages.push(toolMessage);
    }
    if (historical) {
      settled = true;
      finalSpeech = speech;
      break;
    }
    if (stopReason) {
      break;
    }
    // Keep planning until the task is done; continuationNudge fits each target.
    if (Date.now() >= deadline) {
      stopReason = 'time-budget';
      break;
    }
    // Optional hard round cap: null (default) means unlimited, so the loop
    // relies on the target settling and auto-compaction to bound growth.
    if (Number.isFinite(maxRounds) && roundNumber >= maxRounds) {
      stopReason = 'round-cap';
      break;
    }
    messages.push({
      role: 'user',
      content: continuationNudge(target, request),
    });
  }
  const delegated = receipt?.delegated === true;
  return {
    receipt,
    rounds,
    executed,
    settled,
    stopReason,
    maxRounds,
    progress: { okCalls, failedCalls, speech: finalSpeech, delegated },
    // Logged once at the top of the per-target log (full trace recoverable).
    systemMessages: messages.filter((entry) => entry.role === 'system'),
    finalReasoning: reasoningTextOf(assistantMessageOf(receipt?.body)),
  };
}

// Run natural-language mode for one task across the configured targets.
// Sequential (default) runs Formal AI first, then Qwen double-checks; parallel
// runs both at once when configured. Options: {request, config, cwd,
// handoffTrace, waitForCommand, note}. Returns {logDir, taskDir, taskName,
// reused, results, failures, authority, succeeded}.
async function runNaturalLanguageMode(options) {
  const {
    request,
    config,
    cwd = process.cwd(),
    waitForCommand,
    note: rawNote = () => {},
  } = options;
  const handoffTrace = options.handoffTrace ?? config.handoffTrace ?? false;
  // Renderer set selected from config (timelineStyle, embedJson).
  const renderer = createRenderers(config);
  // Spine invariant (docs/output-guidelines.md); the guard is idempotent.
  const note = spineGuardedNote(rawNote);
  const summarizeEnabled = config.summarize === true;
  // Buffer until the command releases the workspace, then stream to disk.
  const cliOutputLines = [];
  let cliOutputLog = null;
  const streamToCliLog = (line) => {
    if (cliOutputLog) {
      cliOutputLog.writeLine(String(line ?? ''));
      return;
    }
    cliOutputLines.push(String(line ?? ''));
  };
  const streamNote = (line) => {
    streamToCliLog(line);
    if (!summarizeEnabled) {
      note(line);
    }
  };
  const startedAt = timestamp();
  const stamp = `${fileStamp()}-${randomUUID()}`;
  const agentTargets = Array.isArray(config.agentTargets)
    ? config.agentTargets
    : DEFAULT_AGENT_TARGETS;
  const agentCommander =
    config.agentCommander?.available !== undefined
      ? config.agentCommander
      : resolveAgentCommander(config.agentCommander ?? process.env);
  const modelLimits = readOpenCodeModelLimits(
    config.opencodeConfigPath ?? opencodeConfigPath()
  );
  // The pi model definitions bound the pi target's requests the same way.
  const piModelLimits = readPiModelLimits();
  // Compact trace of the previous agent target, handed to the NEXT target.
  let previousAgentTrace = null;
  const rememberAgentTrace = (receipt) => {
    if (handoffTrace && receipt.agent) {
      previousAgentTrace = handoffMessage(
        receipt.target,
        receipt.agent,
        responseText(receipt.body),
        receipt.agent.settled === true
      );
    }
  };

  // Sessions stream live in configured order; summarize routes to streamNote.
  let sessionBlocks = 0;
  const announce = (lines) => {
    for (const line of lines) {
      streamNote(line);
    }
  };
  const separateSessions = () => {
    if (sessionBlocks > 0) {
      announce(renderer.handoffSeparator());
    }
    sessionBlocks += 1;
  };
  const closeSession = (target, ok, detail) =>
    announce(renderer.footer(target, ok, detail));
  // No separator line is drawn after the header.
  const openSession = (target, detail) =>
    announce(sessionHeaderLines(target, detail));

  const callTarget = async (target) => {
    const baseUrl = targetBaseUrl(target, config);
    // An unconfigured endpoint renders once as a failed session block.
    if (!baseUrl && !agentTargets.includes(target)) {
      const failure = 'endpoint not configured';
      separateSessions();
      // Header metadata then the failed footer; nothing ran.
      openSession(target, failure);
      closeSession(target, false, failure);
      return [{ target, baseUrl, ok: false, error: failure }];
    }
    if (agentTargets.includes(target)) {
      // Multi-pattern dispatch: every declared model pattern gets its own
      // run, its own session block, its own trace handoff and its own budget
      // (piModelCeiling / effectiveContextBudget resolve per pattern inside
      // runAgentTarget). A target with no declared patterns dispatches once
      // with the target name as the model, exactly as before.
      const patterns = agentModelsFor(target, config);
      const dispatches = patterns.length > 0 ? patterns : [null];
      const results = [];
      for (const pattern of dispatches) {
        separateSessions();
        openSession(target, baseUrl || 'agent-commander');
        // Agent targets execute with the agentic tool set; trace rides along.
        let agent;
        try {
          agent = await runAgentTarget(baseUrl, target, request, {
            timeoutMs: config.timeoutMs,
            timeBudgetMs: config.agentTimeBudgetMs,
            maxRounds: config.maxRounds,
            cwd,
            note: streamNote,
            renderer,
            traceMessage: previousAgentTrace,
            env: targetEnvFor(target, config),
            // The configured executing system prompt for this target (empty
            // when none is declared, keeping the plain request shape).
            systemPrompt: agentSystemPromptFor(target, 'executing', config),
            // This dispatch's model pattern (pi), null when none is declared.
            agentModel: pattern,
            // Agent-commander routing and model limits (opencode and pi).
            contextBudget: agentContextBudgetFor(config),
            agentCommander,
            signal: options.signal,
            agentCleanup: config.agentCleanup,
            agentCommanderProtocol: config.agentCommanderProtocol,
            agentMaxOutputBytes: config.agentMaxOutputBytes,
            agentHistoryBytes: config.agentHistoryBytes,
            modelLimits,
            piModelLimits,
          });
        } finally {
          // Rendering never changes the receipt.
          try {
            const receipt = agent?.receipt;
            if (receipt?.error) {
              closeSession(target, false, `receipt error: ${receipt.error}`);
            } else {
              // The final speech is never dropped.
              announce(renderer.spacedSpeech(responseText(receipt?.body)));
              const detail =
                agent?.settled === true
                  ? `settled after ${agent.rounds?.length ?? 0} round(s)`
                  : agent?.stopReason === 'round-cap'
                    ? `round cap of ${agent.maxRounds} reached without settling`
                    : agent?.stopReason === 'history-budget'
                      ? 'history budget reached without settling'
                      : 'time budget elapsed without settling';
              // The verdict reflects actual work (agentVerdict).
              const verdict = agentVerdict(
                receipt?.ok === true && agent?.settled === true,
                agent?.progress,
                detail
              );
              closeSession(target, verdict.verdict, verdict.detail);
            }
          } catch {
            // Rendering failures are swallowed; the receipt stands.
          }
        }
        const result = {
          target,
          baseUrl,
          model: pattern,
          ...agent.receipt,
          agent,
        };
        // Each dispatch hands its trace to the next dispatch or target.
        rememberAgentTrace(result);
        results.push(result);
      }
      return results;
    }
    separateSessions();
    openSession(target, baseUrl || 'agent-commander');
    const receipt = await postChatCompletion(baseUrl, target, request, {
      timeoutMs: config.timeoutMs,
      traceMessage: previousAgentTrace,
      env: targetEnvFor(target, config),
      signal: options.signal,
    });
    // The session closes with the answer and the verdict footer.
    try {
      announce(renderer.spacedSpeech(responseText(receipt.body)));
      const detail = receipt.error
        ? `receipt error: ${receipt.error}`
        : `status ${receipt.status}`;
      closeSession(target, receipt.ok === true, detail);
    } catch {
      // Rendering failures are swallowed; the receipt stands.
    }
    return [{ target, baseUrl, ...receipt }];
  };

  let settled = [];
  if (config.executionMode === 'parallel') {
    settled = await Promise.allSettled(config.targets.map(callTarget));
  } else {
    // Sequential is the default: each target answers in order.
    for (const target of config.targets) {
      try {
        settled.push({ status: 'fulfilled', value: await callTarget(target) });
      } catch (reason) {
        settled.push({ status: 'rejected', reason });
      }
    }
  }

  // Keep the command's workspace free of natural-language writes until it finishes.
  await waitForCommand;
  const logDir = resolveLogDir(config, cwd);
  fs.mkdirSync(logDir, { recursive: true });
  // The dataset folder (prDir): when configured and different from the local
  // collection folder, each run's task folder is also accumulated into it.
  const datasetDir = resolveDatasetDir(config, logDir, cwd);
  const {
    dir: taskDir,
    name: taskName,
    reused,
  } = claimTaskDir(logDir, request);
  const results = [];
  let failures = 0;
  let datasetTaskDir = null;
  let authority;
  let succeeded;
  cliOutputLog = createStreamLog(path.join(taskDir, `${stamp}.cli-output.log`));
  try {
    for (const line of cliOutputLines) {
      cliOutputLog.writeLine(line);
    }
    cliOutputLines.length = 0;

    const rejectedTargets = [];

    for (const [index, result] of settled.entries()) {
      if (result.status === 'rejected') {
        failures += 1;
        const failure = result.reason.message;
        // A rejected target renders once here as a failed session block.
        rejectedTargets.push({ target: config.targets[index], failure });
        separateSessions();
        closeSession(config.targets[index], false, failure);
        streamNote(renderer.noteLine('error', failure));
        continue;
      }
      // A target may dispatch several model patterns; every dispatch is
      // logged and reported as its own result.
      const receipts = result.value;
      for (const [dispatch, receipt] of receipts.entries()) {
        const { target, baseUrl } = receipt;
        try {
          const targetDir = path.join(taskDir, target);
          fs.mkdirSync(targetDir, { recursive: true });
          if (!fs.lstatSync(targetDir).isDirectory()) {
            throw new Error('Invalid target log directory');
          }
          // One log per dispatch: a multi-pattern target numbers the logs so
          // the recordings never collide.
          const suffix = receipts.length > 1 ? `-${dispatch + 1}` : '';
          const logPath = path.join(targetDir, `${stamp}${suffix}.log`);
          const targetLog = createStreamLog(logPath);
          try {
            targetLog.writeLine(
              agentLog({
                receipt,
                agent: receipt.agent ?? null,
                startedAt,
                taskName,
                request,
                baseUrl,
              })
            );
          } finally {
            targetLog.close();
          }
          results.push({
            target,
            model: receipt.model ?? null,
            ok: receipt.ok,
            logPath,
            status: receipt.status ?? null,
            error: receipt.error,
            text: responseText(receipt.body),
            ranAsAgent: Boolean(receipt.agent),
            settled: receipt.agent?.settled ?? false,
            stopReason: receipt.agent?.stopReason ?? null,
            maxRounds: receipt.agent?.maxRounds ?? null,
            executed: receipt.agent?.executed ?? [],
            progress: receipt.agent?.progress ?? null,
          });
        } catch (error) {
          failures += 1;
          streamNote(renderer.noteLine('error', error.message));
        }
      }
    }

    // Corrector semantics: the last agent target is the final authority.
    authority = [...results].reverse().find((result) => result.ranAsAgent);
    const executed = results.flatMap((result) => result.executed ?? []);
    const authorityVerdict = authority
      ? agentVerdict(
          authority.ok && authority.settled === true,
          authority.progress,
          null
        ).verdict
      : 'failed';
    succeeded =
      failures === 0 &&
      (authority
        ? authorityVerdict === 'succeeded'
        : executed.every((entry) => entry.ok));

    if (summarizeEnabled) {
      // Reserve the final destination for the footer before writing summaries.
      if (datasetDir) {
        datasetTaskDir = claimTaskDir(datasetDir, request).dir;
      }
      // Layered summarization: formal-ai summarizes the full CLI output of both
      // task agents (captured completely above), qwen produces the final
      // summary from the task outputs plus the first summary; print the final
      // summary and exactly one command-added line: the log folder path.
      await runSummarizationChain({
        config,
        request,
        results,
        rejected: rejectedTargets,
        taskDir,
        stamp,
        datasetTaskDir,
        cliOutput: cliOutputLog,
        cliOutputPath: cliOutputLog.path,
        renderer,
        note,
        // The same resolved commander the agentic path uses dispatches the
        // summarization requests by default; direct HTTP stays available as
        // the `summaryTransport: 'http'` opt-in and the fallback.
        agentCommander,
        signal: options.signal,
      });
    } else {
      // Console rendering: the summary block closes the timeline. Rendering only.
      const okCalls = executed.filter((entry) => entry.ok).length;
      for (const line of renderer.summary({
        verdict: succeeded ? 'succeeded' : 'failed',
        total: executed.length,
        ok: okCalls,
        failed: executed.length - okCalls,
        logged: results.map((result) => result.target).join(', '),
        authority: authority
          ? `${authority.target} (${authorityVerdict})`
          : null,
        logDir,
      })) {
        streamNote(line);
      }
      // The final answer is printed only when the session did not stream it.
      const finalAnswer = authority?.text ? authority.text.trim() : '';
      if (finalAnswer && !authority?.ranAsAgent) {
        streamNote(renderer.separator());
        for (const line of renderer.spacedSpeech(finalAnswer)) {
          streamNote(line);
        }
      }
    }
  } finally {
    cliOutputLog.close();
  }
  // Copy once, after the last write to the transcript.
  if (datasetDir) {
    datasetTaskDir = accumulateTaskFolder(datasetDir, taskDir, request, stamp);
  }

  return {
    logDir,
    taskDir,
    taskName,
    datasetDir,
    datasetTaskDir,
    reused,
    results,
    failures,
    authority: authority?.target ?? null,
    succeeded,
  };
}

export {
  AGENT_TOOLS,
  DEFAULT_AGENT_TIME_BUDGET_MS,
  DEFAULT_AGENT_CONTEXT_BUDGET,
  SLUG_BYTE_LIMIT,
  SUMMARY_INSTRUCTION,
  slugTruncated,
  TRUNCATION_MARKER,
  agentContextBudgetFor,
  boundAgentMessages,
  buildRunRecord,
  contextCharacters,
  claimTaskDir,
  executeToolCall,
  fileStamp,
  publishNewFile,
  parseToolCallArguments,
  planSummaryParts,
  PRUNED_TOOL_RESULT,
  renderAgentTranscript,
  renderSummaryLines,
  resolveDatasetDir,
  resolveLogDir,
  responseText,
  runAgentTarget,
  runNaturalLanguageMode,
  slugifyRequest,
  splitIntoParts,
  stripMarkdown,
  summarizeContent,
  targetBaseUrl,
  timestamp,
};
