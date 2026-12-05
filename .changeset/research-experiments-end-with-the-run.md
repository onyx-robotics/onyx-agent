---
"@onyx-robotics/agent": patch
---

`onyx research run` cancels the experiments it still has out when its time and grace period are over (a run stopped with Ctrl+C leaves them running for its restart, and says how many), holds workers back endpoint by endpoint (by what each really runs at once, and says so in its log), and notices within a minute or two when the machine's site stops, starting it again. `onyx research greedy` gives each measurement a deadline, survives a look that fails, and brings this machine's site up only for an endpoint that runs on it.
