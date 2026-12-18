---
'start-command': minor
---

Rename shadow mode to natural language mode everywhere and implement its
multi-agent execution semantics. In natural language mode `$ <input>` treats
the input as natural language only: the shell contract does not run, pattern
recognition is disabled, and the configured agents take the task (Formal AI
first, then Qwen double-checks — sequential is the default, parallel is opt-in
via `executionMode` / `START_NL_EXECUTION_MODE`).

Configured agent targets (`agentTargets` / `START_NL_AGENT_TARGETS`) receive
the task with the agentic tool set advertised: the target plans tool calls
(read_file, write_file, run_shell_command) that natural language mode executes
in the working directory and feeds back until the target stops planning, so
`$ <task>` does the work, not just describes it. The loop is also bounded by a
hard round cap (`maxRounds` / `START_NL_MAX_ROUNDS`, default 40) so a planner
that never stops planning cannot loop forever; the round cap is reported in the
agent log, the run record and the CLI detail line. Every round and every
executed call is logged byte-exact, and the CLI reports the client-side
execution record. The command succeeds when the final agent authority settles:
an ok receipt with a final answer instead of an exhausted time budget, and
either no tool calls at all or at least one successful call — exploratory
failures inside the authority's run are dataset backlog, not command failures.
The request timeout for both targets is raised from 30 s to
5 minutes (300000 ms), configurable via `START_NL_TIMEOUT_MS` / `timeoutMs`,
so complex agentic tasks can finish. A new boolean option `handoffTrace` /
`START_NL_HANDOFF_TRACE` (default false) hands the next target a compact trace
of what the previous agent target did — executed tool calls with their ok or
failed status, the truncated final answer, and any failure text — as a system
message before the user task message, so it does not recheck the work already
done; plain target receipts stay as they are.

The globally installed start command now exposes three interchangeable entry
points: `$`, `s`, and `start` — all linking to the same CLI. `s` is the short
form that avoids shell-quoting `$`; `start` is the spelled-out form. The CLI
entry point is committed executable, so a fresh global install always provides
all three names as fallbacks.

The CLI flag is `--natural-language`, the global config file is
`natural-language.json`, and environment overrides use the `START_NL_` prefix.
The default mode is unchanged: input still runs as a real shell command with
pattern recognition enabled.
