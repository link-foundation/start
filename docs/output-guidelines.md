# Console Output Guidelines

Canonical rules for the timeline-format console output (the shape mirrored by
`js/src/lib/output-blocks.js` and rendered by the natural-language console
in `js/src/lib/natural-language-console.js`). The reference example lives in
`docs/case-studies/issue-96/README.md`.

## Timeline rules

1. **Bar metadata lines.** Metadata is drawn on the bar spine (`│`) with a
   10-character padded label, e.g. `│ session   <id>`, `│ exit      0`.

2. **Dollar-prefixed command lines.** Every executed command is drawn as
   `$ <command>` — one line, no other content on it. The full command is
   printed: command lines are never truncated and never cut with an ellipsis,
   however long the command string is. Shell tool calls render as the dollar
   plus the command string alone — the `run_shell_command` tool name is never
   prefixed on the line, because the dollar prefix already symbolizes running
   the command in a shell. Read and write file calls keep their plain tool
   labels (`$ read <path>`, `$ write <path>`).

3. **Command blocks break the spine.** A command block opens with the dollar
   command line, which attaches directly to the spine line above it — no empty
   line between them — then exactly one empty line, then the output lines, then
   exactly one empty line, then the result marker on its own line, and the
   spine resumes immediately with a bar line (`│`) — the marker is directly
   adjacent to the spine line with no empty line between them. The empty lines
   sit inside the block, around the output: the block never carries content on
   its edges and the command line is never separated from the spine above it.
   The result marker (`✓` / `✗`) stands alone on its own line — never on the
   command line and never immediately after it. A failed result carries its
   exit note in parentheses on the marker line (`✗ (exit 3)`): the failure
   cross, a space, then the exit code in parentheses. Success markers stay bare
   (`✓`). When a result has no output the block reads: dollar command, one
   empty line, marker, bar spine line — the single empty line serves both
   separations. Speech never sits between the marker and the spine resume — the
   closing sequence is emitted in one piece.

4. **Speech inside the spine.** The assistant text an agent emits is drawn
   inside the spine: one line per text line, each prefixed with a bar and a
   space (`│ <line>`). The speech group is surrounded by empty spine lines —
   a bar alone with no content — above and below, so speech is separated from
   the surrounding lines but never breaks the spine. Empty speech renders as
   nothing. This speech rendering applies to both agent targets (formal-ai
   and qwen): the renderer set is drawn once from config and used for every
   session.

5. **The no-output marker.** When an agent round produces neither speech nor
   tool calls, an explicit line inside the spine reads `(no output)`, so the
   emptiness of the round is visible instead of a bare verdict. The marker is
   a bar-prefixed spine line: `│ (no output)`.

6. **T-shaped agent handoff separator.** Between one agent section and the
   next agent header, a proper T junction is drawn: a tee connector character
   (`├`, the vertical bar spine with a horizontal run branching from it)
   followed by a fixed run of horizontal box-drawing dashes, for a total
   width of 50 characters (the tee plus 49 dashes). The separator sits
   between the previous verdict line and the next agent header, surrounded
   by bar spine lines (`│`) above and below — never by completely empty
   lines — so the handoff between agents is unmistakable while the spine
   column continues down the left edge.

7. **Verdicts reflect actual work.** An agent target verdict may only say
   `succeeded` when the target did real work — at least one successful tool
   call or a non-empty final answer. A session made only of failed tool calls
   with empty speech renders `failed` with a work note such as
   `all 1 tool call(s) failed`, and a session that settles with no work at
   all renders `no progress`. The `settled after N round(s)` detail stays on
   the line. The summary block applies the same rule to the final authority
   line, so the final verdict never claims success for a failed-only or
   no-work session.

8. **`embedJson` keeps raw JSON rendering.** By default narration is
   human-readable and raw JSON is stripped; when `embedJson` is true, the raw
   JSON rendering is kept instead.

9. **The mode is the single source of console rendering.** The
   natural-language mode streams every session, the summary block and the
   final authority answer itself; the CLI never re-prints what the mode
   already streamed — no duplicate answer or calls summary lines.

## Canonical shapes

A tool call block breaks the spine and resumes it — the marker is directly
adjacent to the spine line:

```
<spine line above>         (no empty line between it and the command)
$ <command>
<empty>
<output lines>
<empty>
<result marker>            (bare `✓` on success; `✗ (exit 3)` on failure)
│                          (bar spine — timeline resumes immediately)
```

When the result has no output, one empty line carries both separations:

```
<spine line above>         (no empty line between it and the command)
$ <command>
<empty>
<result marker>
│
```

Agent speech sits inside the spine, separated by empty spine lines:

```
│
│ <speech line>
│ <speech line>
│
```

A settled agent round with no speech and no tool calls draws the no-output
marker inside the spine:

```
│ (no output)
```

Session verdict footers name the work actually done, never a false success:

```
│ verdict   succeeded — settled after 2 round(s)
│ error     failed — all 1 tool call(s) failed, settled after 2 round(s)
│ verdict   no progress — settled after 1 round(s)
```

Between one agent section and the next agent header, the T-shaped handoff
separator sits between bar spine lines (never completely empty lines):

```
│ verdict   succeeded — settled after 2 round(s)   (previous verdict line)
│                                                 (bar spine line)
├───────────────────────────────────────────      (tee + 49 dashes = 50 chars)
│                                                 (bar spine line)
│ agent     qwen                                  (next agent header)
```

These rules are implemented by `createCommandBlockClosing` (output lines,
empty line, marker line, bar spine line — marker adjacent to the spine) and by
`toolResultLines` (the command line attached straight to the spine above it,
then the empty line between it and the output) in
`js/src/lib/natural-language-console.js`, and by `createHandoffSeparatorLine` (tee connector `├` plus 49 dashes, 50
characters total) in `js/src/lib/output-blocks.js`, and by `spineSpeechLines`
(bar-prefixed speech inside empty spine lines), `noOutputLine`
(`│ (no output)`) and `handoffSeparatorLines` (bar spine line, T-shaped
separator, bar spine line) in `js/src/lib/natural-language-console.js`.