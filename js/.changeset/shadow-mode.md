---
'start-command': minor
---

Add global shadow-mode configuration and per-task mirror folders. `$` can mirror
every task through configured AI targets (`formal-ai` and/or `qwen`) via a global
config (config file and/or `START_SHADOW_*` environment), writing each task into
its own auto-named subfolder with `prompt.md` plus a timestamped log per target.
Use a pull request checkout as the collection folder to review and commit
the logs. The `--shadow` flag enables mirroring for one invocation.
