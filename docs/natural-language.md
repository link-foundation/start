# Natural language mode

The JavaScript package installs `start`, `s` and `$`. The Rust executable is
`start`. Both accept a single request with `--natural-language` or use the
global setting for top-level invocations. Quote task text so your own shell
leaves it intact. The launcher sends the text directly to the selected
targets, skipping command execution and substitutions. Nested launches
retain the shell contract. For deterministic, read-only Formal AI execution
see [the separate Formal AI mode](formal-ai.md).

## Configure a collection

Adapt [the example](../examples/natural-language.lino) and save it at
`$XDG_CONFIG_HOME/start-command/natural-language.lino` or, without XDG,
`~/.config/start-command/natural-language.lino`. Environment settings take
priority. For a one-off override, use `START_NL_TARGETS=qwen` to select Qwen
alone or `START_NL_MODE=0` to turn off global routing.

When migrating from `shadow.lino`, rename the file and its top-level
definition to `natural-language:`. Replace `--shadow` with
`--natural-language` and `START_SHADOW_` with `START_NL_`. For earlier JSON
settings, transfer the fields to Links Notation or save the JSON as
`natural-language.json` in the same directory. Only an absent Links Notation
file permits JSON fallback. Malformed definitions and duplicate keys discard
the file settings. Use `START_VERBOSE=1` for a diagnostic without file contents.

| Setting | Environment variable | Behavior |
| --- | --- | --- |
| `enabled` | `START_NL_MODE` | Off by default |
| `targets` | `START_NL_TARGETS` | `formal-ai`, then `qwen`. Use commas or spaces in the environment |
| `formalAiBaseUrl`, `qwenBaseUrl` | `START_NL_FORMAL_AI_BASE_URL`, `START_NL_QWEN_BASE_URL` | OpenAI-compatible base URLs. Each receives a POST to `/chat/completions` with the target as model |
| `executionMode` | `START_NL_EXECUTION_MODE` | `sequential` by default. Choose `parallel` for independent tasks |
| `timeoutMs` | `START_NL_TIMEOUT_MS` | 300000 per request |
| `logDir` | `START_NL_LOG_DIR` | Absolute path or relative to `prDir` when set, otherwise the working directory |
| `prDir` | `START_NL_PR_DIR` | Review checkout or dataset folder, also used as the log folder when `logDir` is absent |

With neither directory configured, recordings go under `.start-nl`. A task
folder holds `prompt.md` and timestamped per-target receipts. Repeating the
same prompt adds receipts to its folder. Different prompts that normalize
to the same name get separate folders. When the two directories differ,
each receives the current run. The launcher leaves review and publication to
you. Paths, prompts, commands, credentials and raw responses may be sensitive.

In plain collection mode, a missing URL, HTTP failure or timeout produces an
error receipt. Exit zero means the collection completed. Inspect each receipt
to check provider success. Failure to save a required recording fails the run.

## Using `s` with the local targets

The `s` command sends one request to the configured collection: Formal AI
runs first as the agent, then Qwen corrects. Quote the task text so your own
shell leaves it intact. With the local endpoints from the table above,

```bash
$ s 'Inspect the working tree before changing a file.'
$ START_NL_TARGETS=formal-ai s 'Draft the release notes.'
$ START_NL_TARGETS=qwen s 'Check the summary receipts.'
```

For the JSON fallback, save `~/.config/start-command/natural-language.json`:

```json
{
  "enabled": true,
  "targets": ["formal-ai", "qwen"],
  "formalAiBaseUrl": "http://127.0.0.1:8080/api/openai/v1",
  "qwenBaseUrl": "http://127.0.0.1:9932/v1",
  "executionMode": "sequential",
  "timeoutMs": 86400000,
  "summarize": true,
  "summaryTransport": "agent-commander"
}
```

`targets` selects the collection in order. `summaryTransport` routes the
summarization chain: the default `agent-commander` dispatches both
summarizer steps through the start-agent CLI, the same route as the agentic
path. Direct HTTP is opt-in only — set `summaryTransport` to `http` (or
`START_NL_SUMMARY_TRANSPORT=http`) to post directly to the configured
endpoints. HTTP is never the default; it also takes over automatically when
agent-commander is unavailable or cannot launch. See
[the pi coding agent setup](pi-coding-agent.md) for an alternative agent CLI
that emits thinking events natively.

## Enable tools in the JavaScript CLI

Plain targets have no client-side tools. To enable them for one target, add
the following settings under the existing `natural-language:` definition.
Only select a target you trust. Its tools can read, write and edit files and
run commands with your account's permissions. The working directory does
not provide isolation. Parallel agents can modify the same files.
The built-in `edit` tool requires complete UTF-8 input and limits both the
original file and the edited result to 16 MiB. The `write_file` tool requires
an explicit content string. An empty string clears the file.

```lino
  agentTargets:
    qwen
  maxRounds 12
  agentCleanup true
  agentSystemPrompts:
    qwen:
      executing "Inspect the working tree before changing a file."
      summarizing "List the files changed and checks run."
  targetEnv:
    formal-ai:
      FORMAL_AI_INSTALL_GRANT workspace
```

