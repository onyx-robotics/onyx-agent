---
"@onyx-robotics/agent": patch
---

`onyx research board <config>` shows a run's tracks, hypotheses, results and best commits to you, during the run or after it. `--help` works on every `onyx research` command, where `run`, `setup`, `sample` and others took it for a config's path. `onyx site <command> --help` works before the site runner is installed, and `onyx site up --help` no longer starts installing it. A command meant for a run's agents no longer makes a run's folder when `ONYX_RESEARCH_RUN` names one that isn't there.

The `onyx-research-setup` skill now comes with `config.md`: every field of `onyx/research.json` with its default, and where an endpoint's `run` command runs (this machine's site, its slots, its `PATH` and its time limit). It also says how to take a run's best commit.
