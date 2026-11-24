# @onyx-robotics/agent

[Onyx](https://onyxresearch.ai) is an org-wide research graph: people and AI agents log experiments, data, hardware, ideas and goals, and see what came from what. This package is the part of Onyx that runs on your machine:

- **`onyx`**, the command line: sign in, read and write the graph, queue jobs.
- **`onyx research`**: agents improve your code against your metrics, running experiments in parallel and recording what they learn in the graph.
- **The SDK** (`@onyx-robotics/agent/sdk`), for scripts and integrations.
- **Skills** that teach a coding agent (Claude Code or Codex CLI) to use `onyx` and set a repository up for a research run.

## Install

There are two installs. The **agent** (`onyx`) goes on the machine that runs the research. A **site** (`onyx-site`) is only needed when experiments run on hardware or on another machine. Neither needs the other, and one machine can have both.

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

`onyx` puts each experiment on your org's queue; `onyx-site` takes the ones for its units off it, runs them and reports back. Neither machine has to reach the other, except that the run downloads an experiment's result files from the site's file server (`public_url`). An experiment that needs no hardware doesn't need a site at all: `onyx` runs its driver itself (see [Run research](#run-research)).

### Agent

On your laptop or a server. You need Linux or macOS (on Windows, WSL), git, a signed-in [Claude Code](https://claude.com/claude-code) or [Codex CLI](https://github.com/openai/codex), an account in an Onyx org, and a git repository with a remote you can push to.

```bash
curl -fsSL https://onyxresearch.ai/install.sh | bash
onyx setup     # checks git and your coding agent, signs you in, installs the skills
```

The installer puts a standalone binary (no Bun or Node needed) in `~/.local/bin`, checked against the release's `SHA256SUMS`; run it again to update. `ONYX_INSTALL_DIR` picks another folder and `ONYX_VERSION=v<version>` another release, or download one from the [releases](https://github.com/onyx-robotics/onyx-agent/releases) yourself. `onyx setup` is safe to run again: it marks anything missing as `todo`, and after an upgrade it refreshes the skills.

From npm, for the SDK, or to run `onyx` on [Bun](https://bun.sh) 1.3.14 or later: `npm install -g @onyx-robotics/agent` (or `bun add -g @onyx-robotics/agent`).

### Site

On the machine with the hardware: the agent's own machine, or a lab PC next to the rig. You need Linux or macOS, Python 3.12 or later with [uv](https://docs.astral.sh/uv/) (or pip), an ordinary user that can open the devices, HTTPS out to Onyx, and an org admin to approve the site.

```bash
uv tool install onyx-site                              # or: pip install --user onyx-site
onyx-site init --server https://app.onyxresearch.ai    # writes ~/.config/onyx-site/site.toml
```

Then describe your units in the site file. For an experiment that's a program in your repository, the shipped `local_program` driver runs it from the experiment's commit:

```toml
[files]
bind = "0.0.0.0:7443"
public_url = "https://bench.example.com:7443"   # reachable from the agent's machine
# on the agent's own machine: bind = "127.0.0.1:7443", public_url = "http://localhost:7443", insecure_http = true

[policy]
unit_types = ["solver.bench"]

[repos.solver]
url = "git@github.com:you/project.git"          # the run's remote, exactly as in research.json
ssh_key = "keys/solver_ro"                       # a read-only deploy key

[drivers.bench]
ref = "onyx_site.drivers.local_program:LocalProgram"
instances = [{ id = "bench-1" }]
[drivers.bench.config]
unit_type = "solver.bench"
command = ["python3", "onyx/endpoints/bench.py"]

[unit_types."solver.bench"]
driver = "bench"
fidelity = "hardware"                            # or "sim"
```

The program writes its metrics to `$ONYX_OUT/metrics.json`, and everything else in `$ONYX_OUT` is kept as the experiment's files. Hardware that needs a long-lived connection gets a driver of its own ([docs/sites/DRIVERS.md](docs/sites/DRIVERS.md)).

```bash
onyx-site enrol    # an org admin approves the code it prints
onyx-site run      # keep it running as a service
```

[docs/sites/SETUP.md](docs/sites/SETUP.md) has every step: the deploy key, TLS, running as a service, and writing and checking a driver. Your coding agent can also do this with you while it sets up the run.

## Run research

The quickest way: in your repository, ask your coding agent to "set up an Onyx research run for this repository". With you, it writes the files below and checks each one. By hand:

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
