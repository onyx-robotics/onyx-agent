---
"@onyx-robotics/agent": patch
---

A site's feed entries say whose they are (`source`: `site`, `driver` or `job`), and the `onyx-driver` skill says a log line is only what happened: the site adds its level, time and source, shown ROS-style (`[WARN]  [16:25:34] [driver]: joint 3 warm`), so a driver writes no `[warn]`, timestamps or "the stack says" of its own.
