# Onyx

[Onyx](https://onyxresearch.ai) is an org-wide research graph: people and AI agents log experiments, data, hardware, ideas and goals, and see what came from what. This package is the part of Onyx that runs on your machine:

- **`onyx`**, the command line: sign in, read and write the graph, queue jobs.
- **`onyx research`**: agents improve your code against your metrics, running experiments in parallel and recording what they learn in the graph.
- **The SDK** (`@onyx-robotics/agent/sdk`), for scripts and integrations.
- **Skills** that teach a coding agent (Claude Code or Codex CLI) to use `onyx` and set a repository up for a research run.

## Quickstart

There are two installs, each with its own requirements, and neither needs the other: the **agent** (`onyx`) on the machine that runs the research, and a **site** (`onyx-site`) on a machine with hardware, only for experiments on hardware or another machine. One machine can have both.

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

### Agent

Your laptop or a server. It runs the `onyx` command and the run's agents.

**Requirements**

- Linux or macOS (on Windows, WSL)
- git and curl
- A coding agent, installed and signed in (Claude Code or Codex CLI)
- An account in an Onyx org
- A git repository with a remote you can push to

**Steps**

1. **Install** the `onyx` command into `~/.local/bin` (run it again to update):

   ```bash
   curl -fsSL https://onyxresearch.ai/install.sh | bash
   ```

2. **Set up this machine**: checks git and your coding agent, signs you in, and installs the Onyx skills:

   ```bash
   onyx setup
   ```

3. **Set up the run with your coding agent.** In your repository, ask it to "set up an Onyx research run for this repository". With you, it writes `onyx/research.json` and a driver and guide for each endpoint, and checks each one. For hardware it also helps set up a [site](#site). [Run research](#run-research) has the same steps by hand.

4. **Run it**:

   ```bash
   onyx research setup onyx/research.json   # the base agent studies the repository
   onyx research run onyx/research.json     # agents propose and test changes until the minutes are up
   ```

   Watch it in the Onyx app. Ctrl+C stops it, and `run` again carries on.

### Site

The machine with the hardware: the agent's own machine, or a lab PC next to the rig. It runs a run's experiments with a driver for each kind of unit, and needs no `onyx`, Bun or Node.

**Requirements**

- Linux or macOS
- Python 3.12 or later, and [uv](https://docs.astral.sh/uv/) (or pip)
- An ordinary user (no `sudo`) that can open the devices your drivers use
- HTTPS out to Onyx
- An Onyx org admin, to approve the site's enrolment

**Steps**

1. **Install** `onyx-site` from PyPI (`uv tool upgrade onyx-site` updates it):

   ```bash
   uv tool install onyx-site   # or: pip install --user onyx-site
   ```

2. **Set it up**: write the site file, enrol, keep it running and add your drivers, following [docs/sites/SETUP.md](docs/sites/SETUP.md), or let your coding agent do it in step 3 above.

## Run research

What your coding agent does in step 3 of the [Quickstart](#quickstart), by hand:

1. **Write an endpoint**: something that runs one experiment and reports its metrics. A driver (`onyx/endpoints/bench.py`) that runs in a checkout of the experiment's commit, ends with a line `METRICS {"solver.speedup": 3.2}` and exits 0, and a short guide (`onyx/endpoints/bench.md`) for the agents: what it measures, how long it takes, its rules. Run it once yourself.

2. **Write `onyx/research.json`**:

   ```json
   {
     "name": "solver speed",
     "goal": "Make solver.py as fast as possible while staying valid on every instance.",
     "remote": "git@github.com:you/project.git",
     "editable": ["solver.py"],
     "metrics": [
       { "key": "solver.speedup", "better": "higher" },
       { "key": "solver.valid_fraction", "better": "higher" }
     ],
     "endpoints": [
       {
         "type": "solver.bench",
         "label": "solver.py on 100 instances, timed against the reference",
         "guide": "onyx/endpoints/bench.md",
         "driver": "python onyx/endpoints/bench.py"
       }
     ],
     "workers": 2,
     "minutes": 30
   }
   ```

   - Name types and metrics `<namespace>.<name>`, and list every metric an endpoint reports (each can have a `label` and `unit`): the run adds the ones your org doesn't have to its registry.
   - An endpoint on a site has `"site": true` instead of a `driver`.
   - Optional: `capacity` and `timeoutS` per endpoint, `baseBranch`, `experimentsPerTask`, `agent` (`claude`, the default, or `codex`; changing it needs `setup` again) and `models` per role.

   Add `.onyx-research/` to `.gitignore`, then commit and push.

3. **Run it**:

   ```bash
   onyx research setup onyx/research.json     # checks this machine; the base agent studies the repository
   onyx research run onyx/research.json       # agents propose and test changes until the minutes are up
   onyx research steer onyx/research.json "try caching the factorisation"
   onyx research help                         # every research command
   ```

   Read the base agent's summary after `setup`: if it misunderstood, fix the goal or the guide and set up again. Watch the run's hypotheses, experiments and insights in the Onyx app. Ctrl+C stops it; `run` again carries it on (`--minutes <n>` for more time). Each agent turn is a Claude Code or Codex session and spends its usage; the total is printed when the run stops. `onyx research greedy` runs a one-agent baseline to compare with, and `fixtures/algotune` is a project ready to try.

| What you see | What to do |
| --- | --- |
| `onyx` exits 4 | Not signed in or not allowed: `onyx login` (`--admin` for admin commands) |
| `not ready to run` | Fix each line it lists: git, the coding agent, `baseBranch` on the remote |
| An experiment never starts | No free unit of its type: is the site running? (`onyx-site status`) |
| An experiment ends `refused` | The site's `[policy] unit_types` or `[repos]` doesn't include it |
| Results are refused | A metric isn't in `metrics` in `research.json`: add it and run again |
| The base agent fails | Read `.onyx-research/<run name>/logs/base.log` |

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

Writes are applied once however often they're retried. The SDK runs in Bun and in Node 22 or later.

## The skills

`onyx setup` installs these where your coding agent reads them (`~/.claude/skills`, `~/.codex/skills`; with `--project`, this folder's `.claude/skills` and `.agents/skills`). For another coding agent, copy `skills/` into its instructions folder.

- `onyx`: sign in, read the graph before writing, log work, start `onyx research`.
- `onyx-research-setup`: set a repository up for a run with you, checking each piece.
- `onyx-research-base`, `onyx-research-varop`, `onyx-research-worker`: the roles of a run's own agents, built into their prompts.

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
