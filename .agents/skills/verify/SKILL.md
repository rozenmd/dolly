---
name: verify
description: Verify changes to Dolly itself, not workloads it runs.
---

Prove what a caller should observe at the boundary you changed. Prefer integration; use a browser for interactions. A browser with fixture responses is not a backend test, and local workerd is not deployed Access, GitHub, or live inference. Say what was not exercised.

For a visible change, show reviewers what changed on desktop and phone, including affected states. Inspect before/after images for defects and private data; use fixtures. Stop and say why if evidence is unavailable.

Fix failures you observe, even inherited ones. Explain a genuinely wrong check instead of weakening it; ask before splitting a large fix. Live accounts, spend, mutations and cleanup need separate authorization.
