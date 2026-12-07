---
"@onyx-robotics/agent": patch
---

`onyx research rescore`, `sample` and `score` no longer break a run that's going: each exchanges for a key under its own name (`<run>.rescore`, `<run>.sample`) rather than the run's, so the run's key isn't cut to ten minutes (and the run's renewal no longer cuts theirs). A key that is refused anyway heals: the SDK takes `renewToken`, asked once when a request comes back 401, and the run's supervisor and the side commands exchange for a new key (at most once a minute) and send the request again.
