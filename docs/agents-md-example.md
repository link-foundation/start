# AGENTS.md as a worked example — the full dataset collection pipeline

This document presents our global `AGENTS.md` (the file that configures every
agent session on this machine) as a complete worked example of how to configure
any AI agent system for training-dataset collection. The full content of the
global file is reproduced at the end, verbatim, so the example stands on its
own. For the underlying mechanics see [natural language mode](natural-language.md)
and the [pi coding agent setup](pi-coding-agent.md).

## The shape of the pipeline

### 1. Natural language mode: all work runs through `s`, with no options

Every task — reading, editing, shell commands, repairs, tests — is expressed as
natural-language task text and run through the `s` command with no options:

```bash
$ s 'Inspect the working tree before changing a file.'
```

No flags, no task files, no shell substitutions: the task text is quoted inline
and sent directly to the configured targets. Atomic actions and emergencies may
run directly through bash, but the preference is `s` so that every action lands
in the dataset. Simple work stays fast with minimal task text.

### 2. The dual-agent pipeline: Formal AI as agent, Qwen as corrector

Each `s` run is a two-target collection: **Formal AI runs first as the primary
agent**, then **Qwen runs as the corrector**. Each command must ultimately
succeed; exploratory tool failures inside the primary agent's run are dataset
backlog that the corrector recovers from, not command failures. The targets and
their OpenAI-compatible endpoints are configured in
`~/.config/start-command/natural-language.json` (Formal AI at
`http://127.0.0.1:8080/api/openai/v1`, Qwen at `http://127.0.0.1:9932/v1`).

### 3. Dataset collection: every run is recorded, byte-exact

Every run — success or failure — is recorded into the dataset folder under the
formal-ai development log at the `natural-language-data` path:

```
formal-ai/docs/development-log/2026-12-12-orchestration/raw/natural-language-data/
```

Inside the folder:

- **Per-target logs** — one receipt per target (Formal AI, then Qwen), holding
  the prompt, the raw request/response, and any tool-call rounds, logged
  byte-exact.
- **Run records** — a task folder per normalized prompt, with timestamped
  receipts; repeating the same prompt adds receipts to its folder, and failures
  are captured as the backlog, never discarded.
- **Summary convergence** — the summarization chain converges the run into a
  summary; previous recordings are moved into the dataset folder and
  accumulated there per the global configuration, then committed and pushed.

The final line of every `s` run prints the exact path where the recording lies.
The dataset is committed into the formal-ai pull request.

### 4. Single-push gate and CI owner rules

- **One agent pushes.** Never push while earlier runs for the same branch are
  queued or in progress — the single-push gate.
- **Preserve commit history and raw CI logs;** do not mask timeouts.
- **Capture Formal AI failures into the dataset** and fix them in batches; the
  dataset is committed into the formal-ai pull request.

### 5. Summary transport: agent-commander by default

Both summarizer steps of the chain are dispatched through **agent-commander by
default** — the CLI owns the connection to the models, the same route as the
agentic path. Direct HTTP is opt-in only (`summaryTransport: "http"` or
`START_NL_SUMMARY_TRANSPORT=http`) and also takes over automatically when
agent-commander is unavailable or cannot launch. HTTP is never the default.

### 6. Pi coding agent configuration parity

Pi is an alternative agent CLI that runs behind the same natural language mode
(see [pi-coding-agent.md](pi-coding-agent.md)). Parity with the opencode setup
means two things:

- **AGENTS.md copy:** the global `AGENTS.md` is copied to `~/.pi/agent/AGENTS.md`
  so pi receives the same durable session rules.
- **models.json providers:** `~/.pi/agent/models.json` registers the same two
  providers used by opencode — `formal-ai` at `http://127.0.0.1:8080/api/openai/v1`
  and `qwen` at `http://127.0.0.1:9932/v1`.

### 7. Measured token efficiency

For an identical agentic task, token usage was measured on both agents:

| Agent    | Total tokens |
| -------- | ------------ |
| pi       | 10069        |
| opencode | 15557        |

Pi used **10069 total tokens versus opencode's 15557** for the same task —
roughly 35% fewer — which is why pi is a first-class parity target for the
collection pipeline.

## The global AGENTS.md, verbatim

The following is the complete content of `/home/konard/AGENTS.md`, the example
this document illustrates:

