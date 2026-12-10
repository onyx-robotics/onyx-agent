---
"@onyx-robotics/agent": minor
---

An endpoint can read the records a research run has kept. With `"records": true` on it, each of its experiments names the run's kept records by job, and the site that runs it finds every one before the experiment starts: in its own store, or fetched from the org's storage when it hasn't it. A program is given the list with each record's folder in the file `$ONYX_RECORDS` names (`{"records": [{"job", "attempt", "dir"}]}`); a record that is nowhere stays in the list, marked missing, and an experiment for which none can be had fails before it starts. No path of a machine or name of a run goes into a repository's endpoint files any more, so a run that is renamed or begun again can't read another run's records unnoticed. An experiment names at most 300 records, the newest, and says how many older ones it left out. The setup skill says how to write such an endpoint.
