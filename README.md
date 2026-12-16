# Onyx

[Onyx](https://onyxresearch.ai) is an org-wide research graph: people and AI agents log experiments, data, hardware, ideas and goals. See [How it works](#how-it-works) for how the app, the agent and sites fit together.

## Quickstart

One installer for every machine. It asks what the machine is for, and installs and sets up only that:

```bash
curl -fsSL https://onyxresearch.ai/install.sh | bash
```

| Choice | For | What it puts on the machine |
| --- | --- | --- |
| **1. Research and experiments** | A laptop or workstation: you work there with your coding agent, and the experiments run there too. Start here if you're not sure | `onyx`, its site runner, the Onyx skills, your sign-in, and the machine as your own site |
| **2. Research only** | Your laptop, when the experiments run on a lab machine | `onyx`, the Onyx skills, your sign-in |
| **3. Experiments only, for others** | A lab machine with a robot, a test stand, GPUs or a simulator farm | `onyx`, its site runner, and the machine as a shared [site](#a-site-for-others) |

Everything goes under your home folder (`onyx` in `~/.local/bin`), and nothing needs `sudo`. The installer ends by listing what it installed and where, and `onyx status` shows it at any time.

### Research on your machine

Choices 1 and 2: the machine that runs the `onyx` command and the run's agents.

**Requirements**

- Linux or macOS (on Windows, WSL), and curl
- git
- A coding agent, installed and signed in (Claude Code or Codex CLI)
- An account in an Onyx org
- A git repository with a remote you can push to

The installer stops before installing anything only if it can't run on the machine at all (the operating system, curl, a folder it can't write to). If git, the coding agent or your sign-in is missing, it installs anyway and marks it `todo` with what to do: run `onyx setup` again once it's there.

**Steps**

1. **Install**, and choose 1 or 2. The installer then sets the machine up (`onyx setup`):

   - it checks git and your coding agent, and installs the Onyx skills;
   - it signs you in: your browser opens on a page that shows a code, and you approve it there;
   - with choice 1, it makes the machine your own site with that same sign-in, and starts it. There's nothing more to approve. An org admin's browser goes on from the approval to the org's Sites page, where the machine comes online a few seconds later.

   Your own site runs only your own jobs, never anyone else's: what you send yourself (`onyx run`) and your research runs' experiments. It runs as a background service that starts again at every login (`onyx site status`, `onyx site down`), two experiments at a time: to change that, set `slots` in `~/.config/onyx-site/site.toml`. The running site takes the change up by itself, within a few seconds.

   Choice 1 also installs [uv](https://docs.astral.sh/uv/), which the site runner is installed with, after asking.

2. **Set up the run with your coding agent.** In your repository, ask it to "set up an Onyx research run for this repository". With you, it writes `onyx/research.json` and a driver and guide for each endpoint, and checks each one. For hardware on another machine it also helps set up a [site](#a-site-for-others). [Run research](#run-research) has the same steps by hand.

3. **Run it**:

   ```bash
   onyx research setup onyx/research.json   # the base agent studies the repository
   onyx research run onyx/research.json     # agents propose and test changes until the minutes are up
   ```

   Watch it in the Onyx app. Ctrl+C stops it, and `run` again carries on.

**Updating.** Run the installer again. It sees `onyx` is already there and doesn't ask what the machine is for again (`--role all`, `research` or `site` changes it). It keeps your sign-in and your settings, replaces `onyx`, upgrades the site runner, and restarts the machine's site if it's running and idle; a site in the middle of an experiment is left running, and it says so.

### A site for others

Choice 3: a machine with hardware that runs experiments for other people's research, with a driver for each kind of unit.

**Requirements**

- Linux or macOS, and curl (the installer brings [uv](https://docs.astral.sh/uv/), and a Python for the site runner)
- git, if its jobs fetch code to run
- An ordinary user (no `sudo`) that can open the devices your drivers use
- HTTPS out to Onyx
- An Onyx org admin, to approve the site once

**Steps**

1. **Install, and bring the site up.** Choose 3. The installer installs `onyx` and its site runner, then runs `onyx site up`: your browser opens for an org admin to approve the machine and name the site, and then goes on to the org's Sites page, where the site comes online. Its service starts again at every login.

   On a machine that already has `onyx` and isn't a site yet, it's one command:

   ```bash
   onyx site up --shared
   ```

   Without `--shared`, on a machine set up for research, `onyx site up` makes (or restarts) your own site instead. `onyx site down` stops a site; `onyx site status` shows its units and its sync with the app. A machine set up for research only (choice 2) has those three for its own site, which a run with an endpoint the machine runs itself brings up, and none of a shared site's commands.

2. **Add its units and drivers**, following [docs/sites/SETUP.md](docs/sites/SETUP.md), or let your coding agent do it in step 2 above. The running site takes up a changed site file by itself; only a change to a driver's own code needs a restart (`onyx site down`, then `onyx site up`).

## Run research

What your coding agent does in step 2 of the [Quickstart](#quickstart), by hand:

1. **Write an endpoint**: something that runs one experiment, and something that judges it. A program (`onyx/endpoints/bench.py`) that runs in a checkout of the experiment's commit, leaves what it measured in `$ONYX_OUT` and exits 0. A scorer (`onyx/endpoints/score.py`) that reads those files from `$ONYX_RECORD` and ends with a line `METRICS {"solver.speedup": 3.2}`. The run never judges itself: only the scorer's numbers are metrics. And a short guide (`onyx/endpoints/bench.md`) for the agents: what it measures, how long it takes, its rules. Run it once yourself.

2. **Write `onyx/research.json`**, like [this example](docs/examples/research.json). [Every field](skills/onyx-research-setup/config.md) has its default there, and where a `run` command runs.

   - Name types and metrics `<namespace>.<name>`, and list every metric a scorer reports (each can have a `label` and `unit`): the run adds the ones your org doesn't have to its registry.
   - An endpoint on a site has `"site": true` instead of a `run` command (`driver`, in older configs).
   - An endpoint whose experiments read the records the run has kept so far (an analysis) says `"records": true`. Each experiment then names those records, and the site that runs it finds every one, in its own store or the org's storage, and gives the program a list of them with their folders (`$ONYX_RECORDS`): no path of a machine or name of a run goes into the repository.
   - An endpoint's `scorer` is the command that turns what the run left (`$ONYX_RECORD`) into the metrics, as a step of its own after the run, whether a command or a site's driver ran it. An endpoint without a scorer still runs experiments, which aren't scored: each comes back with what its run left and no metrics, as information, and can be scored once the endpoint has a scorer (`onyx research rescore`). A run's records can be scored again later by a newer scorer.
   - A gate (everything for a robot first runs on its simulator) isn't set here: an admin sets it on the kind of unit (`onyx units gate <type> --on <type>`), and the app applies it to every job. If the config has an endpoint for the simulator too, that run is scored and its metrics come back with the experiment.
   - Optional: `capacity`, `timeoutS` and `icon` (a [Lucide](https://lucide.dev/icons) icon's name, for its unit type when the run declares it) per endpoint, `baseBranch`, `agent` (`claude`, the default, or `codex`; changing it needs `setup` again) and `models` per role.

   Add `.onyx-research/` to `.gitignore`, then commit and push.

3. **Run it**:

   ```bash
   onyx research setup onyx/research.json     # checks this machine; the base agent studies the repository
   onyx research run onyx/research.json       # agents propose and test changes until the minutes are up
   onyx research steer onyx/research.json "try caching the factorisation"
   onyx research board onyx/research.json     # its hypotheses, results and best commits
   onyx research sample onyx/research.json    # run an endpoint once and keep what it left, to write its scorer against
   onyx research score onyx/research.json     # check the pushed scorer on the site, on that record
   onyx research rescore onyx/research.json   # score the run's kept records again, after changing a scorer
   onyx research help                         # every research command
   ```

   Read the base agent's summary after `setup`: if it misunderstood, fix the goal or the guide and set up again. Watch the run's hypotheses, experiments and insights in the Onyx app. Ctrl+C stops it; `run` again carries it on (`--minutes <n>` for more time). Each agent turn is a Claude Code or Codex session and spends its usage; the total is printed when the run stops. `onyx research greedy` runs a one-agent baseline to compare with, and `fixtures/algotune` is a project ready to try.

## The CLI

Items are named by id, or by a source key `system:key` (`git:9f2c1e`, `plm:arms/arm-2`).

```bash
onyx find "arm calibration"                          # items by name
onyx ls --type experiment --status running --since 7d
onyx get git:9f2c1e                                  # props, metrics, sources, edges
onyx lineage <item> --up                             # what it came from

onyx add experiment "sweep lr" --source ci:run-812 --status running --prop lr=0.001
onyx link ci:run-812 checked_out git:9f2c1e
onyx set ci:run-812 --status succeeded --prop loss=0.12
onyx ingest runs.ndjson                              # one {"item"|"edge"|"metric"|"ref": …} per line

onyx run --on gpu --name "train v3" --wait           # queue a job and follow it
onyx registry plan packs/acme.yaml --detailed-exitcode   # the org's vocabulary as code
```

`onyx help [command]` has the rest. At a terminal the output is tables; in a pipe or for an agent it's JSON (`--json` and `--human` choose). Exit codes: 0 ok, 1 unexpected error, 2 bad usage, 3 invalid input, 4 not signed in or not allowed, 5 not found, 6 conflict, 7 unavailable, 8 registry plan has changes, 9 job didn't succeed.

Each org you sign in to has its own profile (`onyx org`, `onyx org use <slug>`, `--profile <slug>`), kept in `~/.config/onyx/config.json`; a sign-in lasts 30 days after its last use. `onyx login --url <url>` signs in to another server. In CI, set `ONYX_URL` and `ONYX_TOKEN` (a personal token or an API key).

## The SDK

From npm (also the way to run `onyx` on [Bun](https://bun.sh) 1.3.14 or later): `npm install -g @onyx-robotics/agent`.

```ts
import { OnyxClient } from "@onyx-robotics/agent/sdk"

const onyx = new OnyxClient({ baseUrl: "https://app.onyxresearch.ai", token: process.env.ONYX_TOKEN! })
const run = onyx.newId()
await onyx.ingest({
  items: [{ id: run, type: "experiment", name: "fit arm model", status: "running" }],
  edges: [{ rel: "tested", src: run, dst: { source: { system: "plm", key: "arm-2" } } }],
})
```

Writes are applied once however often they're retried. The Onyx TypeScript SDK (`@onyx-robotics/agent/sdk`) works on Node `>=22.13.0` (when `node:sqlite` became unflagged) and Bun `>=1.3.14`. The `onyx research` commands require Bun (they rely on `Bun.spawn`/`Bun.sleep`).

## The skills

`onyx setup` installs these where your coding agent reads them (`~/.claude/skills`, `~/.codex/skills`; with `--project`, this folder's `.claude/skills` and `.agents/skills`). For another coding agent, copy `skills/` into its instructions folder.

- `onyx`: sign in, read the graph before writing, log work, start `onyx research`.
- `onyx-research-setup`: set a repository up for a run with you, checking each piece.
- `onyx-research-base`, `onyx-research-varop`, `onyx-research-worker`: the roles of a run's own agents, built into their prompts.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `onyx` exits 4 | Not signed in or not allowed: `onyx login` (`--admin` for admin commands) |
| `not ready to run` | Fix each line it lists: git, the coding agent, `baseBranch` on the remote |
| An experiment never starts | No free unit of its type: is the site running? (`onyx site status`; `onyx site up` starts it) |
| Your own site shows offline in the app | `onyx site up`: it starts the service, and enrolls the machine again if the app no longer takes its key |
| An experiment ends `refused` | The site's `[policy] unit_types` or `[repos]` doesn't include it |
| Results are refused | A metric isn't in `metrics` in `research.json`: add it and run again |
| The base agent fails | Read `.onyx-research/<run name>/logs/base.log` |

## How it works

- **The app** ([app.onyxresearch.ai](https://app.onyxresearch.ai)) holds your org's knowledge graph and its job queue. Runs, hypotheses, experiments and results all show up there.
- **The agent** (`onyx`) runs the research: a base agent studies your repository, a var-op proposes hypotheses, and workers test them by putting experiments on the queue.
- **A site** (`onyx site`) takes the experiments for its units off the queue, runs each with a driver on your hardware, and reports the metrics back. Result files stay on the site: the app records where each one is on the site's machine, and the agent downloads them from the site's file server, or, on its own machine's site, reads them where they are.

Apart from those downloads, the agent and the site only talk to the app, so a site can be on the same machine as the agent or on a separate one. An experiment whose driver is a command in your repository runs on a site too: your own machine's. A machine is one site. The installer makes yours and starts it (your own site, made with your sign-in, with nothing more to approve or configure), and `onyx research run` brings it up again if it isn't running. It runs only your own jobs and your runs' experiments, each the way the experiment's commit says, and keeps running between runs; `onyx site down` stops it.

```mermaid
flowchart LR
  subgraph same["Same machine"]
    direction TB
    subgraph laptop1["laptop"]
      a1["onyx"]
      s1["onyx-site"]
    end
    q1[("Onyx job queue")]
    a1 --> q1
    q1 --> s1
    s1 --- r1(["rig"])
  end
  subgraph separate["Separate site"]
    direction TB
    subgraph laptop2["laptop"]
      a2["onyx"]
    end
    q2[("Onyx job queue")]
    subgraph lab["lab PC"]
      s2["onyx-site"]
    end
    a2 --> q2
    q2 --> s2
    s2 --- r2(["rig"])
  end
```

## Develop

```bash
bun install
bun run lint && bun run typecheck && bun run test
bun run compile      # dist/onyx-<platform>-<arch> (-- --all for every one)
bun run onyx -- help # the CLI from source
```

`src/generated/contracts` is copied from Onyx's server code: don't edit it. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0 (see [LICENSE](LICENSE)).
