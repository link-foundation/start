# How we do development — the meta-loop

> This document records the earlier collection process. For current testing,
> follow [offline replay](offline-replay.md). Use existing captures first.
> Any live test requires explicit approval for that one task, followed by
> conversion and verification before another run. Keep raw logs private.

This was the operating process for the requirements-audit work across the three
pull requests: start-command #291, formal-ai #1710, disk-space-saviour #95. The
architect's verbatim instructions live in formal-ai
`docs/architect-notes/2026-12-13-natural-language-mode-executes-and-the-meta-loop.md`.

## The rules

1. **`$`/`s` first — for everything.** Reading, editing, every shell command,
   every tool call, and the repairs themselves are expressed as natural-language
   tasks and run through `$`/`s` (natural language mode). The orchestrator does
   not call its own read/edit/write/shell tools for the work.
2. **Manual fallback only when `$`/`s` fails.** The failure is logged, not
   hidden. The fallback is temporary: it unblocks the task while the gap that
   caused it is fixed, so the next `$`/`s` attempt succeeds.
3. **Always accumulate the dataset, no exception.** Every `$`/`s` run — success
   or failure — is logged byte-exact into `natural-language-data/` and committed
   into the formal-ai pull request. Failed runs are the backlog, not noise.
4. **Batches.** Finish the current fixing batch, then take the next. Collection
   runs continuously *throughout* each batch; we do not alternate between
   collecting and fixing.
5. **Fix order.** When `$`/`s` fails, fix the start-command interface first, then
   fix Formal AI to be less gapped compared to the Qwen subagent.
6. **JavaScript first.** A requirement is implemented and tested in
   JavaScript/bun first; Rust parity is a later, separate step. We never start
   with Rust.

## Natural language mode executes tasks

In this repository, `$`/`s` in natural language mode sends the task to configured
agent targets with the agentic tool set advertised (`read_file`, `write_file`,
`run_shell_command`). Formal AI plans tool calls; the client executes them in the
working directory and feeds the results back until the target stops planning or
the per-agent wall-clock budget elapses (24 hours by default; there is no round
cap, so a long multi-step task is never cut off by an arbitrary count). Every
round, planned call, and executed result is logged byte-exact, and the CLI
reports the client-side execution record — the truth about what actually ran —
independent of the target's narrative. The command succeeds when the final agent
authority settles: an ok receipt with a final answer instead of an exhausted
time budget, and either no tool calls at all or at least one successful call.
Exploratory tool failures inside the authority's run are dataset backlog, not
command failures — the corrector recovers from them.

Agent targets are opt-in (`agentTargets` / `START_NL_AGENT_TARGETS`); the shared
golden contract pins the plain question-answering request shape, so the default
target list stays empty and existing fixtures are unchanged.

## The goal

Formal AI fully stabilized and **not worse than Qwen on coding tasks**, across
the three pull requests. We are done with a fix only when the next `$`/`s`
attempt actually succeeds; the dataset keeps growing until then.