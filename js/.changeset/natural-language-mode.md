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
`$ <task>` does the work, not just describes it. Every round and every
executed call is logged byte-exact, and the CLI reports the client-side
execution record. The command succeeds when the final agent authority settles:
an ok receipt with a final answer instead of an exhausted time budget, and
either no tool calls at all or at least one successful call — exploratory
failures inside the authority's run are dataset backlog, not command failures.
The request timeout for both targets is raised from 30 s to
5 minutes (300000 ms), configurable via `START_NL_TIMEOUT_MS` / `timeoutMs`,
so complex agentic tasks can finish.

The globally installed start command now exposes three interchangeable entry
points: `$`, `s`, and `start` — all linking to the same CLI. `s` is the short
form that avoids shell-quoting `$`; `start` is the spelled-out form. The CLI
entry point is committed executable, so a fresh global install always provides
all three names as fallbacks.

The CLI flag is `--natural-language`, the global config file is
`natural-language.json`, and environment overrides use the `START_NL_` prefix.
The default mode is unchanged: input still runs as a real shell command with
pattern recognition enabled.
