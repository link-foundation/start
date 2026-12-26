---
'start-command': minor
---

Use `--natural-language`, `START_NL_MODE` or a global `natural-language.lino`
definition to send tasks directly to Formal AI, Qwen or both. The JavaScript
package exposes `$`, `s` and `start`. Normal shell execution and substitutions
remain the default when the mode is off.

Select `agentTargets` to enable tool execution, agent-commander dispatch and
automatic cleanup. Configure request and task budgets, optional round limits,
handoff traces and summaries. Save per-target receipts and task logs for
offline replay. Migrate the former shadow settings to the new filename,
`natural-language:` root and `START_NL_` prefix. The draft
`natural-language.json` is read only when the Links Notation file is absent.

Use ordered anonymous substitution rules and retain support for legacy tables.
