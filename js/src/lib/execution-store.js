/**
 * Execution Store - Dual storage for command execution records
 *
 * Stores command execution data in:
 * 1. Text format (.lino files) using lino-objects-codec
 * 2. Binary format (.links database) using clink if available
 *
 * Each execution record contains:
 * - uuid: Unique identifier for the command call
 * - pid: Process ID
 * - status: 'executing' or 'executed'
 * - exitCode: Return status code (null while executing)
 * - command: The command string that was executed
 * - logPath: Path to the log file
 * - startTime: Timestamp when execution started
 * - endTime: Timestamp when execution completed (null while executing)
 * - oomKilled: Docker resource-exhaustion signal when available
 * - memoryExhausted: memory-exhaustion observation derived from the log tail
 * - options: Execution options (isolation mode, etc.)
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');
const crypto = require('crypto');
const { atomicWrite } = require('./atomic-write');
const { decodeStoreContent } = require('./store-decode-cache');

// Synchronous wrapper using Bun's native ESM support
// This works because Bun handles ESM/CJS interop
function encodeSync(data) {
  // Use synchronous require with Bun's ESM support
  try {
    const codec = require('lino-objects-codec');
    return codec.encode({ obj: data });
  } catch {
    return JSON.stringify(data);
  }
}

const DECODE_LOG = {
  memory: () => 'Reused the decoded store: the file is unchanged',
  copy: () => 'Read the decoded copy of the store: the file is unchanged',
  decode: (content) => `Decoded the store (${content.length} characters)`,
};

function decodeSync(notation) {
  try {
    const codec = require('lino-objects-codec');
    return codec.decode({ notation });
  } catch {
    return JSON.parse(notation);
  }
}

// Configuration
const DEFAULT_APP_FOLDER = path.join(os.homedir(), '.start-command');

function recordedOptions(options = {}) {
  if (!Array.isArray(options?.env)) {
    return options || {};
  }
  const { envNames } = require('./docker-runtime-args');
  return {
    ...options,
    env: envNames(options.env.filter((entry) => typeof entry === 'string')),
  };
}
const LINO_DB_FILE = 'executions.lino';
const LINKS_DB_FILE = 'executions.links';
const LOCK_FILE = 'executions.lock';
// Decoded records as JSON, for the next process (issue #243)
const DECODED_COPY_FILE = 'executions.decoded.js.json';
const { LockManager } = require('./store-lock');

/**
 * Execution status enumeration
 */
const ExecutionStatus = {
  EXECUTING: 'executing',
  EXECUTED: 'executed',
  TIMED_OUT: 'timed_out',
};

/**
 * Command Execution Record
 */
