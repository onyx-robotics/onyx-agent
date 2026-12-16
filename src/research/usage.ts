/** The commands a person runs, each with its arguments and what it does (`<command> --help`). */
export const RESEARCH_COMMANDS: Record<string, { args: string; help: string }> = {
  vocabulary: {
    args: "<repo>/onyx/research.json",
    help: "Adds the config's endpoint types and metrics that the org doesn't have to its registry. setup and run do it too.",
  },
  setup: {
    args: "<repo>/onyx/research.json",
    help: "Checks this machine, then the base agent studies the repository. Run it before the first run.",
  },
  run: {
    args: "<repo>/onyx/research.json [--minutes <n>]",
    help: `Agents propose hypotheses and test them until the config's minutes are up; what's running then
is let finish. Ctrl+C stops it, and run again resumes it.
--minutes <n>: propose for n minutes from now, in place of the config's minutes. On a run already
started, that much more time.`,
  },
  steer: {
    args: '<config> "<message>"',
    help: "Tells the var-op something. It reads it when it's next woken.",
  },
  board: {
    args: "<config>",
    help: "The run's tracks, hypotheses, results and best commits, during the run or after it.",
  },
  plot: {
    args: "<config>",
    help: "Prints the link to the run's plot in the app: a lane per track, its score over time.",
  },
  limit: {
    args: "<config> [<endpoint> <seconds>]",
    help: `The run's time limit per experiment on each endpoint, a hard cutoff. With an endpoint and seconds,
changes it for the experiments sent from now on.`,
  },
  sample: {
    args: "<config> [--endpoint <type>] [--packet <path>]",
    help: `Runs an endpoint once, as a run would, and keeps what it left, so a scorer is written against
real files. It isn't scored.
--endpoint <type>: which endpoint, if the config has several.
--packet <path>: the packet to run it on (a repo path), if the endpoint takes one.`,
  },
  score: {
    args: "<config> [--endpoint <type>] [--packet <path>]",
    help: `Runs an endpoint's scorer on the site, as committed and pushed, on the last sample's record, and
says which metrics it reported.
--endpoint <type>: which endpoint, if the config has several.
--packet <path>: the packet the sample was run on, if it had one.`,
  },
  rescore: {
    args: "<config>",
    help: "Scores the run's kept records again, by the measurement as it is now on the base branch.",
  },
  greedy: {
    args: "<config> [--minutes <n>] [--margin <fraction>]",
    help: `Runs the one-agent baseline, to compare a run with.
--minutes <n>: how long, in place of the config's minutes.
--margin <fraction>: how much better a change must be to be kept (0.03).`,
  },
}

/** One command's usage, for `<command> --help`. */
export const commandUsage = (cmd: string) =>
  `onyx research ${cmd} ${RESEARCH_COMMANDS[cmd]!.args}\n\n${RESEARCH_COMMANDS[cmd]!.help}`

const lines = Object.entries(RESEARCH_COMMANDS).map(([cmd, c]) => `onyx research ${cmd} ${c.args}`)

export const RESEARCH_USAGE = `${lines.join("\n")}
onyx research help

Autoresearch on this machine: a base agent studies the repository (setup), then a var-op proposes
hypotheses and workers test them on the project's endpoints (run) until the config's minutes are
up; run again, it resumes (--minutes: how long to propose from now). Both add the config's endpoint types and metrics the org doesn't have; vocabulary does only
that. steer tells the var-op something; board prints its tracks, hypotheses, results and best commits; plot prints the run's plot in the app (a lane per track,
its score over time); limit shows or changes the run's time limit per experiment on an endpoint
(a hard cutoff, sent with each experiment); sample runs an endpoint once and keeps what
it left (a sample record), so a scorer is written against real files, by running it directly
with ONYX_RECORD set to that folder; score then checks the scorer as a run will use it: committed
and pushed, run on the site on the sample's record; rescore scores the run's kept records again by the
measurement as it is now on the base branch ; greedy runs the one-agent baseline to compare a run with.
Agents call the rest from their shells: onyx research help lists them. onyx research
<command> --help shows any one command. Needs a sign-in (onyx
login) and the config's coding agent (agent, claude by default), signed in.`
