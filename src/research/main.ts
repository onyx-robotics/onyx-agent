/**
 * onyx research: autoresearch on the user's machine.
 *
 *   onyx research vocabulary <config>               # its endpoint types and metrics, in the org
 *   onyx research setup <repo>/onyx/research.json   # the base agent studies the repository
 *   onyx research run <repo>/onyx/research.json     # the var-op, workers and endpoints, until done
 *     [--minutes n]                                  # run again: resumes it, n minutes more
 *   onyx research steer <config> "<message>"        # tell the var-op something
 *   onyx research board <config>                    # its tracks, hypotheses and results
 *   onyx research plot <config>                     # the run's plot in the app
 *   onyx research limit <config> [<endpoint> <s>]   # the run's time limit per experiment
 *   onyx research greedy <config> [--minutes n]    # the greedy baseline, to compare a run with
 *
 * Agents call the rest from their shells (`onyx research help`). Needs the user signed in (`onyx
 * login`, or ONYX_API_URL and ONYX_TOKEN): the run trades that for its own run key, whose jobs
 * only its own runner takes. And the coding agent in its config (`agent`), signed in.
 */
import { runGate } from "./gate"
import { runGreedy } from "./greedy"
import { boardOf, declare, limit, plot, runResearch, setup, steer } from "./supervisor"
import { rescore } from "./rescore"
import { sample, score } from "./sample"
import { runTool } from "./tools"
import { commandUsage, RESEARCH_COMMANDS, RESEARCH_USAGE } from "./usage"

export { RESEARCH_USAGE } from "./usage"

/** The research commands, over these arguments (after `research`): the exit code. */
export async function research(args: string[]): Promise<number> {
  const [cmd, ...rest] = args
  // `<command> --help` is a request for its usage, never a config of that name
  const flags = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest
  if (
    cmd &&
    Object.hasOwn(RESEARCH_COMMANDS, cmd) &&
    (flags.includes("--help") || flags.includes("-h"))
  ) {
    console.log(commandUsage(cmd))
    return 0
  }
  switch (cmd) {
    case "vocabulary":
      if (!rest[0]) break
      await declare(rest[0])
      return 0
    case "setup":
      if (!rest[0]) break
      await setup(rest[0])
      return 0
    case "run": {
      if (!rest[0]) break
      // run again, it resumes the run; --minutes gives it that much more time to propose
      const i = rest.indexOf("--minutes")
      const minutes = i > 0 ? Number(rest[i + 1]) : undefined
      if (
        minutes !== undefined &&
        (!(minutes > 0) || !Number.isFinite(new Date(Date.now() + minutes * 60000).getTime()))
      )
        break
      await runResearch(rest[0], { minutes })
      return 0
    }
    case "board":
      // the var-op's, of the run it's in; with a config, a person's, of that config's run
      if (process.env.ONYX_AGENT) return runTool("board", rest)
      if (!rest[0]) break
      console.log(boardOf(rest[0]))
      return 0
    case "plot":
      if (!rest[0]) break
      console.log(await plot(rest[0]))
      return 0
    case "greedy":
      if (!rest[0]) break
      await runGreedy(rest[0], rest.slice(1))
      return 0
    case "gate": {
      // a CLI's hook before an agent's tool call (agent-codex.ts): not for people or agents
      if (!rest[0]) break
      const v = runGate(rest[0], await Bun.stdin.text())
      if (v.stderr) console.error(v.stderr)
      return v.exit
    }
    case "sample":
    case "score": {
      if (!rest[0]) break
      // setting a measurement up is the user's, with their coding agent: never a run's agents'
      if (process.env.ONYX_AGENT) {
        console.error(`onyx research ${cmd} is for setting a run up, not for its agents`)
        return 2
      }
      return cmd === "sample" ? sample(rest[0], rest.slice(1)) : score(rest[0], rest.slice(1))
    }
    case "rescore":
      if (!rest[0]) break
      // the user's: a run's agents don't choose what judges them
      if (process.env.ONYX_AGENT) {
        console.error("a run's records are scored again by the user, not its agents")
        return 2
      }
      return rescore(rest[0])
    case "limit":
      if (!rest[0]) break
      // the user's or the orchestrator's: a run's own agents don't change their limits
      if (process.env.ONYX_AGENT) {
        console.error("a run's time limits are set by the user or the orchestrator, not its agents")
        return 2
      }
      return limit(rest[0], rest[1], rest[2])
    case "steer":
      if (!rest[0] || !rest[1]) break
      steer(rest[0], rest.slice(1).join(" "))
      console.log("the var-op will read it when it's next woken")
      return 0
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(`${RESEARCH_USAGE}\n\nIn a run:`)
      return runTool("help", [])
    default:
      return runTool(cmd, rest)
  }
  console.error(`usage:\n${RESEARCH_USAGE}`)
  return 2
}
