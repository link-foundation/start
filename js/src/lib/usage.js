/** Print usage information */
function printUsage() {
  console.log(`Usage: $ [options] [--] <command> | $ --status <uuid> [--output-format <fmt>] | $ --list [--running] [--output-format <fmt>] | $ --upload-log <id> | $ --stop <id> [--stop-timeout <s>] | $ --terminate <id> | $ --pause <id> | $ --unpause <id> | $ --attach <id> [--read-only] | $ --resume <id> [-- <command>] | $ --resume-all | $ --alias <id> <name> | $ --rename <id> <name>

Options:
  --help, -h           Show this usage and exit successfully
  --isolated, --isolation, -i <env>  Run in isolated environment (screen, tmux, docker, ssh)
  --attached, -a        Run in attached mode (foreground)
  --detached, -d        Run in detached mode (background)
  --session, -s <name>  Session name for isolation
  --session-id <uuid>   Session UUID for tracking (auto-generated if not provided)
  --docker-setup <s>    Gate a detached Docker launch for setup (1–86400 seconds)
  --setup-wait <uuid>   Wait for setup readiness, returning JSON
  --setup-status <uuid> Read the current attempt and handle as JSON
  --setup-release <handle>  Authorize the waiting command once
  --setup-abort <handle>    Cancel preparation
  --session-name <uuid> Alias for --session-id
  --append-attempt      Run as the next attempt of the existing --session-id execution
  --continues <id>      Record that this execution continues an earlier one
  --image <image>       Docker image (optional, defaults to OS-matched image)
  --volume, -v <spec>   Docker bind mount/volume host:container[:mode] (repeatable, docker only)
  --mount <spec>        Docker --mount spec (repeatable, docker only)
  --env, -e <NAME[=VALUE]> Environment variable for docker container (repeatable, docker only)
  --label <NAME[=VALUE]>   Container attribution (repeatable, docker only; start-command.* reserved)
  --cap-drop <cap>      Drop a Docker capability (repeatable)
  --cap-add <cap>       Add a Docker capability (repeatable)
  --security-opt <opt>  Apply a Docker security option (repeatable)
  --read-only-rootfs    Mount the Docker container's root filesystem read-only
  --tmpfs <mount>       Mount a Docker tmpfs (repeatable)
  --docker-user <user>  Run as a Docker user or uid:gid
  --pids-limit <n>      Limit Docker processes (-1 for unlimited)
  --hardened            Drop all capabilities, block new privileges, use a read-only
                        root with a /tmp tmpfs, and default to a 256-process limit
  --env-file <path>     Read Docker environment variables from a file (repeatable)
  --timeout <duration>  Stop an isolated run after a wall-clock limit (e.g. 10, 90s, 15m)
  --privileged          Run docker container in privileged mode (docker only)
  --init, --no-init     Run tini as PID 1 to reap orphaned processes (docker only; default START_COMMAND_DOCKER_INIT=1)
  --stop-timeout <s>    Seconds between SIGTERM and SIGKILL when stopped (docker run --stop-timeout;
                        with --stop: docker stop -t; default START_DOCKER_STOP_TIMEOUT, else 10)
  --network <name>      Connect to a named network (repeatable, docker only)
  --network-alias <alias> Add alias to the first network (repeatable, docker only)
  --on-kill-resume <N>  Resume a killed (exit 137 / OOM) detached docker session up to N times
  --recovery-command <cmd>  Command to run in the same container on such a resume
  --on-kill-resume-delay <min[-max]>  Wait a random number of seconds before each such resume (default 0)
  --memory <size|N%|MIN%-MAX%>  Docker RAM cap; percentages use daemon capacity
  --memory-reservation <spec>  Soft memory limit (Docker size or N%, below --memory)
  --memory-swap <spec>  Combined memory+swap cap (defaults to memory, no extra swap)
  --cpus <n|N%|MIN%-MAX%>  Docker CPU cap; ranges draw once per creation
  --on-kill-resume-memory <spec>  New memory cap before a qualifying OOM recovery
  --cpu-penalty        Enable delayed Docker CPU penalty (default off)
  --cpu-penalty-cpus <n>  Penalty cap (default 2 CPUs)
  --cpu-penalty-trigger <p%>  Busy threshold (default 95% of usable CPUs)
  --cpu-penalty-trigger-window <d>  Fully covered busy window (default 15m)
  --cpu-penalty-release <p%>  Quiet threshold (default 65% of penalty cap)
  --cpu-penalty-release-window <d>  Minimum quiet/capped window (default 15m)
                        Durations accept ms, s, m, h; --status reports penalty state
  --endpoint <endpoint> SSH endpoint (required for ssh isolation, e.g., user@host)
  --isolated-user, -u [name]  Create isolated user with same permissions
  --keep-user           Keep isolated user after command completes
  --keep-alive, -k      Keep isolation environment alive after command exits
  --auto-remove-docker-container  Always remove docker container after exit (compatibility alias)
  --always-cleanup-container  Always remove docker container after exit
  --keep-container     Keep docker container filesystem after exit
  --keep-container-on-fail  Remove successful docker containers, keep failed or OOM-killed ones
  --shell <shell>       Shell to use in isolation environments: auto, bash, zsh, sh (default: auto)
  --use-command-stream  Use command-stream library for execution (experimental)
  --use-formal-ai       Perform a natural-language request through Formal AI (experimental)
  --natural-language   Run the task through configured natural-language targets (issue #284)
  --status <id>         Show status of execution by UUID or session name (--output-format: links-notation|json|text)
  --list                List all tracked executions (--output-format: links-notation|json|text)
  --running             With --list, only report executions that are still running
  --upload-log <id>     Upload the stored log privately in verified parts
  --no-sanitize        With --upload-log, legacy flag. Credential verification still runs.
  --stop <id>           Ask a detached isolated execution to stop gracefully
  --terminate <id>      Terminate a detached isolated execution immediately
  --pause <id>          Freeze a detached Docker execution (docker pause): CPU is
                        released, memory stays allocated (--stop frees it)
  --pause-reason <text> With --pause, record why the execution was frozen
  --paused-by <name>    With --pause, record who froze the execution
  --unpause <id>        Thaw a paused Docker execution; the same process continues
  --attach <id>         Attach to a running detached isolated execution
  --read-only           With --attach, follow output without sending input
  --resume <id>         Restart a stopped detached execution in the same environment
                        (append -- <command> to run a different command there)
  --remove-original    With legacy snapshot resume, remove the stopped original after launch
  --remove-original-after <s>  Remove it only if the replacement still runs after <s> seconds
  --force-snapshot      Recreate a stopped Docker container and reload its --env and --env-file values
  --snapshot-wait <s>   Wait up to <s> seconds for another snapshot on this host (exit 75 after)
  --snapshot-disk-wait <s>  Wait up to <s> seconds for free disk instead of refusing (exit 75 after)
  --snapshot-size-hint <bytes>  Use this writable-layer size instead of docker inspect --size
  --snapshot-prepare <cmd>  docker exec <cmd> in the started original before it is snapshotted
  --resume-all          Re-attach or reconcile every execution still marked running
  --cleanup             Clean up stale "executing" records (crashed/killed processes)
  --cleanup-dry-run     Show stale records that would be cleaned up (without cleaning)
  --cleanup <id>        Remove a Docker execution's containers and snapshot images (never forced)
  --cleanup-dry-run <id>  Show the containers and images --cleanup <id> would remove
  --alias <id> <name>   Add a name the execution can be addressed by
  --rename <id> <name>  Rename the execution, keeping its previous name as an alias
  --version, -v         Show version information

Examples:
  $ echo "Hello World"
  $ bun test
  $ --isolated tmux -- bun start
  $ -i screen -d bun start
  $ --isolated docker -- echo "hi"       # uses OS-matched default image
  $ --isolated docker --image ghcr.io/link-foundation/box-js:latest -- bun --version
  $ -i docker -v ~/.config/gh:/root/.config/gh -e TOKEN -- gh repo list
  $ -i docker --image konard/hive-mind-dind:latest --privileged -- solve ...
  $ -i docker --init -d -- solve ...       # tini reaps zombies of long-running tasks
  $ --isolated ssh --endpoint user@remote.server -- ls -la
  $ --isolated-user -- whoami              # Create isolated user
  $ -u myuser -- whoami                    # Custom username
  $ -i screen --isolated-user -- whoami    # Combine with process isolation
  $ --isolated-user --keep-user -- whoami
  $ --list                                 # List stored execution records
  $ --list --output-format json            # List stored records as JSON
  $ --upload-log my-screen-session         # Upload stored execution log
  $ --stop my-screen-session               # Ask detached execution to stop gracefully
  $ --stop my-docker-session --stop-timeout 120  # SIGKILL only after 120s
  $ --terminate my-screen-session          # Terminate detached execution immediately
  $ --pause my-docker-session --pause-reason 'rate limit'  # Freeze, keep RAM
  $ --unpause my-docker-session            # Continue the same frozen process
  $ --list --running                       # Only executions that are still running
  $ --attach my-docker-session             # Re-enter a running detached session
  $ --attach my-docker-session --read-only # Follow its output without stdin
  $ --resume my-docker-session             # Restart the stored command in the same container
  $ --resume my-docker-session -- bash     # Run a different command in the same container
  $ --resume-all                           # Re-attach every still-running execution
  $ --session-id <uuid> --append-attempt -- bun test  # Next attempt, same log
  $ --continues <uuid> -- bun test         # Fresh execution chained to <uuid>
  $ --rename <uuid> nightly-build          # Address it as nightly-build from now on
  $ -i docker -d --on-kill-resume 3 --recovery-command 'solve --resume' -- solve
  $ -i docker -d --on-kill-resume 3 --on-kill-resume-delay 30-90 -- cargo test
  $ --use-command-stream echo "Hello"      # Use command-stream library
  $ --use-formal-ai -- print list of files in current directory
  $ --use-formal-ai -- show contents of README.md
  START_FORMAL_AI_EFFECTS=workspace-write $ --use-formal-ai -- "In a.js, replace «x» with «y»."`);
  console.log('');
  console.log('Piping with $:');
  console.log('  echo "hi" | $ agent       # Preferred - pipe TO $ command');
  console.log(
    '  $ \'echo "hi" | agent\'   # Alternative - quote entire pipeline'
  );
  console.log('');
  console.log('Quoting for special characters:');
  console.log(
    `  $ 'bun test && echo "tests passed"' # Wrap for logical operators`
  );
  console.log("  $ 'cat file > output.txt' # Wrap for redirections");
  console.log('');
  console.log('Features:');
  console.log('  - Logs all output to temporary directory');
  console.log('  - Displays timestamps and exit codes');
  console.log(
    '  - Auto-reports failures for NPM packages (when gh is available)'
  );
  console.log('  - Natural language command aliases (via substitutions.lino)');
  console.log('  - Process isolation via screen, tmux, docker, or ssh');
  console.log('');
  console.log('Alias examples:');
  console.log('  $ install lodash npm package           -> npm install lodash');
  console.log(
    '  $ install 4.17.21 version of lodash npm package -> npm install lodash@4.17.21'
  );
  console.log(
    '  $ clone https://github.com/user/repo repository -> git clone https://github.com/user/repo'
  );
}

export { printUsage };
