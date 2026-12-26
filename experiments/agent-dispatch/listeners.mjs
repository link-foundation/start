// Finite, offline reproduction for command-stream 4.0.2. Run from the checkout:
// node experiments/agent-dispatch/listeners.mjs
import { getEventListeners } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const resolve = createRequire(
  new URL('../../js/package.json', import.meta.url)
).resolve;
const { ProcessRunner } = await import(
  pathToFileURL(resolve('command-stream/process-runner'))
);
const { signal } = new globalThis.AbortController();
for (let run = 1; run <= 3; run += 1) {
  const runner = new ProcessRunner(
    { mode: 'exec', file: process.execPath, args: ['-e', 'process.exit(0)'] },
    { signal, stdin: 'ignore', mirror: false, capture: false }
  );
  await runner;
  await runner.waitForExit();
  console.log(run, getEventListeners(signal, 'abort').length);
}
