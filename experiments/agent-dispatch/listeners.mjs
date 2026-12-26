// Offline reproduction for link-foundation/command-stream#274 on 4.0.2 and 4.0.3:
// node experiments/agent-dispatch/listeners.mjs
import { getEventListeners } from 'node:events';
import { ProcessRunner } from '../../js/node_modules/command-stream/src/process-runner.mjs';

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
