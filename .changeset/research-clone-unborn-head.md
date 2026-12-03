---
"@onyx-robotics/agent": patch
---

A research run whose remote's default branch doesn't exist (a bare repository made with `git init --bare` names `master`, and only `main` was pushed) works again: its clone is put on the base branch instead of every task failing with `git rev-parse HEAD: ambiguous argument 'HEAD'`.
