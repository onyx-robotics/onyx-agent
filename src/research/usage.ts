export const RESEARCH_USAGE = `onyx research vocabulary <repo>/onyx/research.json
onyx research setup <repo>/onyx/research.json
onyx research run <repo>/onyx/research.json [--minutes <n>]
onyx research steer <config> "<message>"
onyx research plot <config>
onyx research limit <config> [<endpoint> <seconds>]
onyx research sample <config> [--endpoint <type>] [--packet <path>]
onyx research score <config> [--endpoint <type>] [--packet <path>]
onyx research rescore <config>
onyx research greedy <config> [--minutes <n>] [--margin <fraction>]
onyx research help

Autoresearch on this machine: a base agent studies the repository (setup), then a var-op proposes
hypotheses and workers test them on the project's endpoints (run) until the config's minutes are
up; run again, it resumes (--minutes: with that much more time to propose). Both add the config's endpoint types and metrics the org doesn't have; vocabulary does only
that. steer tells the var-op something; plot prints the run's plot in the app (a lane per track,
its score over time); limit shows or changes the run's time limit per experiment on an endpoint
(a hard cutoff, sent with each experiment); sample runs an endpoint once and keeps what
it left (a sample record), so a scorer is written against real files, by running it directly
with ONYX_RECORD set to that folder; score then checks the scorer as a run will use it: committed
and pushed, run on the site on the sample's record; rescore scores the run's kept records again by the
measurement as it is now on the base branch ; greedy runs the one-agent baseline to compare a run with.
Agents call the rest from their shells: onyx research help lists them, and onyx research
<command> --help shows one. Needs a sign-in (onyx
login) and the config's coding agent (agent, claude by default), signed in.`
