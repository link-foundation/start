import assert from 'node:assert/strict';

export async function waitForOutput(read, pattern) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const output = read();
    if (pattern.test(output)) {
      return;
    }
    await Bun.sleep(100);
  }
  assert.match(read(), pattern);
}

export async function withAttachedTerminal(
  { command, prefix },
  context,
  argv,
  interact,
  exitCode = 0
) {
  let output = '';
  const child = Bun.spawn([command, ...prefix, ...argv], {
    ...context,
    terminal: {
      cols: 120,
      rows: 30,
      data(_, bytes) {
        output += Buffer.from(bytes).toString();
      },
    },
  });
  try {
    await interact(child.terminal, () => output);
    await waitForOutput(
      () => output,
      /^executionAttach\r?$|Failed to attach to/m
    );
    assert.equal(await child.exited, exitCode, output);
    assert.match(
      output,
      exitCode ? /Failed to attach to/ : /^executionAttach\r?$/m
    );
    return output.replace(/\r/g, '');
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await child.exited;
    }
    child.terminal.close();
  }
}
