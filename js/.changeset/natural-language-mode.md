---
'start-command': minor
---

Rename shadow mode to natural language mode everywhere and implement its
multi-agent semantics. In natural language mode `$ <input>` treats the input as
natural language only: the shell contract does not run, pattern recognition is
disabled, and the configured agents answer the task (Formal AI first, then Qwen
double-checks — sequential is the default, parallel is opt-in via
`executionMode` / `START_NL_EXECUTION_MODE`). The request timeout for both
targets is raised from 30 s to 5 minutes (300000 ms), configurable via
`START_NL_TIMEOUT_MS` / `timeoutMs`, so complex agentic tasks can finish. The
CLI flag is `--natural-language`, the global config file is
`natural-language.json`, and environment overrides use the `START_NL_` prefix.
The default mode is unchanged: input still runs as a real shell command with
pattern recognition enabled.