class ExecutionRecord {
  constructor(options = {}) {
    this.uuid = options.uuid || crypto.randomUUID();
    this.pid = options.pid || null;
    this.status = options.status || ExecutionStatus.EXECUTING;
    this.exitCode = options.exitCode !== undefined ? options.exitCode : null;
    this.command = options.command || '';
    this.logPath = options.logPath || '';
    this.startTime = options.startTime || new Date().toISOString();
    this.endTime = options.endTime || null;
    this.attempt = options.attempt;
    this.attemptHistory = options.attemptHistory;
    // UUID of the execution this one continues (`--continues`, issue #231).
    this.continues = options.continues || undefined;
    // Provenance of `endTime` (issue #170.2). `--status` used to fabricate a
    // finish time with `new Date()` whenever the record had none, which made an
    // observation indistinguishable from a real finish time. One of
    // 'docker-finished-at' | 'log-footer' | 'observed-at'.
    this.endTimeSource =
      options.endTimeSource !== undefined ? options.endTimeSource : undefined;
    // When the end of the execution was *noticed*, for the cases where no real
    // finish time exists. Always accompanies endTimeSource === 'observed-at'.
    this.observedAt =
      options.observedAt !== undefined ? options.observedAt : undefined;
    // When `cleanupStale()` gave up on a record whose process is gone. This is
    // a detection time, not a finish time, so it is never written to `endTime`
    // (issue #170.3).
    this.staleDetectedAt =
      options.staleDetectedAt !== undefined
        ? options.staleDetectedAt
        : undefined;
    // `docker inspect .State.StartedAt` of the isolation container, kept next
    // to `endTime` so the container's lifetime stays reconstructible after the
    // container itself is gone (issue #171).
    this.containerStartedAt =
      options.containerStartedAt !== undefined
        ? options.containerStartedAt
        : undefined;
    // `removed` once the container is known to be gone (issue #225), with
    // when that was observed; `options.containerId` is kept as history.
    this.containerState =
      options.containerState !== undefined ? options.containerState : undefined;
    this.containerRemovedObservedAt =
      options.containerRemovedObservedAt !== undefined
        ? options.containerRemovedObservedAt
        : undefined;
    this.oomKilled =
      options.oomKilled !== undefined ? options.oomKilled : undefined;
    // Query-time hint explaining an opaque exit code (issue #162). Derived from
    // the log tail by the status formatter; never persisted as a verdict.
    this.exitReason =
      options.exitReason !== undefined ? options.exitReason : undefined;
    // Query-time memory-exhaustion observation (issue #165). A runtime that
    // aborts on its own heap limit is invisible to `oomKilled`, so the evidence
    // the runtime printed into the log is surfaced separately.
    this.memoryExhausted =
      options.memoryExhausted !== undefined
        ? options.memoryExhausted
        : undefined;
    this.memoryExhaustedReason =
      options.memoryExhaustedReason !== undefined
        ? options.memoryExhaustedReason
        : undefined;
    // cgroup v2 memory counters the detached watcher sampled for the last run
    // ({limitBytes, peakBytes, oomEvents, oomKills}, issue #182). Unlike the
    // sticky `oomKilled`, they say how many processes the OOM killer took and
    // whether the container hit its own limit.
    this.cgroupMemory =
      options.cgroupMemory !== undefined ? options.cgroupMemory : undefined;
    this.workingDirectory = options.workingDirectory || process.cwd();
    this.shell = options.shell || process.env.SHELL || '/bin/sh';
    this.platform = options.platform || process.platform;
    this.options = recordedOptions(options.options);
    this.cpuPenalty = options.cpuPenalty;
  }

  /**
   * Mark execution as completed
   * @param {number} exitCode - Exit code from the process
   */
  complete(exitCode, timedOut = false) {
    this.status = timedOut
      ? ExecutionStatus.TIMED_OUT
      : ExecutionStatus.EXECUTED;
    this.exitCode = exitCode;
    this.endTime = new Date().toISOString();
  }

  /**
   * Convert to plain object for serialization
   */
  toObject() {
    const obj = {
      uuid: this.uuid,
      pid: this.pid,
      status: this.status,
      exitCode: this.exitCode,
      command: this.command,
      logPath: this.logPath,
      startTime: this.startTime,
      endTime: this.endTime,
    };
    if (this.cpuPenalty) {
      obj.cpuPenalty = this.cpuPenalty;
    }
    if (this.attempt) {
      obj.attempt = this.attempt;
    }
    if (this.attemptHistory) {
      obj.attemptHistory = this.attemptHistory;
    }
    if (this.continues) {
      obj.continues = this.continues;
    }
    if (this.endTimeSource !== undefined && this.endTimeSource !== null) {
      obj.endTimeSource = this.endTimeSource;
    }
    if (this.observedAt !== undefined && this.observedAt !== null) {
      obj.observedAt = this.observedAt;
    }
    if (this.staleDetectedAt !== undefined && this.staleDetectedAt !== null) {
      obj.staleDetectedAt = this.staleDetectedAt;
    }
    if (
      this.containerStartedAt !== undefined &&
      this.containerStartedAt !== null
    ) {
      obj.containerStartedAt = this.containerStartedAt;
    }
    if (this.containerState !== undefined && this.containerState !== null) {
      obj.containerState = this.containerState;
    }
    if (
      this.containerRemovedObservedAt !== undefined &&
      this.containerRemovedObservedAt !== null
    ) {
      obj.containerRemovedObservedAt = this.containerRemovedObservedAt;
    }
    if (this.oomKilled !== undefined && this.oomKilled !== null) {
      obj.oomKilled = this.oomKilled;
    }
    if (this.exitReason !== undefined && this.exitReason !== null) {
      obj.exitReason = this.exitReason;
    }
    if (this.memoryExhausted !== undefined && this.memoryExhausted !== null) {
      obj.memoryExhausted = this.memoryExhausted;
    }
    if (
      this.memoryExhaustedReason !== undefined &&
      this.memoryExhaustedReason !== null
    ) {
      obj.memoryExhaustedReason = this.memoryExhaustedReason;
    }
    if (this.cgroupMemory !== undefined && this.cgroupMemory !== null) {
      obj.cgroupMemory = this.cgroupMemory;
    }
    Object.assign(obj, {
      workingDirectory: this.workingDirectory,
      shell: this.shell,
      platform: this.platform,
      options: recordedOptions(this.options),
    });
    return obj;
  }

