/**
 * Spine-continuity wrapper for the timeline narration sink (docs/output-guidelines.md).
 *
 * In the new spine model, command blocks break the spine: the dollar command
 * line attaches directly to the spine line above it, so the block needs no
 * lead-in of its own — the empty line sits between the command and the output
 * instead. `createSpineGuardedNote` is the safety net for the remaining seams:
 * when the last line drawn is a bare non-spine, non-empty line (a result
 * marker, failure text, or a footer) and a dollar-prefixed command line
 * follows, one bar spine line is emitted first so the timeline never jumps
 * from a bare line into a command. When the previous line is already a spine
 * line or an empty line, no extra line is drawn, so the clean shape is
 * unchanged.
 */

// Alias for backward compatibility
const TIMELINE_MARKER = '│';

/**
 * True when a narration line already is a bar spine line: the bare marker
 * (`│`), or a bar metadata line (`│ label   value`).
 * @param {string|undefined} line - The last emitted line
 * @returns {boolean} Whether the line sits on the bar spine
 */
function isSpineLine(line) {
  return typeof line === 'string' && line.startsWith(TIMELINE_MARKER);
}

/**
 * True when a narration line is a dollar-prefixed command line.
 * @param {string|undefined} line - The line about to be emitted
 * @returns {boolean} Whether the line starts with the dollar prefix
 */
function isCommandLine(line) {
  return typeof line === 'string' && line.startsWith('$ ');
}

/**
 * True when a narration line is a completely empty line (the empty line a
 * command block opens with, or the empty lines around a handoff separator).
 * @param {string|undefined} line - The last emitted line
 * @returns {boolean} Whether the line is completely empty
 */
function isEmptyLine(line) {
  return line === '';
}

/**
 * Wrap a narration sink so the spine invariant holds across every seam. A
 * command block breaks the spine with its own completely empty leading line,
 * so a dollar-prefixed command line drawn right after an empty line needs no
 * lead-in. A lead-in bar spine line is drawn only when the last line is a
 * bare non-spine, non-empty line (a result marker, failure text, or footer)
 * — the guard is a safety net; the renderers keep the spine whole. The
 * wrapper is idempotent — wrapping an already-wrapped sink changes nothing.
 * @param {(line: string) => void} note - The raw narration sink
 * @param {{isSpineLine?: (line: string) => boolean, isCommandLine?: (line: string) => boolean}} [predicates]
 *   - Optional overrides of the line classifiers (tests only)
 * @returns {(line: string) => void} The guarded sink
 */
function createSpineGuardedNote(note, predicates = {}) {
  const spineLine = predicates.isSpineLine ?? isSpineLine;
  const commandLine = predicates.isCommandLine ?? isCommandLine;
  if (note?.__spineGuarded === true) {
    return note;
  }
  let lastLine;
  const guarded = (line) => {
    if (
      commandLine(line) &&
      lastLine !== undefined &&
      !spineLine(lastLine) &&
      !isEmptyLine(lastLine)
    ) {
      note(TIMELINE_MARKER);
    }
    note(line);
    lastLine = line;
  };
  guarded.__spineGuarded = true;
  return guarded;
}

module.exports = {
  TIMELINE_MARKER,
  createSpineGuardedNote,
  isEmptyLine,
  isCommandLine,
  isSpineLine,
};
