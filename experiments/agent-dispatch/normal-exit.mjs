import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const resolve = createRequire(
  new URL('../../js/package.json', import.meta.url)
).resolve;
const { ProcessRunner } = await import(
  pathToFileURL(resolve('command-stream/process-runner'))
);
const child = 'setTimeout(() => {}, 3000)';
const leader = `
  const worker = require('node:child_process').spawn(
    process.execPath, ['-e', '${child}'], { stdio: 'ignore' }
  );
  console.log(worker.pid);
  worker.unref();
`;
const runner = new ProcessRunner(
  { mode: 'exec', file: process.execPath, args: ['-e', leader] },
  { stdin: 'ignore', mirror: false, capture: false }
);
let pid = '';
runner.on('stdout', (chunk) => (pid += chunk));
await runner;
await runner.waitForExit();
try {
  process.kill(Number(pid.trim()), 0);
  console.log('worker still alive');
} catch {
  console.log('worker stopped');
}
