# Run OpenCode in an attached terminal

With OpenCode installed, open a terminal and launch it directly or in a terminal
multiplexer. Install GNU Screen or tmux to try its corresponding command.

```bash
$ opencode
$ -i screen -- opencode
$ -i tmux -- opencode
```

In each session, resize the terminal and enter `/exit`. The last OpenCode
screen remains in scrollback above the `finish` block.

On Linux, Docker can run the standalone Linux OpenCode binary if it matches the
container architecture. Use a binary from the OpenCode release archive and set
`OPENCODE_BINARY` to its absolute path.

```bash
$ -i docker --image debian:bookworm-slim --always-cleanup-container \
  --volume "${OPENCODE_BINARY}:/usr/local/bin/opencode:ro" \
  -- /usr/local/bin/opencode --pure /tmp
```

The [OpenCode case study](../dev/log/issues/280/pulls/282/README.md) includes
recorded sessions and automated reproduction steps.
