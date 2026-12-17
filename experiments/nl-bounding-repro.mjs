/**
 * Repro for the two "request-context bounding" test timeouts in
 * js/test/natural-language-mode.js.
 *
 * Hypothesis: runAgentTarget resolves the real agent-commander (the bun
 * wrapper ~/.config/start-command/start-agent-bun exists on this machine),
 * so every round spawnSync's the live start-agent CLI instead of using the
 * stubbed fetch. Each spawn burns its timeoutMs before falling back, so six
 * rounds exceed the 30s test timeout and the stub never records payloads.
 *
 * Run: bun experiments/nl-bounding-repro.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runAgentTarget } from '../js/src/lib/natural-language-mode.js';
import { resolveAgentCommander } from '../js/src/lib/natural-language-agent-commander.js';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nl-repro-'));

const jsonResponse = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
const toolCallResponse = (id, name, args) =>
  jsonResponse({
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        },
        finish_reason: 'tool_calls',
      },
    ],
  });
const stopResponse = (content) =>
  jsonResponse({
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  });

function roundStub(markers) {
  const payloads = [];
  let calls = 0;
  const stub = async (_url, init) => {
    payloads.push(JSON.parse(init.body));
    calls += 1;
    return calls <= markers.length
      ? toolCallResponse(`c${calls}`, 'read_file', { path: `${markers[calls - 1]}.txt` })
      : stopResponse('read every file');
  };
  return { stub, payloads };
}

console.log('resolved commander:', JSON.stringify(resolveAgentCommander()));

const markers = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];

async function run(label, options) {
  const tmp = tempDir();
  for (const marker of markers) {
    fs.writeFileSync(path.join(tmp, `${marker}.txt`), marker.repeat(200), 'utf8');
  }
  const { stub, payloads } = roundStub(markers);
  globalThis.fetch = stub;
  const startedAt = Date.now();
  let agent;
  let error = null;
  try {
    agent = await runAgentTarget('http://example.test/v1', 'formal-ai', 'read every file', {
      cwd: tmp,
      timeoutMs: 5000,
      contextBudget: 2000,
      ...options,
    });
  } catch (caught) {
    error = caught;
  }
  const elapsed = Date.now() - startedAt;
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n[${label}] elapsed ${elapsed}ms`);
  if (error) {
    console.log(`[${label}] threw: ${error.message}`);
    return;
  }
  console.log(`[${label}] rounds ${agent.rounds.length}, settled ${agent.settled}, stopReason ${agent.stopReason}`);
  console.log(`[${label}] stub payloads recorded: ${payloads.length}`);
  const text = JSON.stringify(agent.rounds.at(-1).request.messages);
  console.log(`[${label}] last round keeps task: ${text.includes('read every file')}`);
  console.log(`[${label}] last round keeps newest marker: ${text.includes('echo'.repeat(20))}`);
  console.log(`[${label}] last round drops oldest marker: ${!text.includes('alpha'.repeat(20))}`);
}

await run('as-tested (no agentCommander option)', {});
await run('commander disabled', { agentCommander: { available: false, bin: null, source: 'disabled', hint: '' } });