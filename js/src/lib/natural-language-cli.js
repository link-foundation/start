/**
 * Natural-language-mode CLI wiring for start-command (issue #284).
 *
 * Keeps the CLI entry point small: the natural-language decision (enabled
 * globally via START_NL_MODE / config file, or per call via --natural-language)
 * and its run live here so cli.js only delegates.
 *
 * In natural language mode the input is natural language, not a shell command:
 * the shell contract does not run and pattern recognition is disabled. The
 * configured agents answer the task (Formal AI first, then Qwen by default),
 * each response is printed, and a receipt per target is logged.
 */

const { loadNaturalLanguageConfig } = require('./natural-language-config');
const { runNaturalLanguageMode } = require('./natural-language-mode');
const { sessionNoteLine } = require('./natural-language-console');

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
  const note = (message) => console.error(message);
  const report = (message) => console.log(message);
  let completion;
  let finish;
  return {
    enabled,
    /**
     * Mirror receipts alongside a --use-formal-ai run: that path bypasses the
     * shell itself, so logging can complete while the request runs.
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
          const summary = await runNaturalLanguageMode({
            request,
            config,
            waitForCommand,
            note,
          });
          report(
            `[natural-language] logged ${summary.results.length} target(s) into ${summary.taskDir}`
          );
        } catch (error) {
          note(`[natural-language] could not save logs: ${error.message}`);
        }
      })();
    },
    /**
     * Run the mode as the command's execution (the shell contract does not
     * run): prints each target's response and logs a receipt per target.
     * Returns the exit code, or null when the mode is off or nested.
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
        for (const result of summary.results) {
          const executed = result.executed ?? [];
          if (executed.length > 0) {
            // The client-side execution record is the truth about what ran,
            // independent of the target's final narrative. Drawn on the
            // timeline; the agent name is carried by the session header.
            const okCount = executed.filter((entry) => entry.ok).length;
            const calls = executed
              .map((entry) => `${entry.name}${entry.ok ? '' : ' (failed)'}`)
              .join(', ');
            report(
              sessionNoteLine(
                'calls',
                `${executed.length} (${okCount} ok): ${calls}`
              )
            );
          }
          if (result.text) {
            // What the agent said, as plain un-prefixed lines.
            for (const line of String(result.text).split('\n')) {
              report(line);
            }
          }
          if (!result.ok) {
            report(
              sessionNoteLine('error', result.error || 'no answer received')
            );
          }
        }
        report(
          `[natural-language] logged ${summary.results.length} target(s) into ${summary.taskDir}`
        );
        // Corrector semantics: the last agent target that ran is the final
        // authority — it corrects or completes the work the earlier targets
        // attempted, so its verdict decides the command's success. Earlier
        // targets' failures are logged receipts (the dataset backlog), not
        // command failures. With no agent authority the established contract
        // holds: target-level errors (including an unconfigured endpoint) are
        // logged receipts, and only rejected targets or failed tool calls fail
        // the command, because that work was actually attempted.
        if (summary.authority) {
          report(
            `[natural-language] final authority: ${summary.authority} ` +
              `(${summary.succeeded ? 'succeeded' : 'failed'})`
          );
        }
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
