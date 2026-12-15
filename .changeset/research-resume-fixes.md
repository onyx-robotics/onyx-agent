---
"@onyx-robotics/agent": patch
---

A run stopped and started again with `onyx research run <config> --minutes <n>` carries on the workers it had mid-turn. It forgot the jobs it held, so those workers never ended, and the run stayed open for its 15 minutes of grace with nothing to do. A worker an earlier version left that way ends when the run starts again. `--minutes` now sets how long a run's first start proposes too, where the config's `minutes` were used whatever it said. `onyx research ask` reaches the author of an insight again: it always answered that the author had left no state.
