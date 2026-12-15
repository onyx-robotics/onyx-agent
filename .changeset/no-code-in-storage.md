---
"@onyx-robotics/agent": patch
---

`onyx research` no longer uploads your code. In 0.4.1, with the org's storage on, each experiment's changes were uploaded to it as a diff. A run now always pushes its branches (`research/<run>/<worker>`) to the project's git remote, as it did before 0.4.1, and your site fetches the commits from there, so the machine that runs research needs push access to the remote. `setup`, `run` and `greedy` check that they can push before they start. A push that fails is tried again, a commit that still can't be pushed is kept on its local branch, and changing the config's `remote` now changes where branches are pushed. What experiments leave (their artifacts) is stored as before. Updating doesn't delete diffs that 0.4.1 already uploaded.
