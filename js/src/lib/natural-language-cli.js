/**
 * Natural-language-mode CLI wiring for start-command (issue #284).
 *
 * Keeps the CLI entry point small: the natural-language decision (enabled
 * globally via START_NL_MODE / config file, or per call via --natural-language)
 * and its run live here so cli.js only delegates.
 *
 * In natural language mode the input is natural language, not a shell command:
 * the shell contract does not run and pattern recognition is disabled. The
 * mode is the single source of console rendering: it streams every session,
 * the summary block (verdict, calls, logs, logged targets, final authority)
 * and the final authority answer itself. The CLI therefore prints nothing —
 * it never re-prints what the mode already streamed — and only returns the
 * exit code. The timeline streams on stdout (so the streamed transcript is
 * the command's output); only failures that cannot be rendered on the
 * timeline are noted on stderr.
 */

const { loadNaturalLanguageConfig } = require('./natural-language-config');
const { runNaturalLanguageMode } = require('./natural-language-mode');

/**
 * Wire natural language mode into the CLI dispatch. The --natural-language
 * flag forces the mode on for one call; the global config is the primary
 * router.
 * @param {object} wrapperOptions - Parsed wrapper options (naturalLanguage flag)
 * @param {string} request - Raw task text (natural language)
 * @returns {{enabled: boolean, startMirror: Function, runAsExecution: Function, settle: Function}}
 */
function createNaturalLanguageRunner(wrapperOptions, request) {
  const config = loadNaturalLanguageConfig();
  const enabled = Boolean(wrapperOptions.naturalLanguage) || config.enabled;
  // The mode streams its session transcript to stdout: it is the command's
  // rendered output, so the CLI must not demote it to stderr. Only failures
  // that could not be rendered on the timeline (the [natural-language]
  // prefixed diagnostics) stay on stderr.
  const note = (message) => {
    if (message.startsWith('[natural-language]')) {
      console.error(message);
      return;
    }
    console.log(message);
  };
  let completion;
  let finish;
  return {
    enabled,
    /**
     * Mirror receipts alongside a --use-formal-ai run: that path bypasses the
     * shell itself, so logging can complete while the request runs. The mode
     * renders its own console output; nothing is reported here.
     */
    startMirror() {
      if (!enabled) {
        return;
      }
      const waitForCommand = new Promise((resolve) => {
        finish = resolve;
      });
      completion = (async () => {
        try {
          await runNaturalLanguageMode({
            request,
            config,
            waitForCommand,
            note,
          });
        } catch (error) {
          note(`[natural-language] could not save logs: ${error.message}`);
        }
      })();
    },
    /**
     * Run the mode as the command's execution (the shell contract does not
     * run). The mode streams every session, the summary block and the final
     * authority answer to the console itself, so nothing is re-printed here —
     * the CLI never re-prints what the mode already streamed. Returns the
     * exit code, or null when the mode is off or nested.
     * @param {boolean} nested - Whether this launch is nested
     * @returns {Promise<number|null>}
     */
    async runAsExecution(nested) {
      if (nested || !enabled) {
        return null;
      }
      try {
        const summary = await runNaturalLanguageMode({
          request,
          config,
          waitForCommand: Promise.resolve(),
          note,
        });
        // Corrector semantics: the last agent target that ran is the final
        // authority — it corrects or completes the work the earlier targets
        // attempted, so its verdict (now carried on the summary block's
        // authority line) decides the command's success. Earlier targets'
        // failures are logged receipts (the dataset backlog), not command
        // failures. With no agent authority the established contract holds:
        // only rejected targets or failed tool calls fail the command,
        // because that work was actually attempted.
        return summary.results.length > 0 && summary.succeeded ? 0 : 1;
      } catch (error) {
        note(`[natural-language] could not save logs: ${error.message}`);
        return 1;
      }
    },
    /**
     * Settle the mirror before the CLI returns its exit status.
     * @returns {Promise<void>}
     */
    async settle() {
      finish?.();
      await completion;
    },
  };
}

module.exports = { createNaturalLanguageRunner };
