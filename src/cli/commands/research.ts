/** Autoresearch on this machine (src/research): its arguments are its own, flags included. */
import { RESEARCH_USAGE } from "../../research/usage"
import type { Command } from "../command"

export const research: Command = {
  summary: "autoresearch on this machine: setup, run, steer (onyx research help)",
  usage: RESEARCH_USAGE,
  // Lazy-loaded so importing `@onyx-robotics/agent` under Node does not eagerly load the research runtime.
  run: async (c) => (await import("../../research/main")).research(c.argv),
}