```
# ═══════════════════════════════════════════════════════════════
# TOP RULE: RECURSION-SAFE DELEGATION THROUGH `s` / `start`
#
# Every agent has its own/received task. Any work it hands down
# through `s` / `start` is a delegated task, and each delegated
# task must be at least twice as small as the agent's own/received
# task, so the recursion scale shrinks fast — until a task is small
# enough that no further recursion is needed and it is executed
# directly. Never wrap a same-size task back into `s`; that creates
# infinite recursion.
#
# Rules:
#   1. Atomic or hard-to-decompose actions: execute them directly
#      with bash. Never re-issue the same action through `s`.
#   2. Each `s` command may spawn at most 1 parallel `s` command,
#      and each delegated task must be at least twice as small as
#      the agent's own/received task, so recursion ends fast.
#   3. Prefer bash over opencode internal tools (read/write/edit/
#      grep/glob) so every action is recorded in the dataset.
#   4. Manual work is also allowed when an `s` or `start` command
#      has failed AND that failure is confirmed in the
#      conversation log.
# ═══════════════════════════════════════════════════════════════

# Durable session rules

## Operational mandate — natural language mode (feature name: "natural language mode")
1. **Delegation is recursion-safe.** Every agent has its own/received task. It hands work down through `s` / `start` only as delegated tasks at least twice as small as its own/received task, so the recursion scale shrinks fast — until a task needs no further recursion and is executed directly. Atomic or hard-to-decompose actions are executed directly with bash — never re-issued through `s` at the same size.
2. **Manual work is permitted** when a task is atomic, when an `s` or `start` command has failed and that failure is confirmed in the conversation log, or during an emergency (runaway processes, resource exhaustion). Prefer bash over opencode internal tools so actions land in the dataset.
3. **Slow or blocked `s` is fixed through `s`, never bypassed.** If `s` is slow or blocked, fix the blocker through `s` / `start` instead of routing around it manually.
4. **Keep simple work fast.** Simple reads and edits via `s` must be fast, with minimal task text.
5. `$`/`s` runs Formal AI as agent first, Qwen as corrector; each command must ultimately succeed; record every command into the Formal AI dataset/PR; JS-first (D78); single-push gate.
6. NEVER use background shell commands, backgrounded processes, or output redirection to files. Every command (including every `s` run) must be foreground so its full output appears in the conversation log.
7. Use at most 1 `s` command in parallel; never exceed that. Each `s` may spawn at most 1 smaller `s` sub-task. All runs are foreground. No polling/sleep commands outside of an `s` run.
8. Write task text inline in the `s` command (no task files). Task text must avoid `$`, backticks, nested double quotes, and apostrophes; wrap the whole task in single quotes.
9. Never wrap `s` runs in a shell `timeout` prefix or a short shell-tool timeout. Sub-agents must not be artificially limited: always set the shell-tool timeout to 86400000 (24h) so the run stays foreground and finishes naturally.
10. **Prefer bash for direct work.** Atomic actions, emergencies, and work after a confirmed `s` failure in the conversation log are executed directly with bash. Prefer bash over opencode internal tools (read/write/edit/grep/glob) so actions are recorded in the dataset.
11. **Tests via `s` / `start` are an absolute minimum.** Run tests only when truly needed, a few times with small scope — never let a test spawn a long-running session. Every `s` / `start` run records everything into the Formal AI pull request dataset, and its final line prints the exact path where the recording lies (the prDir dataset task folder when a prDir is configured, else the local task folder). Previous recordings are moved into the prDir dataset folder and accumulated there per the global configuration, then committed and pushed.

## Output/console rules (start-repo, issue #95 / #1710 / #291)
- Shell-like single timeline at the left margin; agent name once at session start/end; log what agents SPEAK.
- README-style spacing: empty lines before AND after command output and speech blocks.
- Success ✓/failure ✗ drawn at the end after output, on its own line, never on the `$` line nor immediately after it.
- Spine continuity invariant: at least one `│` spine line between a result marker and the next `$` command line; speech must not interrupt the spine before a command line; every `$` command line is preceded by a `│` spine line.
- Command block shape: the command line attaches directly to the spine line above it (no empty line between them), then one empty line, then the output lines, then one empty line, then the result marker on its own line, then the spine resumes with a bar line (`│`) — marker adjacent to the spine.
- Timeline style configurable (nested AND single; single is default). Default human-readable formatting with NO embedded JSON; option to embed raw JSON, disabled by default. Shell tool calls render as `$ <command>`, not the raw JSON call.
- End-of-output must be self-sufficient (answer/summary readable at the end alone).
- The mode is the single source of console rendering; the CLI never re-prints what the mode streamed.

## CI owner rules
- One agent pushes; never push while earlier runs for the same branch are queued/in progress.
- Preserve commit history and raw CI logs; do not mask timeouts.
- Capture Formal AI failures into the dataset and fix them in batches; dataset committed into the formal-ai pull request.

## Repos and live state
- start = link-foundation/start, branch natural-language-mode, PR #291, repo at /home/konard/Archive/tmp/opencode/start-repo.
- formal-ai = link-assistant/formal-ai, branch orchestrated-requirements-audit, PR #1710 (draft), repo at /home/konard/Archive/formal-ai.
- dss = disk-space-saviour, PR #95.
- Live servers: formal-ai at http://127.0.0.1:8080/api/openai/v1 (launched with FORMAL_AI_OFFLINE=1 FORMAL_AI_INSTALL_GRANT=workspace); qwen at http://127.0.0.1:9932/v1.
- Globally installed `s` picks up start-repo working-tree changes live (new code applies from the next invocation).
- Operational config: ~/.config/start-command/natural-language.json (targets formal-ai+qwen, timeoutMs 86400000 = 24h, handoffTrace true).
- OpenCode provider timeouts (~/.config/opencode/opencode.json): headerTimeout / chunkTimeout / timeout = 172800000 ms (48h) for both local providers, so an overloaded GPU is never cut off before its first response.
- Do NOT force-push/rewrite formal-ai history without explicit user go-ahead.
```

## Related documents

- [Natural language mode](natural-language.md) — the `s` / `$` collection mechanics, configuration, and dataset folders.
- [Pi coding agent setup](pi-coding-agent.md) — pi installation, `models.json` providers for formal-ai and qwen, and thinking-event capture.
