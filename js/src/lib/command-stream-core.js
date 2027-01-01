// Cached command-stream module
let commandStream = null;

/**
 * Get the command-stream module (lazy-loaded)
 * @returns {Promise<object>} The command-stream module
 */
export async function getCommandStream() {
  if (!commandStream) {
    // Execution needs no compatibility layers, terminal renderers or REPL.
    commandStream = await import('command-stream/core');
  }
  return commandStream;
}

export function canUseCommandStream(useCommandStream) {
  const trace = process.env.COMMAND_STREAM_TRACE;
  // The library traces constructor options before applying trace: false.
  // Isolation arguments and environment can contain private values.
  return (
    useCommandStream &&
    (trace === 'false' ||
      (trace !== 'true' && process.env.COMMAND_STREAM_VERBOSE !== 'true'))
  );
}
