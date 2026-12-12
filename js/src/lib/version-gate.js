/**
 * Version-only and empty-argument gate for start-command.
 *
 * Answers the invocations that must be handled before the command is parsed:
 * `$ --version`, `$ -v` (optionally with `--`, `--verbose`, `--debug`) and a
 * bare `$` with no arguments (issue #22).
 */

const { printVersion } = require('./version');
const { printUsage } = require('./usage');

const VERSION_RELATED_ARGS = ['--version', '-v', '--', '--verbose', '--debug'];

/**
 * Whether the arguments are a version-only invocation.
 * @param {string[]} args - Raw argv after the program name
 * @returns {boolean}
 */
function isVersionOnly(args) {
  const hasVersionFlag =
    args.length >= 1 && (args[0] === '--version' || args[0] === '-v');
  if (!hasVersionFlag) {
    return false;
  }
  return args.every(
    (arg) => VERSION_RELATED_ARGS.includes(arg) || arg === args[0]
  );
}

/**
 * Handle version-only and empty-argument invocations.
 * @param {string[]} args - Raw argv after the program name
 * @param {boolean} verbose - Whether verbose output is enabled
 * @returns {boolean} true when the invocation was handled and should exit 0
 */
function handleVersionGate(args, verbose) {
  if (isVersionOnly(args)) {
    const verboseWithVersion = args.some(
      (arg) => arg === '--verbose' || arg === '--debug'
    );
    printVersion(verboseWithVersion || verbose);
    return true;
  }
  if (args.length === 0) {
    printUsage();
    return true;
  }
  return false;
}

module.exports = { handleVersionGate, isVersionOnly };
