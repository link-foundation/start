# Testing natural language mode offline

Run the JavaScript suites from the repository root.

```sh
cd js
bun run test ./test/natural-language*.js ./test/regression-255-e2e.js
```

Both Bun test configurations disable automatic natural language mode and point
agent-commander and the OpenCode configuration at impossible paths. Test doubles
provide HTTP responses or a fake executable. The five `--use-formal-ai` CLI
scenarios use the stored #255 and #258 receipts with a local test server. The
package test runner disables the interactive live option even if the parent
environment enabled it. No local or remote model is required.

## Convert earlier recordings before collecting more

Scan the entire available task directory, including failed runs. Supply each
dataset once, since the local log and PR folder may contain the same runs.
Choose a new output name and keep the raw logs private. These commands work
from the repository root with an existing dataset or previously saved stdout.

```sh
bun scripts/convert-natural-language-runs.mjs --verify .start-nl > reviewed.json
bun scripts/convert-natural-language-runs.mjs --verify - < saved.stdout > stdout-cases.json
```

The converter accepts multiple directories or individual recording files. It
groups files by task and run stamp, preferring the CLI timeline and falling
back to a run record or per-target logs for older captures. Summarized stdout
alone lacks the timeline. Use the recorded task directory in that case.
Symlinks in the scanned tree are skipped. Empty, unsupported and oversized
recordings fail conversion so a partial dataset cannot silently replace prior
fixtures. Limits are 16 MiB per input, two distinct targets per run and 64
observed calls per target. Inspect interrupted or larger recordings separately.

`--verify` runs the universal regression suite on the converted data before
printing JSON, with a 30-minute ceiling. An unsuccessful check exits nonzero.
Review counts and expectations, then put the approved JSON in
`js/test/fixtures/natural-language/`. The next ordinary test run discovers it.
No prompt, command, response text, endpoint or file path goes in the fixture.
A prompt supplies only a broad task category. Without it the category is
`other`. Repeated cases have a count and run once per rendering style.

The replay substitutes safe temporary reads and writes for observed tool
successes and failures. It checks agent ordering, final authority, CLI verdicts,
both timeline formats, the saved transcript and conversion from older target
logs. A successful answer with invisible tool activity uses the delegated
verdict and rendering checks. Standalone older records may lack delegation or
execution order. Their fallback assumes direct tool use and Formal AI followed
by Qwen when both logs exist. Review those assumptions against the original
session. The fixtures measure observable behavior. They cannot establish
the correctness of a model's answer.

## Coverage and selection

The source for `pr1710.json` is the public
[Formal AI orchestration PR](https://github.com/link-assistant/formal-ai/pull/1710)
at commit `544c30d2399ccb7aff24b8b8086f54427ddbd624`. Six small CLI captures
and their adjacent prompt files yielded five distinct cases.

| Task                     | CLI log Git blob prefix        | Observed behavior                   |
| ------------------------ | ------------------------------ | ----------------------------------- |
| Count files              | `ee74872241c4`                 | Connection refusal then timeout     |
| Create and verify a note | `c0ec2803c193`, `36a11a49fd0f` | Answers without observed tool calls |
| Inspect Git status       | `3e6abdc876af`                 | Answers without observed tool calls |
| Read a note              | `4aebdd298734`                 | Answers without observed tool calls |
| Show recent commits      | `173f231a87f3`                 | Answer followed by timeout          |

`tool-outcomes.json` adds synthetic failure recovery, a final agent making
no progress and opaque delegated success. Use the counts as frequency within
the supplied sample only. Prioritize recurring tasks and missing failure
classes. Prefer a new offline case whenever an existing receipt can reproduce
the behavior.

## One exceptional live check

Only when offline evidence is insufficient and the user has explicitly
approved that exact run, select one of `list`, `read-only`, `edit`, `unsupported`
or `question` in a terminal. Start with a small read-only case. For example,
after approval for `list`, run from the repository root.

```sh
cd js
START_FORMAL_AI_ROOT=~/formal-ai START_FORMAL_AI_E2E=list bun test ./test/regression-255-e2e.js
```

Confirm the named request interactively. The old value `1` enables no live
cases. CI and noninteractive invocations stay offline. Only the selected
case can contact the checkout. It compares exit status, tool exits and
filesystem effect counts to the stored offline replay and prints those
observations as JSON. Convert differences into a regression before considering
another live run. For any separately approved natural language CLI capture,
run the full directory conversion above immediately, including after failures.
Do not loop over live cases or reuse approval for another request.
