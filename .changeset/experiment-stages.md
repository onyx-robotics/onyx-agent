---
"@onyx-robotics/agent": minor
---

An experiment can have stages. An endpoint's `score` command judges what its run left (`$ONYX_RECORD`) as a job of its own after the run, so a driver returns a record and judges nothing; `gate` names another endpoint every experiment has to pass first, such as a simulator before hardware. An endpoint's command is now `run` (`driver` is still read), and a job can be submitted to come `after` another. `onyx research rescore` scores a run's kept records again by the measurement as it is now.
