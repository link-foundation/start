# Tested Examples

This page contains the examples that are checked by
`scripts/check-doc-examples.mjs`. Dynamic values in command output are shown as
placeholders: `<uuid>`, `<timestamp>`, `<duration>`, and `<log-path>`.

## Direct Command Logging

JavaScript package:

```bash
$ echo "Hello World"
```

Rust crate:

```bash
start echo "Hello World"
```

Normalized output for both implementations:

```text
│ session   <uuid>
│ start     <timestamp>
│
$ echo "Hello World"

Hello World

✓
│ finish    <timestamp>
│ duration  <duration>
│ exit      0
│
│ log       <log-path>
│ session   <uuid>
```

## Pipelines

Pass data into the wrapped command or quote the whole pipeline:

```bash
printf 'from stdin\n' | $ cat
$ 'printf "%s\n" "quoted pipeline" | cat'
```

In the first example, the command output between the timeline blocks is
`from stdin`. In the second, it is `quoted pipeline`.

## Docker Isolation

Use the default OS-matched image when you only need a shell-compatible
container:

```bash
$ --isolated docker -- echo "hello from docker"
```

Use the `link-foundation/box` images when an AI coding experiment needs a
preloaded development environment. The `box-js` image is the smallest match for
JavaScript/Bun workflows:

```bash
$ --isolated docker --image ghcr.io/link-foundation/box-js:latest -- bun --version
```

Use the full box when the command needs multiple language runtimes:

```bash
$ --isolated docker --image ghcr.io/link-foundation/box:latest -- bash -lc 'node --version && python --version && rustc --version'
```

`box-dind` images contain a Docker daemon and require elevated Docker runtime
permissions. See [the Docker-in-Docker example](../README.md#process-isolation)
for the `--privileged` option.

## Execution Store Query

```bash
$ --list --output-format json
```

An empty execution store returns:

```json
{ "count": 0, "executions": [] }
```

The documentation check creates an isolated store, runs a command, and verifies
that the resulting record is available in JSON and Links Notation.

## Runtime Prerequisites

Run the Docker examples with `--docker-default-image`, `--docker-box-js`,
`--docker-box` (both Box images), or `--docker-resource-controls` on a host with
Docker and the required images or resource controllers. On Linux, run
`--isolation-lifecycle` with Screen, tmux, and Docker to check cleanup and
`--keep-alive`. Run `--named-screen-status` to check the execution record
before and after a named Screen command exits. With a qualified
runtime configured as described in
[Formal AI mode](formal-ai.md), `--formal-ai-list` runs the documented listing
example, compares it with `ls -1A`, and verifies that the fixture is unchanged.
Pass `--implementation all` and `--rust-binary /path/to/start` to check both
editions with the same prerequisites.
