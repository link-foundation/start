/** Reproduce duplicate CPR responses when relaying openTerminal to a real terminal. */
import assert from 'node:assert/strict';
import { resolve } from 'node:path';

const { openTerminal } = await import(Bun.resolveSync('command-stream', resolve(import.meta.dir, '../../js')));

const query = '\x1b[6n';
const program = String.raw`
import os, select, time, tty
tty.setraw(0)
os.write(1, b'ready')
assert select.select([0], [], [], 2)[0] and os.read(0, 1) == b'x'
os.write(1, b'\x1b[6n')
end = time.monotonic() + 1
replies = b''
while time.monotonic() < end and len(replies) < 128:
    if select.select([0], [], [], max(0, end - time.monotonic()))[0]:
        replies += os.read(0, 128 - len(replies))
os.write(1, repr(replies).encode())
`;
for (const autoReply of [undefined, false]) {
  const session = await openTerminal({
    file: 'python3',
    args: ['-c', program],
    cols: 116,
    rows: 34,
    autoReply,
    timeoutMilliseconds: 5000,
  });
  try {
    let sent = false;
    session.process.onData((data) => {
      if (!sent && String(data).includes(query)) {
        // Model the reply from an outer terminal which received the same bytes.
        sent = true;
        session.process.write('\x1b[9;9R');
      }
    });
    await session.waitFor('ready');
    await session.send({ text: 'x' });
    const result = await session.finished();
    const replies = result.output.match(/\d+;\d+R/g) ?? [];
    console.log({ autoReply: autoReply !== false, replies });
    assert.equal(result.exitCode, 0);
    assert.equal(replies.length, autoReply === false ? 1 : 2);
    assert.ok(replies.includes('9;9R'), 'missing outer terminal reply');
  } finally {
    if (session.running) {
      await session.close();
    }
  }
}
