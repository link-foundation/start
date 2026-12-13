import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { Parser } from 'links-notation';

/**
 * Quote text as a clink reference: `"..."` with inner quotes doubled.
 * clink 4.x rejects backslash escapes inside references.
 * @param {string} text
 * @returns {string}
 */
function clinkReference(text) {
  return `"${text.replaceAll('"', '""')}"`;
}

function parseLinkedRecords(output) {
  const uuids = new Set();
  const properties = new Map();
  for (const { values } of new Parser({ maxDepth: 8 }).parse(output)) {
    // clink prints each match as (before) (after). Inspect the after links.
    for (const {
      id,
      values: [source, target],
    } of values[1]?.values ?? []) {
      if (!id || !source?.id || !target?.id) {
        continue;
      }
      if (
        source.id === 'ExecutionRecord' &&
        target.id === id &&
        id !== source.id
      ) {
        uuids.add(id);
      } else if (id.startsWith(`${source.id}.`)) {
        if (!properties.has(source.id)) {
          properties.set(source.id, new Map());
        }
        properties
          .get(source.id)
          .set(id.slice(source.id.length + 1), target.id);
      }
    }
  }
  return { uuids, properties };
}

function differentProperties(record, actual = new Map()) {
  const expected = new Map(
    Object.entries(record.toObject()).filter(
      ([, value]) => value !== null && value !== undefined
    )
  );
  return [...new Set([...expected.keys(), ...actual.keys()])]
    .filter((key) => {
      const value = expected.get(key);
      const target = actual.get(key);
      if (value === undefined || !target?.startsWith(`${key}=`)) {
        return true;
      }
      const text = target.slice(key.length + 1);
      if (typeof value !== 'object') {
        return text !== String(value);
      }
      try {
        return !isDeepStrictEqual(JSON.parse(text), value);
      } catch {
        return true;
      }
    })
    .sort();
}

/**
 * Check if clink is installed
 * @returns {boolean}
 */
function isClinkInstalled() {
  try {
    const result = spawnSync('clink', ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

export {
  clinkReference,
  differentProperties,
  isClinkInstalled,
  parseLinkedRecords,
};
