/**
 * Request-context bounding for the executing agent (issue #284).
 *
 * The agent loop resends the whole dialog every round; these tests pin that a
 * long task is bounded before it reaches the target: older tool results are
 * compacted, older thinking is dropped, whole older rounds go when compaction
 * is not enough, and the system message, the handoff trace and the task prompt
 * are never dropped. The behavioral half (what the loop actually sends) is
 * covered in js/test/natural-language-mode.js.
 */

import { describe, it, expect } from 'bun:test';

import { DEFAULT_AGENT_CONTEXT_BUDGET } from '../src/lib/natural-language-config.js';
import {
  CONTEXT_KEEP_MESSAGES,
  agentContextBudgetFor,
  boundAgentMessages,
  compactToolResults,
  contextCharacters,
  pinnedIndexes,
  withoutReasoning,
} from '../src/lib/natural-language-context.js';
import { PRUNED_TOOL_RESULT } from '../src/lib/natural-language-mode.js';

// One scripted planner round: an assistant tool call carrying the model's
// thinking, the tool result, and formal-ai's continuation cue.
const scriptedRound = (index, size) => [
  {
    role: 'assistant',
    content: '',
    reasoning_content: 'r'.repeat(size),
    tool_calls: [
      {
        id: `c${index}`,
        type: 'function',
        function: {
          name: 'read_file',
          arguments: JSON.stringify({ path: `f${index}.txt` }),
        },
      },
    ],
  },
  {
    role: 'tool',
    tool_call_id: `c${index}`,
    name: 'read_file',
    content: 't'.repeat(size),
  },
  { role: 'user', content: 'please continue' },
];

// Five heavy rounds (thinking plus a large tool result each) followed by two
// light rounds, with the system message and the task prompt in front.
const history = () => {
  const messages = [
    { role: 'system', content: 'You are the executing agent.' },
    { role: 'user', content: 'read every file in order' },
  ];
  for (let index = 0; index < 5; index += 1) {
    messages.push(...scriptedRound(index, 800));
  }
  for (let index = 5; index < 7; index += 1) {
    messages.push(...scriptedRound(index, 20));
  }
  return messages;
};

// Every tool result must still pair with the assistant tool call that asked
// for it, or the endpoint rejects the request.
function expectPaired(messages) {
  for (const message of messages) {
    if (message.role !== 'tool') {
      continue;
    }
    const asker = messages.find(
      (entry) =>
        entry.role === 'assistant' &&
        Array.isArray(entry.tool_calls) &&
        entry.tool_calls.some((call) => call.id === message.tool_call_id)
    );
    expect(asker).toBeDefined();
  }
}

describe('natural-language-context agentContextBudgetFor', () => {
  it('falls back to the default budget when nothing is declared', () => {
    expect(DEFAULT_AGENT_CONTEXT_BUDGET).toBe(240000);
    expect(agentContextBudgetFor({})).toBe(DEFAULT_AGENT_CONTEXT_BUDGET);
    expect(agentContextBudgetFor()).toBe(DEFAULT_AGENT_CONTEXT_BUDGET);
    expect(agentContextBudgetFor({ agentContextBudget: 'nope' })).toBe(
      DEFAULT_AGENT_CONTEXT_BUDGET
    );
    expect(agentContextBudgetFor({ agentContextBudget: 0 })).toBe(
      DEFAULT_AGENT_CONTEXT_BUDGET
    );
  });

  it('uses a declared positive budget', () => {
    expect(agentContextBudgetFor({ agentContextBudget: 4000 })).toBe(4000);
    expect(agentContextBudgetFor({ agentContextBudget: 4000.9 })).toBe(4000);
  });
});

