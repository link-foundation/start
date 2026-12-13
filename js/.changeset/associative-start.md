---
'start-command': major
---

Read global shadow settings and natural language aliases from indented Links Notation. Migrate shadow.json to shadow.lino and use indented rule links for custom aliases.

Accept flat Links Notation groups for isolation backends, session names, images, and endpoints. Existing bare values and whitespace-separated stacks still work. Nested commands preserve their shell syntax and share an execution ID while writing separate logs.

Wait for attached tmux commands when the caller has no terminal, including through an SSH hop. Preserve the pane output and command exit code.

Verify stored execution properties against their linked copies after saving and keep those copies in sync during stale execution cleanup.

Pass `--` and every later argument to the child when the child command name precedes the separator.

Keep newly created isolation accounts available until detached Screen and tmux commands finish. Report the full account name in the start and finish metadata.
