# Detached Docker ownership and readiness

## Reproduction and design choices

The [downstream probe](https://github.com/link-assistant/hive-mind/blob/b4621adee460e67ef233c257ee987351f1eaf543/experiments/issue-4452-start.mjs) returned `executed` and 137 against the original JavaScript formatter. A name-only inspect could end a reservation before the launcher saved an ID. The reported OOM flag belongs to that inspect and cannot establish ownership. Run the probe with Bun and the path to `js` as its argument. The corrected formatter leaves the record executing. This finding does not identify the cause of a historical OOM.

Ignoring every pending record would strand abandoned launches. Both implementations now require a known dead local owner and use one [Docker inspect template](https://docs.docker.com/reference/cli/docker/inspect/) to pair identity with state. A missing field, reused name, old start time or live owner leaves the reservation alone. The observation carries the original reservation into the store's existing writer transaction.

In [the delayed-output report](https://github.com/link-foundation/start/issues/308) a caller learned of a wrapper 16.5 seconds after it had exited. That observation cannot identify which process delayed output. [Testcontainers wait strategies](https://node.testcontainers.org/features/wait-strategies/) can check logs, ports and health after a service starts. Those checks alone supply neither a durable pre-command decision nor an acknowledgement that survives a caller restart. A long-running broker could provide both, but would introduce another service that callers must supervise.

The selected design uses Docker's [CID file, labels, bind mounts and entrypoint](https://docs.docker.com/reference/cli/docker/container/run/) with an attempt-specific directory. It works while the launcher's output is buffered. A hard link publishes the first complete decision atomically. The container sees a read-only control directory. The separate event directory stores only stage names and times. The host reads names without opening files supplied by the container. The ordinary launch path acquires no new dependency.

## Acceptance checks

| Request | Implementation and verification |
| --- | --- |
| #307 active, missing or contradictory evidence | The status and list probes check immutable ID when known, both labels, name, current attempt start and ordered Docker times through the observation time. A dead setup launcher can leave the immutable ID in Docker’s CID file before the store is updated. Both readers pin that ID and reject a replacement even when it has both labels. Both regression 225 suites exercise negative cases and a verified exit. |
| #307 concurrent resume | The store compares execution, attempt, session, owner and ID again on overlay, including the fold under the writer lock. A queued exit cannot complete a new claim. |
| #308 ready before exec, independent of stdout and writer availability | The shared probe withholds Docker output and holds the database lock. It waits from a separate process and checks that the workload has produced no output. |
| #308 caller restart, stale handle, replacement, lost reply and duplicate decisions | Each query runs in a new process. The probe substitutes a different ID, changes the attempt, discards a reply, retries and checks the invocation count. Caller policy and private files stay outside the protocol. |
| #308 failure and cancellation boundaries | The probe aborts before ID publication and at readiness, sends a signal to the gate, terminates the launcher before and after release, attempts replay, abandons a gate until expiry, simulates launch failure and attempts abort after release. An accepted release is irrevocable. |
| #308 clocks, retained state and exit attribution | Query receipts after exit. Check elapsed times, deadline, started marker, setup error and workload exit 124 separately. Linux CI also runs against a prepared Alpine image. |
| #308 compatibility and adoption | Existing launch options keep their original behavior by default. See the [interface and release versions](../../USAGE.md#detached-docker-setup) and [caller example](../../../examples/docker-setup.sh). |
| #309 single change | Both runtimes, shared contracts, tests, documentation and release fragments travel together in [PR 310](https://github.com/link-foundation/start/pull/310). |

Run `cd js && bun test ./test/regression-225.js ./test/regression-308.js` or `CARGO_BUILD_JOBS=1 bun scripts/bounded-cargo.mjs test --locked --test regression_225 --test regression_308` from the repository root. The setup probe uses Python 3 and a local Docker substitute on Linux. It also exercises a real container when `alpine:3.23` is already available.