An explicit `targetEnv` map for a target replaces its defaults. Formal AI
receives the workspace grant shown above by default. Qwen has no default
environment grant. Values go in the HTTP or wrapper payload, or in the
native commander's environment. Set prompt overrides with
`START_NL_FORMAL_AI_EXECUTING_SYSTEM_PROMPT` or the corresponding
`QWEN` and `SUMMARIZING` variants, and the `PI` variants for the pi target.

The pi target dispatches through the pi tool instead of the opencode tool:
its `--model` pattern resolves against `~/.pi/agent/models.json` (see
[the pi coding agent setup](pi-coding-agent.md)), the `:<thinking>` suffix
enables thinking, and the file's `contextWindow` / `maxTokens` bound its
request budget the same way OpenCode limits bound the opencode targets.

The launcher looks for `agentCommander`, the optional
`~/.config/start-command/start-agent-bun` wrapper, `start-agent` on PATH,
then the installed `agent-commander` package. In `auto` mode the PATH and
package entries use the native OpenCode invocation and a private prompt
file. Explicit paths and the optional wrapper default to a JSON request
on stdin with `--model` and `--json`. The wrapper's source of truth is
`js/src/bin/start-agent-bun`: it forwards the model's reasoning fields
(`reasoning_content`, `reasoning`, `thinking` and the Formal AI
`thinking_steps`) through the receipt envelope so the per-target log
records the thinking, keeps request-side reasoning in the flattened
prompt, and execs the agent CLI named by `START_NL_START_AGENT` (the
installed `agent-commander` CLI by default). The wrapper maps the bare
`qwen` target to `strata/qwen`, the local provider serving the configured
qwen endpoint, because agent-commander maps `formal-ai` to
`formalai/formal-ai` but leaves a bare `qwen` reference unmapped. An
example of the provider configuration lives at
[examples/opencode.json](examples/opencode.json); for an agent CLI that
emits thinking events natively instead of dropping reasoning from JSON
output, see [the pi coding agent setup](pi-coding-agent.md).
Set `agentCommanderProtocol native` when pointing directly at the native
executable. Completed native tool calls are recorded once. The
summarization chain dispatches through agent-commander by default as well,
so the same setting routes both the agentic path and both summarizer steps.
If the launcher is missing or cannot start, the configured HTTP endpoint can
take over. After a dispatch starts, a failure is recorded without retrying
the work through another transport.

The following keys also accept environment overrides using `START_NL_` plus
the uppercase name with underscores, for example `START_NL_AGENT_CLEANUP=0`.

| Key | Default and effect |
| --- | --- |
| `agentTargets` | Empty. Select a subset of `targets` |
| `agentCommander`, `agentCommanderProtocol` | Automatic discovery and `auto`. Protocol options include `native` and `stdin` |
| `agentCleanup` | True. Close owned POSIX process groups or Windows jobs on exit. Set false for wrappers that intentionally retain workers |
| `agentTimeBudgetMs`, `maxRounds` | 86400000 per agent. Set a positive round limit for shorter runs. No fixed round limit by default |
| `agentMaxOutputBytes`, `agentHistoryBytes` | 33554432 each. Limit child output and retained agent history |
| `agentContextBudget` | 240000 characters, subject to model limits from OpenCode. Override the config path with `START_NL_OPENCODE_CONFIG` |
| `agentModels` | Empty. Per-target model patterns the agent tool resolves itself. The pi target declares thinking-enabled patterns per provider (`formal-ai/formal-ai:high`, `qwen/<model>:high`); every declared pattern is dispatched separately, each with its own run, session block, trace handoff and budget |
| `handoffTrace` | False. Pass a compact trace between sequential agent targets |
| `timelineStyle`, `embedJson` | `single` and false. Choose `nested` or enable embedded JSON for more detail |
| `summarize` | False. Enable a Formal AI and Qwen summary chain over a bounded transcript tail or run record. Keep the complete transcript on disk |
| `summaryTransport` | `agent-commander`. The summary chain dispatches through agent-commander by default; `http` posts directly to the configured endpoints and is never the default |
| `summaryInputBudget`, `summaryParts` | 12000 and 2. Larger inputs split recursively with up to 64 pieces per step. A reduction that cannot shrink stops with a diagnostic |
| `summaryFormat`, `summarySpine` | `plain` and false. Select `markdown` or enable timeline markers |

Each request and shell tool gets at most the remaining agent time. The
launcher records each completed tool and checks the history budget before
starting another, including within one response.

The final agent determines success. A direct agent must settle and complete
at least one tool call successfully. A delegated answer can succeed when
the wrapper handles tools privately. A failed final agent, exhausted budget
or recording failure returns a nonzero status. Earlier attempts remain in
the receipts.

Set `START_NL_VERBOSE=1` for dispatch tracing. Use `START_NL_VERBOSE_LOG`
to select a private destination. A user-managed server or a worker that
deliberately creates a separate POSIX session can outlive the command.
See [resource ownership](resource-management.md), [output conventions](output-guidelines.md)
and [offline replay](offline-replay.md) for validation and known limits.
