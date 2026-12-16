/**
 * `onyx site …`: this machine as a site, through `onyx-site`, so there's one command to learn.
 * Arguments go to onyx-site, using its spelling of `enroll`. For `onyx site up`, onyx-site is
 * installed if it isn't (with uv), and a new site enrolls with the onyx-app this person is signed
 * in to, so nobody types a server's address twice.
 */
import type { Command, Context } from "../command"
import { readConfig, target } from "../config"
import { envVar } from "../io"
import { CliError, EXIT } from "../output"
import { ensureSiteRunner, runSiteRunner, SITE, tool } from "../../site-runner"

const MISSING = `the site runner isn't installed, and there's no uv to install it with: install uv (https://docs.astral.sh/uv/), then onyx site up; or uv tool install onyx-site`

/**
 * The onyx-app this person is signed in to (or ONYX_URL names): where a new site enrolls by default.
 * And their sign-in, which is what makes a personal site (onyx site up --personal).
 */
function signedInTo(c: Context): { url: string | null; token: string | null } {
  try {
    const t = target(c.io, readConfig(c.configPath), c.profile)
    return { url: t.url, token: t.token }
  } catch {
    return { url: envVar(c.io, "ONYX_URL") ?? null, token: null }
  }
}

/** The runner upgrades separately. Only translate the command, never a path or driver name. */
function runnerArgs(args: string[]): string[] {
  if (!args.includes("enroll")) return args
  const cmd = args.findIndex(
    (arg, i) => !arg.startsWith("-") && args[i - 1] !== "--site" && args[i - 1] !== "--state-dir"
  )
  if (args[cmd] === "enroll" && /^onyx-site 0\.1\.[012]$/.test(tool(SITE) ?? ""))
    return [...args.slice(0, cmd), "enrol", ...args.slice(cmd + 1)]
  return args
}

function onyxSite(c: Context, args: string[]): number {
  const p = runSiteRunner(runnerArgs(args), signedInTo(c), { stdio: "inherit" })
  if (p.error)
    throw new CliError(
      "the site runner isn't installed: onyx site up installs it",
      EXIT.unavailable
    )
  return p.status ?? EXIT.unexpected
}

/**
 * `onyx site up`, as the site runner takes it: on a machine that isn't a site for others, the site
 * is its user's own, made with the sign-in they already have (--personal), so nobody approves
 * anything twice. A site for others (the machine's role, or --shared) is approved by an admin.
 */
function upArgs(c: Context, argv: string[]): string[] {
  const rest = argv.filter((a) => a !== "--shared" && a !== "--personal")
  const shared =
    argv.includes("--shared") ||
    (!argv.includes("--personal") && readConfig(c.configPath).role === "site")
  return shared ? rest : [...rest, "--personal"]
}

export const site: Command = {
  summary: "make this machine a site that runs experiments: onyx site up",
  usage: `onyx site up [--shared] [--name <name>] [--server <url>]
onyx site down
onyx site status
onyx site <command>

This machine as a site: a machine that runs experiments for research.

  onyx site up       everything, in one command: installs onyx-site if it's missing, writes the
                     site file, makes the machine a site in the app, starts its service and
                     keeps it running across logins. It ends with the site's page in the app.
                     Run again, it does only what's missing. Which kind of site depends on what
                     the machine is for (onyx setup --role):
                       yours (all, research)  your own site, made with your sign-in (onyx login):
                         nothing more to approve. It runs only your own jobs (onyx run, signed in
                         as you) and your research runs' experiments, a few at a time. onyx
                         research run does this for you.
                       a site for others (site, or --shared)  a shared site: your browser opens
                         for an org admin to approve the machine. It runs anyone's experiments
                         on its units (a robot, a test stand, a simulator, GPUs).
  onyx site down     stops the service, and doesn't start it at login.
  onyx site status   its units, its jobs, and its sync with the app.

A new site is made in the app you're signed in to (onyx login), or Onyx's own; --server names
another. onyx site help lists every command (init, enroll, run, stop, hold, release, rotate,
conformance, service): they're the site runner's (the onyx-site package), which onyx site runs.
A machine set up for research only has up (its own site), down and status.`,
  async run(c) {
    const argv = c.argv[0] === "help" || c.argv.length === 0 ? ["--help"] : c.argv
    const asked = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv
    if ((asked.includes("--help") || asked.includes("-h")) && tool(SITE) === null) {
      // before the site runner is here, what there is to say is this command's own: asking how
      // `up` works doesn't install it
      c.io.stdout(`${site.usage}\n`)
      return EXIT.ok
    }
    if (
      argv[0] === "up" &&
      !ensureSiteRunner((l) => c.io.stderr(`${l}\n`), envVar(c.io, "ONYX_SITE_FROM") ?? SITE)
    )
      throw new CliError(MISSING, EXIT.unavailable)
    return onyxSite(c, argv[0] === "up" ? upArgs(c, argv) : argv)
  },
}
