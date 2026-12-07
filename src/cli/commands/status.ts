/**
 * `onyx status`: what's installed and set up on this machine, in one place. It changes nothing.
 * What it's for (its role), the tools, the coding agents, the sign-in, and this machine's site if it is one.
 */
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import pkg from "../../../package.json"
import { checkAgent } from "../../research/agent-check"
import { AGENT_CLIS } from "../../research/agents"
import { OnyxApiError } from "../../sdk"
import type { Command, Context } from "../command"
import { readConfig, type Role } from "../config"
import { envVar } from "../io"
import { CliError, EXIT } from "../output"
import { siteStatus, tool } from "../../site-runner"

/** The file the OS keeps the site running from (onyx site up), if it's there. */
function serviceFile(home: string): string | null {
  const files = [
    join(home, "Library", "LaunchAgents", "com.onyx.site.plist"),
    join(home, ".config", "systemd", "user", "onyx-site.service"),
  ]
  return files.find((f) => existsSync(f)) ?? null
}

async function signedIn(c: Context) {
  try {
    const me = await c.client().me()
    return { name: me.actor?.name ?? "?", org: me.org.name, url: c.app().url.replace(/\/$/, "") }
  } catch (e) {
    if (e instanceof CliError && e.exit === EXIT.auth) return null
    if (e instanceof OnyxApiError && e.status === 401) return null
    throw e
  }
}

export const status: Command = {
  summary: "what's installed and set up on this machine",
  usage: `onyx status [--json]

What this machine is for (its role: onyx setup --role), and what's on it: onyx, onyx-site and git, the coding agents and whether each is signed in,
your Onyx sign-in, and this machine's site if it is one (its service, its sync with the app, its
units). It changes nothing.`,
  async run(c) {
    const set = readConfig(c.configPath).role
    const role: Role = set ?? "all"
    const home = envVar(c.io, "HOME") ?? homedir()
    const siteRunner = tool("onyx-site")
    const agents = Object.keys(AGENT_CLIS).map((a) => ({ agent: a, ...checkAgent(a) }))
    const who = await signedIn(c)
    const site = siteRunner ? siteStatus() : null
    const service = serviceFile(home)
    const isSite = site !== null && (site.running || site.siteId !== null || service !== null)

    if (!c.out.human) {
      c.out.json({
        role,
        onyx: pkg.version,
        onyxSite: siteRunner,
        git: tool("git"),
        agents: agents.map((a) => ({
          agent: a.agent,
          version: a.version,
          ready: a.version !== null && a.problem === null,
          problem: a.problem,
        })),
        signedIn: who,
        site: isSite ? { ...site, service } : null,
      })
      return EXIT.ok
    }

    const line = (label: string, text: string) => c.out.line(`${label.padEnd(12)}${text}`)
    line("role", `${role}${set ? "" : " (not set: onyx setup --role all | research | site)"}`)
    line("onyx", pkg.version)
    line("onyx-site", siteRunner ?? "not installed (onyx site up installs it)")
    line("git", tool("git") ?? "not installed")
    for (const a of agents)
      line(a.name, a.version === null ? "not installed" : (a.problem ?? `${a.version}, signed in`))
    line("signed in", who ? `${who.name} in ${who.org} (${who.url})` : "no (onyx login)")
    c.out.line("")
    if (!isSite) c.out.line("site: this machine isn't one (onyx site up makes it one)")
    else {
      c.out.line(
        `site: ${site.siteId ? `enrolled as ${site.siteId}` : "not enrolled"}; its service is ${site.running ? `running (sync ${site.sync})` : "not running (onyx site up starts it)"}`
      )
      for (const u of site.units)
        c.out.line(
          `  ${u.id}  ${u.unit_type ?? ""}  ${u.state ?? ""}${u.reason ? ` (${u.reason})` : ""}`
        )
    }
    return EXIT.ok
  },
}
