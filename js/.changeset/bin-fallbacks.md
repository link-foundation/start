---
'start-command': minor
---

The globally installed start command now exposes three interchangeable entry
points: `$`, `s`, and `start` — all linking to the same CLI. `s` is the short
form that avoids shell-quoting `$`; `start` is the spelled-out form. The CLI
entry point is committed executable, so a fresh global install always provides
all three names as fallbacks.
