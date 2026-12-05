---
"@onyx-robotics/agent": patch
---

`onyx research run` cancels the experiments it still has out when it ends or is stopped, holds workers back endpoint by endpoint (by what each really runs at once, and says so in its log), and notices within a minute or two when the machine's site stops, starting it again. `onyx research greedy` gives each measurement a deadline, survives a look that fails, and brings this machine's site up only for an endpoint that runs on it.
