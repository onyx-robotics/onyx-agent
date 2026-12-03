---
"@onyx-robotics/agent": minor
---

**Breaking:** a run never judges itself. Every endpoint in `onyx/research.json` needs a `scorer`: the command that turns what its run left (`$ONYX_RECORD`) into the metrics, as a job of its own after the run. A config without one is refused, and a `METRICS` line printed by a `run` command, or numbers reported by a site's driver, are no longer the experiment's metrics. To move a config over, have `run` write what it measured to `$ONYX_OUT` and print the `METRICS` line from the scorer.

An experiment has stages: its run, then its scoring.

Gates: a kind of unit can require that whatever runs on it first ran on another without failing (hardware, after its simulator). An admin sets the rule and lifts it (`onyx units gate <type> --on <type>`, `--off`; `onyx units gates`; `OnyxClient.setGate()`, `listGates()`), and the app applies it to every job, whoever submits it. What fails the run on the simulator is its driver, or what's under it, stopping the job at a limit. A run's agents are told which endpoints are gated, and that an experiment whose simulator run failed did not run on the endpoint; when the campaign has an endpoint for the simulator, that run is scored and its metrics come back with the experiment. A submit's answer says when a job was gated. An endpoint's command is now `run` (`driver` is still read), and a job can be submitted to come `after` another. `onyx research rescore` scores a run's kept records again by the measurement as it is now. A driver's own numbers are shown to the worker as information about the run, not as its metrics. `onyx research sample` runs an endpoint once and keeps its record, and `onyx research score` tries the working tree's scorer on it.
