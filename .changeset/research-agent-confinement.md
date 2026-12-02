---
"@onyx-robotics/agent": patch
---

A research run's agents read only their own directories (a worker's worktree and its experiments' files; the base agent's and the var-op's clone), not the rest of the machine: the run's gate, now the hook before every Claude Code tool call as well as Codex's, checks every file tool's path and every path a reading shell command takes, and refuses variable expansion (`echo $TOKEN`), git's `--no-index`/`--output`/`-O`/`--ext-diff`, and edits to `.git`, `.claude` or `.codex`. Claude Code agents run with `--restricted`, path-scoped file rules, `--setting-sources ""` and `--strict-mcp-config`; Codex agents with `--ignore-rules`. Their shells' prefix rules no longer match other commands (`ls*` let `lsof` run), their environment is an allow-list instead of the supervisor's whole environment (no `ONYX_TOKEN`, `ONYX_API_KEY` or other tokens), and `onyx research image` and `finish --state` upload only files in the agent's directories.
