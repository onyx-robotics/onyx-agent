---
name: onyx-research-setup
description: Set a repository up for an Onyx research run (onyx research), with the user - the goal and metrics, endpoint drivers and guides, onyx/research.json, and sites for hardware or other machines - then check every piece before the run. Use when the user asks to set up, prepare or configure an Onyx research or autoresearch run, add an endpoint or a site to one, or asks how to start with onyx research.
---

# Setting a repository up for an Onyx research run

A run needs, in the repository: `onyx/research.json`, a driver and a guide for each endpoint, and names for the endpoints' types and the metrics, which the run adds to the org's registry. You write them with the user, check each one works, and hand over `onyx research setup` and `run`. `config.md`, beside this file, has every field of the config and how a `run` command is run. Use the `onyx` skill for the CLI itself.

Work in this order. Don't write files before step 2's answers, and don't start a run: that's the user's call (step 8).

## The tools you have

Each proves one layer. Use the cheapest one that answers your question, and go up only when it passes.

| To check | Run | What you get back |
| --- | --- | --- |
| A driver, from its folder | `onyx site driver health`, `onyx site driver try [short\|long] --keep <dir>` (the `onyx-driver` skill) | health in seconds; one job's log, outcome and record, with nothing queued |
| An endpoint's `run` command here | the command itself, in a clean checkout, with `ONYX_OUT=<dir>` | its log and what it left |
| One real experiment, through the queue and the site | `onyx research sample <config> --endpoint <type>` | the run's outcome and log, and its record downloaded to a folder: what a scorer is written against |
| A scorer, quickly | `ONYX_RECORD=<the sample's folder> <the scorer command>` | its `METRICS` line, in seconds |
| A scorer, as a run will use it | `onyx research score <config> --endpoint <type>` | a real scoring job on the site, from what's pushed: its log, and which metrics were declared, undeclared or missing |
| Old records against a new scorer | `onyx research rescore <config>` | the records scored again |
| Any one job on a site | `onyx run --on <type> --prop ... --wait`, then `onyx jobs get <id>` and `onyx get <id>` | how it ended (outcome, failure, reason), and its record's props (`driver_version`: the driver's commit); its files are on the site, in `<state>/files/<job>/<attempt>/` |
| A site | `onyx site status`, `onyx site driver list`, `onyx site repo list` | its units and their state, its drivers and their commits, the repositories it runs jobs from |
| The names | `onyx research vocabulary <config>`, `onyx registry show` | what the org has, and what the run would add |

Installing or updating a driver, adding a repository to a site, and starting a run are the user's: give them the command.

## 1. Check what's there

- `onyx whoami`: signed in, and to the right org. Exit 4: the user runs `onyx login` themselves (in Claude Code, `! onyx login`). Never handle a token.
- `claude --version` or `codex --version`, and `git remote -v`: the run's agents are sessions of Claude Code or Codex CLI, whichever the config's `agent` names (`claude`, the default, or `codex`), even when you, setting it up, are another coding agent. Ask the user which, when both are signed in. Workers push branches to a remote, which must exist and be pushable. A bare repository (`git init --bare`) is fine for a first try on one machine.
- Linux or macOS (WSL on Windows).
- `onyx/research.json` already there: read it and its endpoints' guides, and change only what the user asks.
- `onyx registry show types` (the ones whose `parent` is `research_endpoint`, or a subtype of it) and `onyx registry show props` (those with `metric: true`): endpoint types and metrics the org already has. Reuse them when they fit rather than inventing near-duplicates.

## 2. Ask the user

Ask what you can't read from the code, in one go:

- **The goal**: what to improve, what must stay true (validity, limits, safety), and what an agent wouldn't know (what's been tried, where hardware is, what breaks it).
- **The metrics**, each with its direction, and which matters most.
- **What agents may edit**: the method's files. The measurement (the config's `measurement` paths, `onyx/endpoints` by default) changes only in a measurement hypothesis, which the var-op proposes.
- **Where experiments run**: this machine (a benchmark, a simulator), or hardware or another machine (a site, step 6). How long one takes, and how many can run at once.
- **The budget**: workers and minutes. A run spends the user's coding-agent usage, mostly in workers' turns; say so.

