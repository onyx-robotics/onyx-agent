/**
 * `onyx setup`: a machine ready for Onyx in one command. It checks what a research run needs,
 * signs in if nobody is, and gives the coding agent the package's skills. Safe to run again.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, platform } from "node:os"
import { basename, dirname, join } from "node:path"

import { OnyxApiError } from "../../sdk"
import { AGENTS, checkAgent } from "../../research/agent-check"
import { AGENT_CLIS } from "../../research/agents"
import { SKILLS } from "../../skills"
import { flags, type Command, type Context } from "../command"
import { envVar, type Io } from "../io"
import { readConfig, ROLES, target, writeConfig, type Role } from "../config"
import { CliError, EXIT, UsageError } from "../output"
import pkg from "../../../package.json"
import { ensureSite } from "../../research/site"
import { siteStatus, tool, where } from "../../site-runner"

import { auth } from "./auth"

/** Write the skills under dir (replacing an earlier version's): the skills' names. */
export function installSkills(dir: string): string[] {
  for (const [path, text] of Object.entries(SKILLS)) {
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    // a link left there (to a checkout since moved, say) is replaced, not written through
    rmSync(file, { force: true })
    writeFileSync(file, text)
  }
  return [...new Set(Object.keys(SKILLS).map((p) => p.split("/")[0]!))]
}

/**
 * Where each coding agent a run's agents can be reads skills: the user's own folder, or (project)
 * this repository's.
 */
export function skillDirs(io: Io, project: boolean): Record<string, string> {
  const home = envVar(io, "HOME") ?? homedir()
  const root = process.cwd()
  return project
    ? { claude: join(root, ".claude", "skills"), codex: join(root, ".agents", "skills") }
    : {
        claude: join(home, ".claude", "skills"),
        codex: join(envVar(io, "CODEX_HOME") ?? join(home, ".codex"), "skills"),
      }
}

async function signedIn(c: Context): Promise<string | null> {
  try {
    const me = await c.client().me()
    return `${me.actor?.name ?? "?"} in ${me.org.name}`
  } catch (e) {
    if (e instanceof CliError && e.exit === EXIT.auth) return null
    if (e instanceof OnyxApiError && e.status === 401) return null
    throw e
  }
}

/** What the installer calls each (scripts/install.sh). */
const ROLE_NAME: Record<Role, string> = {
  all: "research and experiments",
  research: "research only",
  site: "experiments only, for others (a shared site)",
}

const COL = 14
const GIT_FIX: Record<string, string> = {
  darwin: "xcode-select --install",
  linux: "sudo apt install git, or your distribution's",
}
const NOT_READY = (steps: { step: string; ok: boolean }[]) => {
  const todo = steps.filter((s) => !s.ok).map((s) => s.step)
  return `Not ready yet: ${todo.join(" and ")} ${todo.length > 1 ? "are" : "is"} marked todo above. Fix ${todo.length > 1 ? "them" : "it"}, then run: onyx setup`
}

/** This program's file: the installed binary, or (run from source) what's on the PATH. */
function self(): string {
  return basename(process.execPath).startsWith("onyx")
    ? process.execPath
    : (where("onyx") ?? "run from source")
}

