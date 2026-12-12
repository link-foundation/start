---
'start-command': minor
---

Add global shadow-mode configuration and per-task mirror folders. `$` can mirror
every task through configured AI targets (`formal-ai` and/or `qwen`) via a global
config (config file and/or `START_SHADOW_*` environment), writing each task into
its own auto-named subfolder with `prompt.md` plus a timestamped log per target.
Mirroring logs the task and the real command still runs, so the shell-command
contract is preserved. Adds the `--shadow` flag and a JavaScript-first parity-gate
escape hatch (Rust parity tracked as debt).
