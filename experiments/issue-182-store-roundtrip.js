// Does the top-level record.cgroupMemory object (issue #182) survive the
// .lino store round trip, including null fields?
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionStore, ExecutionRecord } from '../js/src/lib/execution-store.js';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-182-'));
const store = new ExecutionStore({ appFolder: dir, useLinks: false });
const record = new ExecutionRecord({
  command: 'x',
  cgroupMemory: { limitBytes: null, peakBytes: 123456789, oomEvents: 0, oomKills: 3 },
});
store.save(record);
console.log(JSON.stringify(store.get(record.uuid).cgroupMemory));
console.log(fs.readFileSync(path.join(dir, 'executions.lino'), 'utf8').slice(0, 2000));
fs.rmSync(dir, { recursive: true, force: true });
