/**
 * Spine-continuity wrapper for the timeline narration sink (docs/output-guidelines.md).
 *
 * Invariant: every dollar-prefixed command line is immediately preceded by a
 * bar spine line (`│`). When a plain agent speech block sits between a result
 * marker (or the header, a footer, the summary block, or a round-failure
 * line) and the next command line, the raw timeline read
 * marker → spine → empty → speech → empty → `$ …` leaves the command without
 * a leading spine. `createSpineGuardedNote` closes that seam: before a
 * dollar-prefixed command line it emits one bar spine line whenever the last
 * line drawn is not already a bar spine line. When the previous line is
 * already a spine line — right after a session header separator or a command
 * block's closing spine — no extra line is drawn, so the clean shape is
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
 * Wrap a narration sink so the spine invariant holds across every seam:
 * after a marker, after a speech block, after a session footer, after the
 * summary block, and after a round-failure line. The wrapper is idempotent —
 * wrapping an already-wrapped sink changes nothing.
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
    if (commandLine(line) && lastLine !== undefined && !spineLine(lastLine)) {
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
  isCommandLine,
  isSpineLine,
};
