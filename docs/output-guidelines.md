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

3. **One empty line before and after command output.** The command line is
   followed by one truly empty line, then the output lines, then one truly
   empty line. When a result has no output at all, the command line is
   followed by one empty line and then the marker.

4. **The result marker stands alone.** The success (`✓`) or cross (`✗`) marker
   is drawn after the output on its own line. It never sits on the command
   line and never immediately follows it — there is always at least the
   output block (or an empty line) between the command and the marker.
   A failed result may carry an exit note (`✗ exit 3`) on the marker line.

5. **A bar spine line after every marker, and a lead-in spine line before
   every command line.** After every result marker comes one bar spine line
   (`│`). Before every dollar-prefixed command line there is always a bar
   spine line (`│`) immediately above it: when the line before a command is
   not already a spine line — a session footer, a speech block, the summary
   block, or a round-failure line — one lead-in spine line is drawn first.
   When the previous line is already a spine line (for example right after a
   session header separator or a command block's closing spine) no extra line
   is drawn, so the clean shape is unchanged. The timeline therefore never
   jumps from a marker, speech block, footer or summary straight into the
   next command line — the spine preserves the feeling of timeline
   continuation (enforced by `createSpineGuardedNote` in
   `js/src/lib/spine-sink.js`, wired into `js/src/lib/natural-language-console.js`).

6. **Plain agent speech lines.** The agent's speech is printed as plain,
   un-prefixed lines: no bar, no dollar, no indentation (single style).

7. **One empty line before and after every speech block.** A non-empty
   speech block is surrounded by one truly empty line before and after,
   exactly like command output — speech is never jammed against a spine or
   command line. A speech block never leaves a following command line
   without its leading spine: the block reads spine, empty, speech, empty,
   lead-in spine, next command. Empty speech renders as nothing.

8. **Bar separators between sessions.** An empty bar line (`│`) separates
   one session block from the next.

9. **`embedJson` keeps raw JSON rendering.** By default narration is
   human-readable and raw JSON is stripped; when `embedJson` is true, the raw
   JSON rendering is kept instead.

10. **The mode is the single source of console rendering.** The
    natural-language mode streams every session, the summary block and the
    final authority answer itself; the CLI never re-prints what the mode
    already streamed — no duplicate answer or calls summary lines.

## Canonical command-block shape

A tool call block renders as:

```
$ <command>
<empty>
<output lines>
<empty>
<result marker>            (optionally with an exit note, e.g. `✗ exit 3`)
│                          (bar spine — timeline continuity)
```

When the result has no output:

```
$ <command>
<empty>
<result marker>
│
```

These rules are implemented by the helper functions
`createResultMarkerLine` (marker line with the optional exit note) and
`createCommandBlockClosing` (empty line, output lines, empty line, marker
line, bar spine line) in `js/src/lib/output-blocks.js`, and by the spine
invariant guard `createSpineGuardedNote` in `js/src/lib/spine-sink.js`, which
wraps the narration sink so a lead-in spine line is emitted immediately before
every dollar-prefixed command line whenever the last drawn line is not already
a bar spine line.