/**
 * Shadow-mode CLI wiring for start-command (issue #284).
 *
 * Keeps the CLI entry point small: the shadow decision (enabled globally via
 * START_SHADOW_MODE / config file, or per call via --shadow) and its run live
 * here so cli.js only delegates.
 */

const { loadShadowConfig } = require('./shadow-config');
const { runShadowMode } = require('./shadow-mode');

/**
 * Mirror the task through the configured shadow targets when shadow mode is
 * enabled. Start the requests alongside the command and publish the prompt
 * and receipts once it finishes. Returns whether a mirror was written.
 * @param {object} options
 * @param {object} options.wrapperOptions - Parsed wrapper options (shadow flag)
 * @param {string} options.request - Raw task text
 * @param {Promise<void>} options.waitForCommand - Signals command completion
 * @param {boolean} [options.verbose] - Report configuration failures
 * @param {Function} [options.note] - Progress note sink (stderr)
 * @param {Function} [options.report] - Summary sink (stdout)
 * @returns {Promise<boolean>} true when a shadow mirror was logged
 */
async function maybeRunShadowMode(options) {
  const {
    wrapperOptions,
    request,
    waitForCommand,
    verbose,
    note = () => {},
    report = () => {},
  } = options;
  try {
    const config = loadShadowConfig(process.env, verbose ? note : undefined);
    if (!wrapperOptions.shadow && !config.enabled) {
      return false;
    }
    const summary = await runShadowMode({
      request,
      config,
      waitForCommand,
      note,
    });
    report(
      `[shadow] logged ${summary.results.length} target(s) into ${summary.taskDir}`
    );
    return summary.results.length > 0;
  } catch (error) {
    note(`[shadow] could not save logs: ${error.message}`);
    return false;
  }
}

module.exports = { maybeRunShadowMode };
