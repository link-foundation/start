# Console Output Guidelines

Canonical rules for the timeline-format console output (the shape mirrored by
`js/src/lib/output-blocks.js` and rendered by the natural-language console
in `js/src/lib/natural-language-console.js`). The reference example lives in
`docs/case-studies/issue-96/README.md`.

## Timeline rules

1. **Bar metadata lines.** Metadata is drawn on the bar spine (`│`) with a
   10-character padded label, e.g. `│ session   <id>`, `│ exit      0`.

2. **Dollar-prefixed command lines.** Every executed command is drawn as
   `$ <command>` — one line, no other content on it.

3. **One empty line before and after command output.** The command line is
   followed by one truly empty line, then the output lines, then one truly
   empty line. When a result has no output at all, the command line is
   followed by one empty line and then the marker.

4. **The result marker stands alone.** The success (`✓`) or cross (`✗`) marker
   is drawn after the output on its own line. It never sits on the command
   line and never immediately follows it — there is always at least the
   output block (or an empty line) between the command and the marker.
   A failed result may carry an exit note (`✗ exit 3`) on the marker line.

5. **A bar spine line after every marker.** After every result marker comes
   one bar spine line (`│`). The timeline therefore never jumps from a marker
   straight into the next command line — the spine preserves the feeling of
   timeline continuation.

6. **Plain agent speech lines.** The agent's speech is printed as plain,
   un-prefixed lines: no bar, no dollar, no indentation (single style).

7. **One empty line before and after every speech block.** A non-empty
   speech block is surrounded by one truly empty line before and after,
   exactly like command output: the timeline reads spine, empty, speech,
   empty, next command — speech is never jammed against a spine or command
   line. Empty speech renders as nothing.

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
line, bar spine line) in `js/src/lib/output-blocks.js`.