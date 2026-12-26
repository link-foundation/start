import { ProcessRunner } from '../../js/node_modules/command-stream/src/process-runner.mjs';

const child = 'setTimeout(() => {}, 3000)';
const leader = `
  import { spawn } from 'node:child_process';
  const worker = spawn(
    process.execPath, ['-e', '${child}'], { stdio: 'ignore' }
  );
  console.log(worker.pid);
  worker.unref();
`;
const runner = new ProcessRunner(
  { mode: 'exec', file: process.execPath, args: ['--input-type=module', '-e', leader] },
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
