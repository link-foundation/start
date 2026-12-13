#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { stripComments } from '../../js/node_modules/links-notation/dist/index.js';
import { decode } from '../../js/node_modules/lino-objects-codec/src/index.js';

const notation = '(\n  # only mirror to Qwen\n  enabled true\n  label "# kept"\n)';
const options = { readableOnly: true, rejectDuplicateKeys: true, maxDepth: 8 };
const expected = { enabled: true, label: '# kept' };
const result = decode({ notation, ...options });
console.log('raw:', JSON.stringify(result));
const filtered = decode({ notation: stripComments(notation), ...options });
console.log('filtered:', JSON.stringify(filtered));
assert.deepEqual(filtered, expected);
assert.notDeepEqual(result, expected);