export const setup: Command = {
  summary: "get this machine ready: say what it's for, check it, sign in, install the skills",
  usage: `onyx setup [--role all|research|site] [--project] [--url <url>]

One command for a new machine, safe to run again. --role says what the machine is for, and is
remembered (onyx status shows it); without it, the role it has, or all:
  all        research and its experiments on this machine. It becomes your own site at your
             first run (onyx research run brings it up), which takes only your own runs'
             experiments: nobody else's work lands on this machine
  research   research whose experiments run on other machines' sites. No site runner is
             installed; a run with an endpoint this machine runs itself still brings your own
             site up, as on all
  site       a site that runs experiments for others: git and onyx-site, nothing of research's
             (no coding agent, no sign-in, no skills). onyx site up brings it up
The role also decides the commands onyx offers here (onyx help): a site has onyx site and no
research commands; a research machine has the research commands, and of onyx site only its own
site's (up, down, status); all has both.

For all and research, it:
  1. checks git, and the coding agents a research run's agents can be sessions of (Claude Code,
     Codex CLI): installed, and signed in where its CLI can say. One ready is enough: a run uses
     the one its config names (agent);
  2. signs you in, as onyx login does, if you aren't;
  3. (all) brings this machine up as your own site, as onyx site up does, so it's in the app
     from the start;
  4. installs the package's skills, onyx and onyx-research-setup, where each agent that's
     installed reads them: ~/.claude/skills, ~/.codex/skills (or $CODEX_HOME/skills); --project:
     this folder's .claude/skills and .agents/skills instead. Another coding agent takes the same
     files.

Then ask your coding agent, in your project: "set up an Onyx research run for this repository".
--url is the server to sign in to, as for onyx login. A machine that runs experiments for others
needs none of this: onyx site up.`,
  async run(c) {
    const { values } = flags(c.argv, {
      project: { type: "boolean" },
      url: { type: "string" },
      role: { type: "string" },
    })
    if (values.role !== undefined && !ROLES.includes(values.role as Role))
      throw new UsageError(`--role: one of ${ROLES.join(", ")}`)
    const config = readConfig(c.configPath)
    const role: Role = (values.role as Role | undefined) ?? config.role ?? "all"
    if (config.role !== role) writeConfig(c.configPath, { ...config, role })
    const home = envVar(c.io, "HOME") ?? homedir()
    const short = (path: string) =>
      path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
    // the site runner's own file (python/site-runner: config.site_file)
    const siteFile = short(
      envVar(c.io, "ONYX_SITE_CONFIG") ?? join(home, ".config", "onyx-site", "site.toml")
    )
    const steps: { step: string; ok: boolean; detail: string }[] = []
    // a row of the checklist; `note`: more to say about it, under it
    const say = (step: string, ok: boolean, detail: string, notes: string[] = []) => {
      steps.push({ step, ok, detail: [detail, ...notes].join("; ") })
      if (!c.out.human) return
      c.out.line(`  ${ok ? "ok  " : "todo"}  ${step.padEnd(COL)}${detail}`)
      for (const n of notes) c.out.line(`${" ".repeat(8 + COL)}${n}`)
    }
    // what's on this machine and where, said once everything is checked
    const here: [string, string, string][] = []
    const summary = () => {
      const w = Math.max(...here.map((r) => r[1].length))
      c.out.line("")
      c.out.line("On this machine")
      c.out.line("")
      for (const [what, value, path] of here)
        c.out.line(`  ${what.padEnd(COL)}${value.padEnd(w)}  ${path}`.trimEnd())
    }

    if (c.out.human) {
      c.out.line(`Checking this machine, for ${ROLE_NAME[role]}`)
      c.out.line("")
    }
    here.push(["onyx", pkg.version, short(self())])

    const git = tool("git")
    say(
      "git",
      git !== null,
      git ?? `not found: install it (${GIT_FIX[platform()] ?? "git-scm.com"})`
    )
    if (role !== "research") {
      // every experiment runs on a site: this machine as its user's own (a run brings it up), or for others
      const siteRunner = tool("onyx-site")
      say(
        "site runner",
        siteRunner !== null,
        siteRunner ??
          "not found: uv tool install onyx-site (https://docs.astral.sh/uv/). It runs experiments on this machine"
      )
      if (siteRunner) here.push(["site runner", siteRunner, short(where("onyx-site") ?? "")])
    }
    if (role === "site") {
      // a site signs in by itself (onyx site up), and nothing of research's is asked of it
      const ready = steps.every((s) => s.ok)
      if (c.out.human) {
        here.push(["set up for", ROLE_NAME[role], short(c.configPath)])
        summary()
        c.out.line("")
        c.out.line(`  Settings you may want to change: what the site offers (its units, how many`)
        c.out.line(`  experiments at a time) is in ${siteFile}, made when it first`)
        c.out.line(`  comes up. After a change: onyx site up.`)
        c.out.line("")
        if (!ready) c.out.line(NOT_READY(steps))
        // the installer brings it up itself, right after this
        else if (!envVar(c.io, "ONYX_INSTALLER"))
          c.out.line(
            "Next: onyx site up. It starts the site, and an Onyx admin approves it once in the browser."
          )
      } else c.out.json({ ready, role, steps, skills: { dirs: [], names: [] } })
      return EXIT.ok
    }
    // the coding agents a run's agents can be sessions of, each checked as onyx research does
    const agents = Object.keys(AGENT_CLIS).map((a) => ({ a, ...checkAgent(a) }))
    const installed = agents.filter((x) => x.version !== null)
    const ready = installed.filter((x) => x.problem === null)
    const unready = installed.filter((x) => x.problem !== null).map((x) => x.problem!)
    // a CLI's version line may name it again ("2.1 (Claude Code)")
    const named = (x: (typeof agents)[number]) =>
      `${x.name} ${(x.version ?? "").replace(` (${x.name})`, "")}`.trim()
    if (ready.length)
      say(
        "coding agent",
        true,
        ready.map(named).join(", "),
        unready.map((p) => `(${p})`)
      )
    else if (unready.length)
      say("coding agent", false, unready[0]!, [
        ...unready.slice(1),
        ...(unready.length > 1 ? ["(one of them is enough)"] : []),
      ])
    else
      say("coding agent", false, "none installed. Install one and sign in to it:", [
        ...agents.map((x) => `${x.name}: ${AGENTS[x.a]?.install}`),
      ])

    // for each agent that's here, Claude Code's folder when none is
    const skillsAt = skillDirs(c.io, values.project ?? false)
    const dirs = (installed.length ? installed.map((x) => x.a) : ["claude"]).map(
      (a) => skillsAt[a]!
    )
    let names: string[] = []
    for (const d of dirs) names = installSkills(d)
    say("skills", true, `${names.length} installed for your coding agent`)
    here.push(["skills", `${names.length} (onyx, onyx-research-…)`, dirs.map(short).join(", ")])

    // last, since it's the one step that waits for you
    let who = await signedIn(c)
    if (!who && c.io.isTTY) {
      if (c.out.human) c.out.line("")
      await auth.login!.run({
        ...c,
        argv: [
          ...(values.url ? ["--url", values.url] : []),
          // the approval page then goes on to the org's sites, where this machine appears
          ...(role === "all" ? ["--site-follows"] : []),
        ],
      })
      who = await signedIn(c)
      steps.push({
        step: "signed in",
        ok: who !== null,
        detail: who ?? "not signed in: run onyx login",
      })
    } else say("signed in", who !== null, who ?? "not signed in: run onyx login")
    if (who) here.push(["signed in", who, short(c.configPath)])

    // this machine as your own site, up from the start: it's there in the app as soon as you're
    // signed in, and a research run finds it running (it would bring it up itself otherwise)
    if (role === "all" && who && tool("onyx-site") !== null) {
      try {
        const t = target(c.io, readConfig(c.configPath), c.profile)
        const mine = await ensureSite({ url: t.url, token: t.token }, () => {})
        const page = `${t.url.replace(/\/+$/, "")}/admin/sites`
        say("your site", true, `running, ${mine.slots} experiments at a time`, [page])
      } catch (e) {
        say("your site", false, (e as Error).message)
      }
    }
    here.push(["set up for", ROLE_NAME[role], short(c.configPath)])

    const ok = steps.every((s) => s.ok)
    if (c.out.human) {
      summary()
      if (role === "all") {
        const st = siteStatus()
        const running = st?.running === true && st.sync === "ok"
        const note = running
          ? [
              "This machine's site is running (onyx site status). It runs your own experiments and",
              "nobody else's.",
            ]
          : [
              "This machine's site isn't running yet. Once you're signed in, onyx setup (or your",
              "first research run) starts it: it runs your own experiments and nobody else's.",
            ]
        const settings = running
          ? [
              "Settings you may want to change: how many experiments it runs at a time. That's",
              `slots in ${siteFile}. The running site takes a change`,
              "up by itself.",
            ]
          : [
              "Settings you may want to change: the site runs 2 experiments at a time, to start",
              `with. That's slots in ${siteFile} (made when the site first`,
              "starts). The running site takes a change up by itself.",
            ]
        for (const l of ["", ...note, "", ...settings]) c.out.line(l && `  ${l}`)
      }
      c.out.line("")
      if (ok) {
        c.out.line("Ready. In your project, ask your coding agent:")
        c.out.line('  "set up an Onyx research run for this repository"')
      } else c.out.line(NOT_READY(steps))
    } else c.out.json({ ready: ok, role, steps, skills: { dir: dirs[0], dirs, names } })
    return who ? EXIT.ok : EXIT.auth
  },
}
