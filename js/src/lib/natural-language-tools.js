// Agent tool implementations. Bound bytes at the I/O boundary before
// building receipts or allocating a replacement result.
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { defaultShellQuotingStyle } from './shell-utils.js';
import { runAgentProcess } from './natural-language-agent-commander.js';
import { parseToolCallArguments } from './natural-language-chat.js';

const DEFAULT_COMMAND_TIMEOUT_MS = 60000;
const MAX_TOOL_OUTPUT_BYTES = 256 * 1024;

// Tool set advertised to agent targets (names match Formal AI's table); every entry is the same OpenAI function-tool envelope.
const toolSpec = (name, description, properties, required) => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: { type: 'object', properties, required },
  },
});
const filePathProp = { type: 'string', description: 'File path.' };
const fileContentProp = { type: 'string', description: 'Full file content.' };
const AGENT_TOOLS = Object.freeze([
  toolSpec(
    'read_file',
    'Read a file from the working directory and return its content.',
    { path: filePathProp },
    ['path']
  ),
  toolSpec(
    'edit',
    'Replace the literal text old_string with new_string in one file: old_string must occur exactly once unless replace_all is true, and nothing else in the file changes.',
    {
      path: filePathProp,
      old_string: { type: 'string', description: 'Literal text to replace.' },
      new_string: { type: 'string', description: 'Literal replacement text.' },
      replace_all: {
        type: 'boolean',
        description:
          'Replace every occurrence instead of requiring exactly one match.',
      },
    },
    ['path', 'old_string', 'new_string']
  ),
  toolSpec(
    'write_file',
    'Write content to a file in the working directory, creating parent directories.',
    { path: filePathProp, content: fileContentProp },
    ['path', 'content']
  ),
  toolSpec(
    'run_shell_command',
    'Run a shell command in the working directory and return its stdout, stderr and exit code.',
    { command: { type: 'string', description: 'The shell command.' } },
    ['command']
  ),
]);

// Tool-name aliases so a renaming planner still lands on the right executor.
const aliasSet = (names) => new Set(names.split(' '));
const SHELL_TOOL_NAMES = aliasSet(
  'run_shell_command shell bash exec_command run_command run_terminal_command computer_use code_interpreter'
);
const READ_TOOL_NAMES = aliasSet(
  'read_file read view_file open_file openfile read_local_file file_read'
);
const WRITE_TOOL_NAMES = new Set(['write_file', 'write', 'create_file']);
const EDIT_TOOL_NAMES = aliasSet(
  'edit edit_file str_replace_editor str_replace apply_patch Edit patch replace'
);

// Clamp tool output to the log-friendly byte cap, marking the cut.
function clampToolOutput(text) {
  const buffer = Buffer.from(String(text ?? ''), 'utf8');
  if (buffer.length <= MAX_TOOL_OUTPUT_BYTES) {
    return buffer.toString('utf8');
  }
  const head = buffer.subarray(0, MAX_TOOL_OUTPUT_BYTES).toString('utf8');
  return `${head}\n[truncated at ${MAX_TOOL_OUTPUT_BYTES} bytes]`;
}

// First non-blank path argument across the planner's naming variants.
function pathArgOf(args) {
  const keys = ['path', 'filePath', 'file_path'].filter(
    (key) => typeof args[key] === 'string' && args[key].trim()
  );
  return keys.length ? args[keys[0]].trim() : '';
}

const MAX_EDIT_BYTES = 16 * 1024 * 1024;
function readBoundedFile(file, limit) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error('Expected a regular file');
    }
    const buffer = Buffer.alloc(Math.min(stat.size + 1, limit + 1));
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(
        fd,
        buffer,
        length,
        buffer.length - length,
        null
      );
      if (count === 0) {
        break;
      }
      length += count;
    }
    return {
      text: buffer.toString('utf8', 0, length),
      complete:
        length <= limit &&
        length === stat.size &&
        isUtf8(buffer.subarray(0, length)),
    };
  } finally {
    fs.closeSync(fd);
  }
}

