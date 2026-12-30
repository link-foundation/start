# Formal AI server defects observed in the natural-language smoke run — 2026-12-30

This document records four defects of the Formal AI server (container `formal-ai-server`, endpoint `http://127.0.0.1:8080/api/openai/v1`) observed during the natural-language smoke run of 2026-12-30.

## Run under observation

- **Task:** `Write the word hello into the file /tmp/opencode/nl-smoke.txt and then read that file back and print its contents.`
- **Run record folder:** `/home/konard/Archive/formal-ai/docs/development-log/2026-12-12-orchestration/raw/natural-language-data/write-the-word-hello-into-the-file-tmp-opencode-nl-smoke-txt-and-then-read-that-file-back-and-print-its-contents`
- **Run identity:** `2026-12-30T11-43-09-648Z-d2b1fd90-d7dd-4490-9e4a-e2fc406d34d2`
- **Overall result:** the run itself succeeded — both agent verdicts were `ok` (formal-ai: `succeeded — settled after 1 round(s)`; qwen: `succeeded — settled after 1 round(s)`).
- **Server health:** the Formal AI server container `formal-ai-server` on port 8080 showed **no errors** in its logs during the run; all defects below occurred at HTTP status 200 with `finish_reason: stop`.
- **Pipeline recovery:** the start-command natural-language pipeline detected the summary divergence (`summary-convergence.json`: `converged: false`, `qwenChangedFormalSummary: true`) and used the qwen summary as the final summary.

## Defect 1 — Summary truncated mid-sentence during path composition (`deformalize`, provenance `local_rules`)

The Formal AI summary of the run record was truncated mid-sentence while composing the path `/tmp/opencode/nl-smoke.txt`. The returned content ends abruptly with an unterminated backtick and a partial path:

```
│ The file `/tmp/opencode/nl-smoke.
```

**Evidence** (`*.formal-ai-summary.log`):

- The response `choices[0].message.content` ends with ``The file `/tmp/opencode/nl-smoke.`` — no closing backtick, no `.txt`, no sentence completion.
- The truncation was produced by the offline rule-based composition step `deformalize` (thinking step order 5, `source_event: response`, `source_origin` response composition), whose `detail`/`summary` carry the same truncated text: `Compose the answer: "… │ The file `/tmp/opencode/nl-smoke.".`
- The response carries `"provenance": ["local_rules"]` in `message.formal_ai`, confirming the output was composed by local offline rules rather than by the model, and the composition step dropped the tail of the path mid-sentence.
- The summarization prompt explicitly required: *"When the task expected a full reading of content, the summary reproduces that content completely."* The truncated summary fails that requirement.

## Defect 2 — Filename corruption: space inserted into `nl-smoke.txt`

The same output corrupted the filename `nl-smoke.txt` by inserting a space, rendering it as `nl-smoke. txt`.

**Evidence** (`*.formal-ai-summary.log`):

- The composed summary contains the command line rendered as:

  ```
  │ $ printf 'hello\n' > /tmp/opencode/nl-smoke. txt && cat /tmp/opencode/nl-smoke. txt
  ```

  Both occurrences show `nl-smoke. txt` (space between `nl-smoke` and `.txt`) instead of `nl-smoke.txt`.
- The input run record in the same request contains the correct spelling (`/tmp/opencode/nl-smoke.txt`), so the corruption was introduced by the Formal AI server's composition, not by the source data.
- The corruption also appears verbatim in `output_projection.content`, `output_projection.document.source`, and `output_projection.links_notation`, confirming it passed through the whole output pipeline uncorrected.
- The corrupted filename would not be a valid path for the file the task actually wrote/read, so the summary misrepresents the executed command.

## Defect 3 — Intent formalization router mislabeled a summarization request as an arithmetic task

The intent formalization router labeled the summarization request as an arithmetic task before dispatching it to the summarization handler.

**Evidence** (`*.formal-ai-summary.log`, `thinking_steps`):

- Step order 2, `step: "formalize"`, `detail: "arithmetic"`, `summary: "Formalize the request as an arithmetic task."`, `source_event: "intent_formalization:route"` — the router classified the request as arithmetic despite the request being *"Summarize the run record of this task…"*.
- Step order 3, `step: "dispatch_handler"`, `detail: "summarization_free_text"`, `summary: "Route to the summarization free text handler."`, `source_event: "intent"` — the request was then dispatched to the summarization handler, contradicting the arithmetic label recorded one step earlier.
- The mismatch is also visible in `reasoning_content`: `Formalize the request as an arithmetic task.` immediately followed by `Route to the summarization free text handler.` The mislabel is spurious and inconsistent with both the request text and the actual dispatch.

## Defect 4 — Output projection report: `compliant: false` with zero violations and seven unchecked rules

The output projection report marked the output non-compliant while listing zero violations and seven unchecked plain-language rules.

**Evidence** (`*.formal-ai-summary.log`, `output_projection.report`):

```json
"report": {
  "compliant": false,
  "lexical_density": "standard",
  "output_standard": "cnl-default",
  "unchecked": [
    "active-voice",
    "explicit-references",
    "unambiguous-vocabulary",
    "ace-grammar",
    "ste-dictionary",
    "plain-language-rules",
    "minimal-english-semantics"
  ],
  "violations": []
}
```

- `compliant` is `false` yet `violations` is empty — no concrete violation justifies the non-compliant verdict.
- Seven rules are listed as `unchecked`, including `plain-language-rules`, so the compliance verdict is not backed by any executed rule evaluation.
- The report therefore cannot distinguish "compliant by evidence" from "unverifiable": a `false` verdict with zero violations and seven unchecked rules is internally inconsistent and unreliable as a quality signal.

## Impact and containment

- None of the four defects caused the run to fail: both agents returned `ok`, and the pipeline's convergence check (`converged: false`) caught the divergent Formal AI summary and substituted the qwen summary as final.
- The defects are confined to the Formal AI server's summarization path (offline `local_rules` composition and the intent/output-projection reporting layers). The server container itself logged no errors during the run.