  /**
   * Create from plain object
   */
  static fromObject(obj) {
    return new ExecutionRecord(obj);
  }
}

/**
 * Quote text as a clink reference: `"..."` with inner quotes doubled.
 * clink 4.x rejects backslash escapes inside references.
 * @param {string} text
 * @returns {string}
 */
function clinkReference(text) {
  return `"${text.replaceAll('"', '""')}"`;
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

/**
 * ExecutionStore - Main store class for managing execution records
 */
class ExecutionStore {
  constructor(options = {}) {
    this.appFolder = options.appFolder || DEFAULT_APP_FOLDER;
    this.linoDbPath = path.join(this.appFolder, LINO_DB_FILE);
    this.linksDbPath = path.join(this.appFolder, LINKS_DB_FILE);
    this.lockFilePath = path.join(this.appFolder, LOCK_FILE);
    this.decodedCopyPath = path.join(this.appFolder, DECODED_COPY_FILE);
    this.useLinks = options.useLinks !== false && isClinkInstalled();
    this.verbose = options.verbose || false;

    // Ensure app folder exists
    this.ensureAppFolder();
  }

  /**
   * Ensure the application folder exists
   */
  ensureAppFolder() {
    if (!fs.existsSync(this.appFolder)) {
      fs.mkdirSync(this.appFolder, { recursive: true });
    }
  }

  /**
   * Log verbose message
   */
  log(message) {
    if (this.verbose) {
      console.log(`[ExecutionStore] ${message}`);
    }
  }

  /**
   * Read all execution records from lino file
   * @returns {ExecutionRecord[]}
   */
  readLinoRecords() {
    if (!fs.existsSync(this.linoDbPath)) {
      return [];
    }

    try {
      const content = fs.readFileSync(this.linoDbPath, 'utf8');
      if (!content.trim()) {
        return [];
      }

      // Decoded once per content, not once per call (issue #243).
      const { data, source } = decodeStoreContent(
        this.linoDbPath,
        content,
        decodeSync,
        { copyPath: this.decodedCopyPath }
      );
      this.log(DECODE_LOG[source](content));
      if (!Array.isArray(data)) {
        return [];
      }

      return data.map((obj) => ExecutionRecord.fromObject(obj));
    } catch (err) {
      this.log(`Error reading lino records: ${err.message}`);
      return [];
    }
  }

  /**
   * Write execution records to lino file
   * @param {ExecutionRecord[]} records
   */
  writeLinoRecords(records) {
    const data = records.map((r) => r.toObject());
    const content = encodeSync(data);
    atomicWrite(this.linoDbPath, content);
    this.log(`Wrote ${records.length} records to lino file`);
  }

  /**
   * Convert a record's properties to clink links notation.
   *
   * The record is one link `(uuid: ExecutionRecord uuid)` plus one link per
   * property, `(uuid.key: uuid "key=value")`. Property links have the record
   * as their source, so two records that share a value (both `executing`) are
   * still distinct links: doublets are deduplicated by (source, target), and a
   * shared `(status executing)` link would carry only one record's name. The
   * `key=` prefix keeps the target from being a bare number, which clink 4.x
   * reads as a link address even when quoted (issue #253).
   * @param {ExecutionRecord} record
   * @returns {string}
   */
  recordToLinksNotation(record) {
    const obj = record.toObject();
    const links = [];

    for (const [key, value] of Object.entries(obj)) {
      if (value !== null && value !== undefined) {
        const text =
          typeof value === 'object' ? JSON.stringify(value) : String(value);
        links.push(
          `(${record.uuid}.${key}: ${record.uuid} ${clinkReference(`${key}=${text}`)})`
        );
      }
    }

    return links.join(' ');
  }

  /** Build the create query using the same property notation as the public helper. */
  buildClinkCreateQuery(record) {
    return `() ((${record.uuid}: ExecutionRecord ${record.uuid}) ${this.recordToLinksNotation(record)})`;
  }

  /**
   * Build clink query deleting every property link of a record
   * @param {string} uuid
   * @returns {string}
   */
  buildClinkDeletePropertiesQuery(uuid) {
    return `(($id: ${uuid} $value)) ()`;
  }

  /**
   * Execute clink command
   * @param {string} query
   * @param {string[]} [extraArgs] - flags appended after `--db <path>`
   * @returns {{success: boolean, output: string}}
   */
  execClink(query, extraArgs = []) {
    try {
      // The query embeds record values verbatim; a shell string would let a
      // single quote in any of them break out of the argument
      // (CodeQL js/shell-command-constructed-from-input, issue #168).
      const result = execFileSync(
        'clink',
        [query, '--db', this.linksDbPath, ...extraArgs],
        {
          encoding: 'utf8',
          timeout: 10000,
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );
      return { success: true, output: result };
    } catch (err) {
      this.log(`Clink error: ${err.message}`);
      return { success: false, output: err.message };
    }
  }

  /**
   * Write a record to the links database using clink
   * @param {ExecutionRecord} record
   * @param {{isNew?: boolean}} [options] - isNew skips dropping old links
   * @returns {boolean}
   */
  writeLinksRecord(record, { isNew = false } = {}) {
    if (!this.useLinks) {
      return false;
    }

    // Replace, not merge: drop the previous property links first. clink
    // reports an error when the record has no links yet, which is harmless.
    if (!isNew) {
      this.execClink(this.buildClinkDeletePropertiesQuery(record.uuid));
    }
    const result = this.execClink(this.buildClinkCreateQuery(record), [
      '--auto-create-missing-references',
    ]);

    if (result.success) {
      this.log(`Wrote record ${record.uuid} to links database`);
    }

    return result.success;
  }

  /**
   * Delete a record from links database
   * @param {string} uuid
   * @returns {boolean}
   */
  deleteLinksRecord(uuid) {
    if (!this.useLinks) {
      return false;
    }

    this.execClink(this.buildClinkDeletePropertiesQuery(uuid));
    const result = this.execClink(`((${uuid}: ExecutionRecord ${uuid})) ()`);
    return result.success;
  }

  /**
   * Save an execution record (creates or updates)
   * @param {ExecutionRecord} record
   * @returns {boolean}
   */
  save(record, previous = null) {
    const lock = new LockManager(this.lockFilePath);

    if (!lock.acquire()) {
      throw new Error('Failed to acquire lock for database write');
    }

    try {
      // Read existing records
      const records = this.readLinoRecords();

      // Find existing record index
      const existingIndex = records.findIndex((r) => r.uuid === record.uuid);
      if (previous) {
        const current = records[existingIndex];
        if (
          !current ||
          require('./launch-owner').hasActiveLaunch(current) ||
          (current.attempt?.number || 0) !== (previous.attempt?.number || 0)
        ) {
          throw new Error('A different resume already reserved this execution');
        }
      }

      if (existingIndex >= 0) {
        // Update existing record
        records[existingIndex] = record;
      } else {
        // Add new record
        records.push(record);
      }

      // Write to lino file
      this.writeLinoRecords(records);

      // Also write to links database if available
      if (this.useLinks) {
        this.writeLinksRecord(record, { isNew: existingIndex < 0 });
      }

      return true;
    } finally {
      lock.release();
    }
  }

  reserveLaunch(record, previous) {
    return this.save(record, previous);
  }

  // Merge watcher metadata under the database lock without replacing terminal state.
  patchAttempt(uuid, number, fields) {
    const lock = new LockManager(this.lockFilePath);
    if (!lock.acquire()) {
      throw new Error('Failed to acquire lock for attempt metadata');
    }
    try {
      const records = this.readLinoRecords();
      const current = records.find((record) => record.uuid === uuid);
      if (current?.attempt?.number !== number) {
        return null;
      }
      current.attempt = { ...current.attempt, ...fields };
      this.writeLinoRecords(records);
      if (this.useLinks) {
        this.writeLinksRecord(current);
      }
      return current;
    } finally {
      lock.release();
    }
  }

  /**
   * Record that a finished execution's container no longer exists
   * (issue #225). Applied under the database lock to the stored record, and
   * only while it is still finished, so a concurrent resume is never undone.
   * @param {string} uuid - Execution UUID
   * @param {string} observedAt - When the removal was observed
   * @returns {ExecutionRecord|null} The updated record, or null
   */
  markContainerRemoved(uuid, observedAt) {
    const lock = new LockManager(this.lockFilePath);
    if (!lock.acquire()) {
      throw new Error('Failed to acquire lock for container state');
    }
    try {
      const records = this.readLinoRecords();
      const current = records.find((record) => record.uuid === uuid);
      if (
        !current ||
        ![ExecutionStatus.EXECUTED, ExecutionStatus.TIMED_OUT].includes(
          current.status
        ) ||
        current.containerState === 'removed'
      ) {
        return null;
      }
      current.containerState = 'removed';
      current.containerRemovedObservedAt = observedAt;
      this.writeLinoRecords(records);
      if (this.useLinks) {
        this.writeLinksRecord(current);
      }
      return current;
    } finally {
      lock.release();
    }
  }

  /**
   * Get an execution record by UUID or session name
   * First tries exact UUID match, then the current session name, then any
   * session name the execution used before it was resumed, then the display
   * name and aliases
   * @param {string} identifier - UUID or session name
   * @returns {ExecutionRecord|null}
   */
  get(identifier) {
    // Names, display names and aliases resolve too (issues #162, #231).
    return require('./execution-identity').findRecord(
      this.readLinoRecords(),
      identifier
    );
  }

  /**
   * Get all execution records
   * @returns {ExecutionRecord[]}
   */
  getAll() {
    return this.readLinoRecords();
  }

  /**
   * Get records filtered by status
   * @param {string} status
   * @returns {ExecutionRecord[]}
   */
  getByStatus(status) {
    return this.readLinoRecords().filter((r) => r.status === status);
  }

  /**
   * Get currently executing commands
   * @returns {ExecutionRecord[]}
   */
  getExecuting() {
    return this.getByStatus(ExecutionStatus.EXECUTING);
  }

  /**
   * Get recently executed commands
   * @param {number} limit
   * @returns {ExecutionRecord[]}
   */
  getRecent(limit = 10) {
    const records = this.readLinoRecords();
    // Sort by startTime descending
    records.sort((a, b) => new Date(b.startTime) - new Date(a.startTime));
    return records.slice(0, limit);
  }

  /**
   * Clean up stale "executing" records
   *
   * Stale records are those that:
   * 1. Have status "executing"
   * 2. Either:
   *    - Their process (by PID) is no longer running (on same hostname)
   *    - They have been "executing" for longer than maxAgeMs (default: 24 hours)
   *
   * @param {object} options - Cleanup options
   * @param {number} options.maxAgeMs - Max age for executing records (default: 24 hours)
   * @param {boolean} options.dryRun - If true, just report what would be cleaned (default: false)
   * @returns {{cleaned: number, records: ExecutionRecord[], errors: string[]}}
   */
  cleanupStale(options = {}) {
    const maxAgeMs = options.maxAgeMs || 24 * 60 * 60 * 1000; // 24 hours
    const dryRun = options.dryRun || false;

    const result = {
      cleaned: 0,
      records: [],
      errors: [],
    };

    const records = this.readLinoRecords();
    const executingRecords = records.filter(
      (r) => r.status === ExecutionStatus.EXECUTING
    );

    const staleRecords = [];

    for (const record of executingRecords) {
      if (
        require('./launch-owner').hasActiveLaunch(record) ||
        require('./execution-pause').isConfirmedPaused(record)
      ) {
        // A paused container is alive, just frozen (issue #263).
        continue;
      }
      let isStale = false;
      let reason = '';

      // Check if the process is still running (only if on same platform)
      if (record.pid && record.platform === process.platform) {
        try {
          // Signal 0 just checks if process exists
          process.kill(record.pid, 0);
          // Process exists, check age
        } catch {
          // Process doesn't exist - record is stale
          isStale = true;
          reason = `process ${record.pid} no longer running`;
        }
      }

      // Check age if not already determined to be stale
      if (!isStale) {
        const startTime = new Date(record.startTime).getTime();
        const age = Date.now() - startTime;
        if (age > maxAgeMs) {
          isStale = true;
          reason = `running for ${Math.round(age / 1000 / 60)} minutes (max: ${Math.round(maxAgeMs / 1000 / 60)} minutes)`;
        }
      }

      if (isStale) {
        this.log(`Stale record found: ${record.uuid} (${reason})`);
        staleRecords.push(record);
      }
    }

    result.records = staleRecords;

    if (!dryRun && staleRecords.length > 0) {
      const lock = new LockManager(this.lockFilePath);

      if (!lock.acquire()) {
        result.errors.push('Failed to acquire lock for cleanup');
        return result;
      }

      try {
        // Re-read records to ensure consistency
        const currentRecords = this.readLinoRecords();

        // Update stale records to "executed" status with exit code -1 (abnormal termination)
        for (const staleRecord of staleRecords) {
          const index = currentRecords.findIndex(
            (r) => r.uuid === staleRecord.uuid
          );
          if (index >= 0) {
            // Mark as executed with exit code -1 to indicate abnormal
            // termination. The real finish time is unknowable here — the
            // process vanished without writing one — so the record keeps
            // `endTime: null` and states *when the loss was detected* instead
            // of passing cleanup time off as a finish time (issue #170.3).
            currentRecords[index].status = ExecutionStatus.EXECUTED;
            currentRecords[index].exitCode = -1;
            currentRecords[index].endTime = null;
            currentRecords[index].staleDetectedAt = new Date().toISOString();
            result.cleaned++;
          }
        }

        this.writeLinoRecords(currentRecords);
        this.log(`Cleaned up ${result.cleaned} stale records`);
      } catch (err) {
        result.errors.push(`Cleanup error: ${err.message}`);
      } finally {
        lock.release();
      }
    } else if (dryRun) {
      result.cleaned = staleRecords.length;
    }

    return result;
  }

  /**
   * Delete an execution record
   * @param {string} uuid
   * @returns {boolean}
   */
  delete(uuid) {
    const lock = new LockManager(this.lockFilePath);

    if (!lock.acquire()) {
      throw new Error('Failed to acquire lock for database write');
    }

    try {
      const records = this.readLinoRecords();
      const filteredRecords = records.filter((r) => r.uuid !== uuid);

      if (filteredRecords.length === records.length) {
        return false; // Record not found
      }

      this.writeLinoRecords(filteredRecords);

      // Also delete from links database
      if (this.useLinks) {
        this.deleteLinksRecord(uuid);
      }

      return true;
    } finally {
      lock.release();
    }
  }

  /**
   * Delete all records
   */
  clear() {
    const lock = new LockManager(this.lockFilePath);

    if (!lock.acquire()) {
      throw new Error('Failed to acquire lock for database write');
    }

    try {
      this.writeLinoRecords([]);

      // Clear links database by removing the file
      if (this.useLinks && fs.existsSync(this.linksDbPath)) {
        fs.unlinkSync(this.linksDbPath);
      }
    } finally {
      lock.release();
    }
  }

  /**
   * Verify that both databases have consistent data
   * @returns {{consistent: boolean, linoCount: number, linksCount: number, errors: string[]}}
   */
  verifyConsistency() {
    const result = {
      consistent: true,
      linoCount: 0,
      linksCount: 0,
      errors: [],
    };

    // Read lino records
    const linoRecords = this.readLinoRecords();
    result.linoCount = linoRecords.length;

    if (!this.useLinks) {
      // If clink is not available, just report lino count
      result.linksCount = 0;
      result.errors.push('clink not installed - links database not available');
      return result;
    }

    // Query links database for all ExecutionRecord links
    try {
      // Without --changes clink prints nothing for a read-only match
      const queryResult = this.execClink(
        `((($id: ExecutionRecord $uuid)) (($id: ExecutionRecord $uuid)))`,
        ['--changes']
      );

      if (queryResult.success) {
        // Count unique UUIDs in the links output
        const output = queryResult.output || '';
        const uuidMatches = output.match(/ExecutionRecord\s+([a-f0-9-]{36})/gi);
        const uniqueUuids = new Set(
          (uuidMatches || []).map((m) =>
            m.replace(/ExecutionRecord\s+/i, '').toLowerCase()
          )
        );
        result.linksCount = uniqueUuids.size;

        // Check if counts match
        if (result.linoCount !== result.linksCount) {
          result.consistent = false;
          result.errors.push(
            `Record count mismatch: lino=${result.linoCount}, links=${result.linksCount}`
          );
        }

        // Verify each lino record exists in links
        for (const record of linoRecords) {
          if (!uniqueUuids.has(record.uuid.toLowerCase())) {
            result.consistent = false;
            result.errors.push(
              `Record ${record.uuid} missing from links database`
            );
          }
        }
      } else {
        result.errors.push(
          `Failed to query links database: ${queryResult.output}`
        );
        result.consistent = false;
      }
    } catch (err) {
      result.errors.push(`Links verification error: ${err.message}`);
      result.consistent = false;
    }

    return result;
  }

  /**
   * Sync lino records to links database (repair operation)
   * @returns {{synced: number, errors: string[]}}
   */
  syncToLinks() {
    if (!this.useLinks) {
      return { synced: 0, errors: ['clink not installed'] };
    }

    const lock = new LockManager(this.lockFilePath);
    if (!lock.acquire()) {
      throw new Error('Failed to acquire lock for sync operation');
    }

    try {
      const records = this.readLinoRecords();
      let synced = 0;
      const errors = [];

      for (const record of records) {
        if (this.writeLinksRecord(record)) {
          synced++;
        } else {
          errors.push(`Failed to sync record ${record.uuid}`);
        }
      }

      return { synced, errors };
    } finally {
      lock.release();
    }
  }

  /**
   * Get database statistics
   * @returns {object}
   */
  getStats() {
    const records = this.readLinoRecords();
    const executing = records.filter(
      (r) => r.status === ExecutionStatus.EXECUTING
    ).length;
    const executed = records.filter(
      (r) =>
        r.status === ExecutionStatus.EXECUTED ||
        r.status === ExecutionStatus.TIMED_OUT
    ).length;
    const successful = records.filter(
      (r) => r.status === ExecutionStatus.EXECUTED && r.exitCode === 0
    ).length;
    const failed = records.filter(
      (r) => r.status === ExecutionStatus.EXECUTED && r.exitCode !== 0
    ).length;

    return {
      total: records.length,
      executing,
      executed,
      successful,
      failed,
      clinkAvailable: this.useLinks,
      linoDbPath: this.linoDbPath,
      linksDbPath: this.linksDbPath,
    };
  }
}

// Export everything
module.exports = {
  ExecutionStore,
  ExecutionRecord,
  ExecutionStatus,
  LockManager,
  isClinkInstalled,
  clinkReference,
  DEFAULT_APP_FOLDER,
  LINO_DB_FILE,
  LINKS_DB_FILE,
  LOCK_FILE,
  DECODED_COPY_FILE,
};