// Execute one planned tool call locally; the result text is fed back as the
// tool message (shell: a JSON receipt Formal AI's planner parses; file: the
// content or a JSON error receipt). Bounded by commandTimeoutMs.
async function executeToolCall(
  call,
  cwd,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  { agentCleanup, signal } = {}
) {
  if (signal?.aborted) {
    return { ok: false, output: JSON.stringify({ error: 'agent aborted' }) };
  }
  const name = String(call?.function?.name ?? '');
  const args = parseToolCallArguments(call);
  if (SHELL_TOOL_NAMES.has(name.toLowerCase())) {
    const command = typeof args.command === 'string' ? args.command : '';
    if (!command.trim()) {
      return {
        ok: false,
        output: JSON.stringify({
          exit_code: null,
          stdout: '',
          stderr: 'empty command',
          error: 'empty command',
        }),
      };
    }
    // Shell resolved per platform; the command is the whole argv, bounded.
    const isPowerShell = defaultShellQuotingStyle() === 'powershell';
    const result = await runAgentProcess(
      isPowerShell ? 'powershell' : '/bin/sh',
      isPowerShell
        ? ['-NoProfile', '-NonInteractive', '-Command', command]
        : ['-c', command],
      {
        cwd,
        timeoutMs: commandTimeoutMs,
        agentCleanup,
        signal,
        agentMaxOutputBytes: MAX_TOOL_OUTPUT_BYTES * 2,
      }
    );
    const { status: exitCode, timedOut } = result;
    const receipt = {
      exit_code: exitCode,
      stdout: clampToolOutput(result.stdout ?? ''),
    };
    // stderr only on failure: Formal AI treats non-empty stderr as an error.
    if (exitCode !== 0 || timedOut) {
      receipt.stderr = clampToolOutput(result.error || result.stderr || '');
    }
    if (timedOut) {
      receipt.timed_out = true;
      receipt.error = `command timed out after ${commandTimeoutMs}ms`;
    }
    return { ok: !timedOut && exitCode === 0, output: JSON.stringify(receipt) };
  }
  if (READ_TOOL_NAMES.has(name.toLowerCase())) {
    const rawPath = pathArgOf(args);
    const target = rawPath ? path.resolve(cwd, rawPath) : '';
    // One source_read shape shared by every outcome; spreads keep key order.
    const sourceRead = {
      path: rawPath,
      success: false,
      complete: false,
      format: 'raw',
    };
    if (!target) {
      return {
        ok: false,
        output: JSON.stringify({ error: 'missing path' }),
        sourceRead: { ...sourceRead, error: 'missing path' },
      };
    }
    try {
      // Structured success receipt plus source_read metadata.
      const { text, complete } = readBoundedFile(target, MAX_TOOL_OUTPUT_BYTES);
      const content = clampToolOutput(text);
      return {
        ok: true,
        output: JSON.stringify({
          path: rawPath,
          success: true,
          complete,
          format: 'raw',
          exit_code: 0,
          content,
        }),
        sourceRead: { ...sourceRead, success: true, complete },
      };
    } catch (error) {
      return {
        ok: false,
        output: JSON.stringify({ error: error.message, path: rawPath }),
        sourceRead: {
          ...sourceRead,
          error_code: error.code === 'ENOENT' ? 'ENOENT' : null,
          error: error.message,
        },
      };
    }
  }
  if (EDIT_TOOL_NAMES.has(name.toLowerCase())) {
    const rawPath = pathArgOf(args);
    const target = rawPath ? path.resolve(cwd, rawPath) : '';
    if (!target) {
      return { ok: false, output: JSON.stringify({ error: 'missing path' }) };
    }
    if (
      typeof args.old_string !== 'string' ||
      !args.old_string ||
      typeof args.new_string !== 'string'
    ) {
      return {
        ok: false,
        output: JSON.stringify({
          error: 'old_string and new_string must be strings',
          path: rawPath,
        }),
      };
    }
    const replaceAll = args.replace_all === true;
    try {
      // Literal replacement: replace_all swaps every occurrence; otherwise
      // exactly one match is required and zero or several matches are errors.
      const { text: content, complete } = readBoundedFile(
        target,
        MAX_EDIT_BYTES
      );
      if (!complete) {
        throw new Error('Incomplete, oversized or non-UTF-8 edit input');
      }
      if (replaceAll) {
        let replacements = 0;
        let offset = 0;
        while ((offset = content.indexOf(args.old_string, offset)) !== -1) {
          replacements += 1;
          offset += args.old_string.length;
        }
        if (replacements === 0) {
          return {
            ok: false,
            output: JSON.stringify({
              error: 'no occurrence of old_string',
              path: rawPath,
            }),
          };
        }
        const delta =
          Buffer.byteLength(args.new_string) -
          Buffer.byteLength(args.old_string);
        if (
          Buffer.byteLength(content) + replacements * delta >
          MAX_EDIT_BYTES
        ) {
          throw new Error('Edit result too large');
        }
        const updated = content.replaceAll(
          args.old_string,
          () => args.new_string
        );
        fs.writeFileSync(target, updated, 'utf8');
        return {
          ok: true,
          output: JSON.stringify({ ok: true, path: rawPath, replacements }),
        };
      }
      const index = content.indexOf(args.old_string);
      if (index === -1) {
        return {
          ok: false,
          output: JSON.stringify({
            error: 'no occurrence of old_string',
            path: rawPath,
          }),
        };
      }
      if (content.indexOf(args.old_string, index + 1) !== -1) {
        return {
          ok: false,
          output: JSON.stringify({
            error: 'multiple occurrences of old_string',
            path: rawPath,
          }),
        };
      }
      const updated =
        content.slice(0, index) +
        args.new_string +
        content.slice(index + args.old_string.length);
      if (Buffer.byteLength(updated) > MAX_EDIT_BYTES) {
        throw new Error('Edit result too large');
      }
      fs.writeFileSync(target, updated, 'utf8');
      return {
        ok: true,
        output: JSON.stringify({ ok: true, path: rawPath, replacements: 1 }),
      };
    } catch (error) {
      return {
        ok: false,
        output: JSON.stringify({ error: error.message, path: rawPath }),
      };
    }
  }
  if (WRITE_TOOL_NAMES.has(name.toLowerCase())) {
    const target =
      typeof args.path === 'string' && args.path.trim()
        ? path.resolve(cwd, args.path.trim())
        : '';
    if (!target) {
      return { ok: false, output: JSON.stringify({ error: 'missing path' }) };
    }
    const { content } = args;
    if (typeof content !== 'string') {
      return {
        ok: false,
        output: JSON.stringify({ error: 'content must be a string' }),
      };
    }
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
      return {
        ok: true,
        output: JSON.stringify({
          ok: true,
          path: args.path,
          bytes: Buffer.byteLength(content, 'utf8'),
          exit_code: 0,
        }),
      };
    } catch (error) {
      return {
        ok: false,
        output: JSON.stringify({ error: error.message, path: args.path }),
      };
    }
  }
  return {
    ok: false,
    output: JSON.stringify({ error: `unsupported tool: ${name}` }),
  };
}

export { AGENT_TOOLS, DEFAULT_COMMAND_TIMEOUT_MS, executeToolCall };