## 3. The vocabulary (names)

Name each endpoint type and each metric `<namespace>.<name>`, one namespace for the project (a built-in metric like `score` as it is). There's no pack to write or load: the run adds the config's types and metrics to the org's registry when it starts, only those the org doesn't have, and never changes one that's there.

- Every metric the scorers report goes in the config's `metrics`, with its direction, or a result is refused. Give it a `label` and a `unit` where the key doesn't say them.
- A key the org already has keeps its meaning: check `onyx registry` for one the project means to reuse, and pick a new name if it means something else.

## 4. Endpoints this machine runs

Their commands run as jobs on this machine's own site, in a fresh checkout, with the service's `PATH` and not your shell's: read "Where a `run` command runs" in `config.md` before you write one.

For each, write in `onyx/endpoints/`:

- **The run** (`run` in the config; `driver` is its older name): a command, run in a checkout of an experiment's commit, from the repository's root, with the worker's packet path appended if it named one. It prints its log, writes what it measured to `$ONYX_OUT` (raw: times, counts, traces, not conclusions) and exits 0. A failure says why in its last lines. It judges nothing: no number it prints is a metric. Keep it honest: measure the way the user does, time against a reference where speed matters, check validity.
- **The scorer** (`scorer` in the config): a second command, run after the run as a job of its own, in a checkout of the commit the measurement is taken from. It reads what the run left from `$ONYX_RECORD` and ends with one line `METRICS {json}`, keys from the config's `metrics`; exit 0. It's the only thing that gives an experiment metrics, whether a command here or a driver on a site ran it (a driver returns a record, declares nothing about scoring and judges nothing), and a run's records can be scored again by a newer scorer. Write and test it as "Writing and testing a scorer" below says, then say in the endpoint's guide what the record holds, since workers read it too.
- **An endpoint without a scorer** is allowed: its experiments aren't scored. Each comes back with what its run left and no metrics, as information, the run's agents are told so, and `onyx research rescore` scores those records once the endpoint has a scorer. Every endpoint starts this way (the first sample comes before the scorer). Leave one that way for good only when the user wants its experiments as information: ask.
- **A gate isn't yours to set here.** Whether experiments on a system first have to run somewhere else (a simulator before hardware) is the org's rule: an admin sets it on the kind of unit (`onyx units gate`), and the app applies it to every job sent there. `onyx research` tells the run's agents which endpoints are gated. If the config also has an endpoint for the simulator, the run there is scored by that endpoint's scorer and its metrics come back with each experiment, so give the simulator an endpoint when its numbers are worth having.
- **The guide** (`<name>.md`, about ten lines): the packet (usually the commit itself), what it measures and how, what's in the log, how long one takes, its rules. Workers read it before every experiment.
- **An endpoint that reads the run's records** (an analysis of what earlier experiments left, with no robot): say so on it in the config, `"records": true`. Each of its experiments then names the run's kept records by job, and the site that runs it finds every one before the program starts, in its own store or, failing that, in the org's storage. The program reads the file `$ONYX_RECORDS` names: `{"records": [{"job", "attempt", "dir"}, ...]}`, oldest first, `dir` the record's folder. A record that is nowhere is still listed, with `"dir": null` and `"missing"`; `records_left_out` is there when the run has kept more than one experiment can name (the oldest are left out); and an experiment for which none can be had fails before it starts. So have the program print how many it was given and how many were missing, first thing. Never write a path of this machine, or a run's name, into anything under `onyx/endpoints`: a run renamed or begun again would read another run's records, and nothing would say so.
- **A CPU endpoint**: offer one for processes that need no hardware, so workers have somewhere to run any program longer than about a minute. Workers send those as experiments too, and a turn spent running a process locally holds a worker slot.

## 5. The config

Write `onyx/research.json` (every field, with its default: `config.md`). Then:

- `remote`: the URL every endpoint fetches from, exactly; workers push there. Stop a run before changing it: the run takes up the new one when it's started again.
- `capacity`: what the endpoint really runs at once (1 for a single rig). `timeoutS`: the time limit per experiment the run starts with, a hard cutoff sent with each experiment to the driver (`time_limit_s` in its params); the user can change it during a run (`onyx research limit`).
- `workers`: about the endpoints' total capacity, since a waiting worker frees its slot; fewer if experiments are slow.
- Set `agent` to `codex` if the run's agents are to be Codex CLI sessions (leave it out for Claude Code). Leave `models` to their defaults unless the user asks.
- Add `.onyx-research/` to `.gitignore`.

## 6. Sites: hardware and other machines

A site is a machine brought up with `onyx site up`, which takes jobs for its units from the org's queue. An endpoint it runs has `"site": true` and no `run` in the config; its `scorer` is in the config like any other endpoint's. Its setup is on that machine, partly by hand (installing, approving): tell the user what to do there, and write what you can.

- **First, check whether the machine already is a site.** Run `onyx site status` there, and ask the user. A machine has one site, enrolled once, whatever runs on it: if it already is one, never enroll it again. Add the endpoint to that site instead: its driver, installed by the user (`onyx site driver install`, which brings its units); its type in the site file's `[policy] unit_types`, if the file has that list; and the repository if it's a new one (`onyx site repo add <url>`, the user's to run). Then check the new unit in `onyx site status`. Enrolling again makes a second site for the same machine, with a second key that replaces the first on disk.
- **Bring it up**, only a machine that isn't a site yet: `onyx site up` on that machine, as the user that runs it. One command: it installs the site runner, writes the site file, prints a link and a code an admin approves (in the browser), starts the site's service and keeps it running across logins. A driver's libraries go into the site runner's Python: `uv tool install --force --with <package> onyx-site`.
- **The run's repository**: the site runs jobs only from a repository a person added to it. The user runs `onyx site repo add <the run's remote, character for character>` on the site (`--key <file>` for a private one). Never run it for them, and never pass `--yes`. `onyx site repo list` shows what's there.
- **The site file**: `[policy] unit_types`, if set, lists the endpoint types; `[files] public_url` is reachable from the machine the run is on (it downloads experiments' files from there).
- **Read access, the site's own**: the site fetches each commit itself, with a read-only deploy key made on its machine (given to `onyx site repo add --key`), added to the repository without write access (`gh repo deploy-key add <key>.pub -R <repo>`), and GitHub's host key in the site user's `known_hosts`, taken from `gh api meta` (the site fetches with `StrictHostKeyChecking=yes`). onyx-site's setup guide, "Giving the site read access to a private repository", has the steps. Never route around it: no path mappings to a local copy, no shared folders, no key that can push. A site that can't fetch the run's remote can't run its experiments, and that's what to fix.
- **A program in the repository** (most experiments): the shipped `onyx_site.drivers.local_program:LocalProgram` driver runs a `command` in the experiment's commit. It reports metrics from `$ONYX_OUT/metrics.json`, not a `METRICS` line, and keeps everything in `$ONYX_OUT`; the job's props (the packet included) are in `$ONYX_PARAMS`. Write the endpoint's program to that contract.
- **Hardware with a long-lived connection** (a robot's server, a serial bus): a driver of its own, written in the system's repository and never in the one the run changes: the `onyx-driver` skill (https://github.com/onyx-robotics/onyx-agent/blob/main/docs/sites/DRIVERS.md). The user commits it and installs it on the site (`onyx site driver install`). Put the hardware's limits in the goal and the guide: joint ranges, currents, what tripped it before, what a person must do to recover it.
- **A gate, when a run on the hardware is costly or can break something.** It's set by an admin, and only when the user asks: `onyx units gate <hardware type> --on <simulator type> --description "..."`, lifted with `--off`. From then on every job for the hardware, from anyone, first runs on the simulator, and goes no further if that run fails. What fails it is the simulator's driver or something under it, stopping the job at the first limit exceeded: a gate is only worth what the simulator watches, so check with the user that it watches the hardware's limits before setting one. It's optional.
- **After a change to the site file**: nothing to run. The running site takes it up within a few seconds, and `onyx site status` shows its units. A change to an installed driver is different: the user commits it (and pushes it), then runs `onyx site driver update` on the site, which switches to it and goes back if it isn't healthy.

## Writing and testing a scorer

A scorer is written against a real record, never from the guide alone, and tested twice: by you, where it's fast, then through the app, the way a run will use it.

1. **Get a record.** With the endpoint in the config, its `run` (or its site's driver) working and pushed, and no `scorer` yet: `onyx research sample onyx/research.json --endpoint <type>`. It queues one run of the endpoint at the base branch as the remote has it, with no scoring, waits, and prints the folder it kept (the sample record) and the files in it. This already tests the endpoint through the app: the job was queued, a site took it, fetched the commit and ran it. If it fails, the reason and the log are printed: fix that first.
2. **Read the record:** file names, columns, units. `_onyx/run.json` says how the run went (how long it took, its conditions, and `numbers`, whatever the driver reported): information the scorer may use, never metrics by themselves.
3. **Write the scorer and run it yourself** on that folder, as often as it takes: `ONYX_RECORD=<the folder> <the scorer command>`, from the repository's root, until its last line is `METRICS` with every declared metric. That takes seconds, commits nothing and queues nothing.
4. **Name it and push it:** add `"scorer": "<the command>"` to the endpoint in the config, commit, and push to the base branch. A scoring job takes the scorer from the remote, so one that isn't pushed isn't the one that runs.
5. **Test it through the app:** `onyx research score onyx/research.json --endpoint <type>` queues a real scoring job for the sample's record. It runs on the site that holds the record, on its compute, from the base branch as pushed, and the command prints its log and which metrics it reported: declared, not declared, and missing. It says when your working copy differs from what was pushed. This catches what running it yourself can't: a file that isn't committed, something the site's machine doesn't have.

Both commands work with a site on another machine (a shared site, with nothing running here): the record is downloaded from it, and the scoring runs there, so that site needs compute.

## 7. Check every piece

Nothing goes to the run unchecked:

1. `onyx research vocabulary onyx/research.json` adds the config's endpoint types and metrics the org doesn't have (setup and run do it too; a site's check below needs them first). For each key it didn't add, `onyx registry show props <metric>` has the direction the config says.
2. Each site endpoint's driver stops an experiment at its `time_limit_s` (in the job's params): the site-runner only passes it on. An endpoint with a `run` needs no check: the machine's slots stop it themselves.
3. Each endpoint's `run` of this machine, in a clean checkout of `HEAD` (`git worktree add /tmp/check HEAD`): runs and leaves its files; and the scorer of each endpoint that has one, pushed, on the site on a sample record (`onyx research score`): it reports every metric's key. An endpoint left without a scorer: the user said so.
4. Each site's read access, as it will fetch: with `GIT_SSH_COMMAND="ssh -i <its key> -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes"`, `git ls-remote <remote> main` answers, and a push with that key is refused.
5. Each site endpoint: one job by hand on a pushed commit (`onyx run -f -` with `on`, and `props.git` = `{url, commit, ref}`), ended `succeeded` (`onyx jobs get <id>`), with its files on the site (`<state>/files/<job>/1/`; a run reports no metrics).
6. Commit and push `baseBranch` to `remote`.

## 8. Hand over

Tell the user what you set up and what you checked, then the commands:

```bash
onyx research setup onyx/research.json   # the base agent studies the repository (minutes, a few dollars)
onyx research run onyx/research.json     # until minutes are up; keep the terminal and machine on
onyx research steer onyx/research.json "<a note for the var-op>"
onyx research board onyx/research.json   # hypotheses, results and the best commits so far
```

Nothing is merged for the user. To take a commit that `board` shows, from the repository on this machine:

```bash
git fetch .onyx-research/<run>/repo <commit> && git switch -c <branch> FETCH_HEAD
```

Starting a run is theirs to decide: say how long it lasts and that it spends their coding-agent usage, and start it only if they ask, in the background or in their terminal. After setup, read its summary (`.onyx-research/<run>/base-summary.md`) with them: if the base agent misunderstood the problem, fix the goal or a guide and run setup again.