describe('natural-language-context boundAgentMessages', () => {
  it('keeps a request under the safe budget unchanged', () => {
    const original = history();
    const bounded = boundAgentMessages(original);
    // A copy is returned so the caller's history still holds the full
    // transcript for the log.
    expect(bounded).toEqual(original);
    expect(bounded).not.toBe(original);
    expect(bounded[0]).toEqual(original[0]);
  });

  it('compacts old tool results and drops old reasoning, keeping recent rounds', () => {
    const original = history();
    // The budget is past what compaction leaves but far below the assembled
    // request, so bounding stops after the compaction phases.
    const bounded = boundAgentMessages(original, 4000, 6);
    expectPaired(bounded);
    expect(contextCharacters(bounded)).toBeLessThan(
      contextCharacters(original)
    );
    // The system message and the task prompt are never dropped.
    expect(bounded[0]).toEqual(original[0]);
    expect(bounded[1].content).toBe('read every file in order');
    const tools = bounded.filter((message) => message.role === 'tool');
    expect(
      tools.some((tool) => tool.content.startsWith(PRUNED_TOOL_RESULT))
    ).toBe(true);
    // The most recent result rides whole, with its pairing fields intact.
    expect(tools.at(-1)).toEqual(original.at(-2));
    expect(tools.at(-1).tool_call_id).toBe('c6');
    // Older thinking is dropped from the request; the recent round keeps it.
    const assistants = bounded.filter(
      (message) => message.role === 'assistant'
    );
    expect(
      assistants
        .slice(0, -2)
        .every((message) => message.reasoning_content === undefined)
    ).toBe(true);
    expect(assistants.at(-1).reasoning_content).toBe('r'.repeat(20));
  });

  it('drops whole older rounds when compaction is not enough', () => {
    const bounded = boundAgentMessages(history(), 400, 6);
    expectPaired(bounded);
    const callIds = bounded.flatMap(
      (message) => message.tool_calls?.map((call) => call.id) ?? []
    );
    // The oldest rounds are gone; the newest round survives byte-exact.
    expect(callIds).not.toContain('c0');
    expect(callIds).toContain('c6');
    expect(bounded[0].role).toBe('system');
    expect(bounded[1].content).toBe('read every file in order');
    expect(
      bounded.filter((message) => message.role === 'tool').at(-1).content
    ).toBe('t'.repeat(20));
  });

  it('never drops the system prompt or the task prompt', () => {
    const original = history();
    const bounded = boundAgentMessages(original, 10, 6);
    expectPaired(bounded);
    expect(bounded.length).toBeGreaterThanOrEqual(2);
    expect(bounded[0]).toEqual(original[0]);
    expect(bounded[1].content).toBe('read every file in order');
  });

  it('returns an empty list for a non-list request', () => {
    expect(boundAgentMessages(null)).toEqual([]);
    expect(boundAgentMessages(undefined, 100)).toEqual([]);
  });

  it('keeps the handoff trace pinned beside the system prompt', () => {
    const trace = { role: 'system', content: 'Trace of previous target qwen.' };
    const messages = [trace, { role: 'user', content: 'the task' }];
    expect([...pinnedIndexes(messages)]).toEqual([0, 1]);
    expect(CONTEXT_KEEP_MESSAGES).toBe(8);
  });
});

describe('natural-language-context bounding phases', () => {
  it('strips thinking from every assistant message outside the window', () => {
    const stripped = withoutReasoning(history(), 20);
    expect(
      stripped
        .slice(0, 20)
        .every((message) => message.reasoning_content === undefined)
    ).toBe(true);
    expect(stripped[20].reasoning_content).toBe('r'.repeat(20));
  });

  it('compacts tool results outside the window, keeping their pairing fields', () => {
    const compacted = compactToolResults(history(), 20);
    const old = compacted.filter((message) => message.role === 'tool').at(0);
    expect(old.content).toBe(`${PRUNED_TOOL_RESULT}: read_file]`);
    expect(old.tool_call_id).toBe('c0');
    expect(old.name).toBe('read_file');
    expect(
      compacted.filter((message) => message.role === 'tool').at(-1).content
    ).toBe('t'.repeat(20));
  });
});

it('bounds the combined size of multiple recent tool results', () => {
  const messages = [
    { role: 'user', content: 'inspect both files' },
    ...scriptedRound(1, 400),
    ...scriptedRound(2, 400),
  ];
  const bounded = boundAgentMessages(messages, 1500);
  expect(contextCharacters(bounded)).toBeLessThanOrEqual(1500);
  expectPaired(bounded);
  expect(bounded[0]).toEqual(messages[0]);
});
