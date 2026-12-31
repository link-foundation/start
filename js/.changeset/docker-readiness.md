---
'start-command': patch
---

Distinguish Docker access denial, connection failure, timeout, and unknown readiness errors. Report when execution did not start, omit private endpoints, and retry only transient read probes once.
