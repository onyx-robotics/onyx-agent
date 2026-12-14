---
name: onyx-driver
description: Write an Onyx driver with the user - what lets experiments run on a system (a simulator, a robot, a test stand, a plant). A driver is a short Python class in a git repository that runs a job on the system and returns what happened; it judges nothing. Find how the system is run by hand, wrap that, try it from its folder, and have the user commit and install it. Use when the user asks to write, change, update or debug an Onyx driver, or to connect a system, simulator, robot or bench to Onyx.
---

# Writing an Onyx driver

A **driver** makes a system something experiments can run on. It takes a job (a commit, and params that say what to do), runs it on the system within the system's limits, and returns **the record**: everything that happened, as files. It's a short Python class in a folder of its own, in a git repository. The machine that runs it (its **site**) keeps one copy of the class running per unit, and runs it only as it's committed.

A driver doesn't judge. What an experiment is scored by is the research project's scorer, a program that reads the record, written by someone who never sees this system's code. So don't ask the user what to measure: ask what the system can do and what it gives back.

Four things are the user's, never yours:

- **Committing.** You may write and edit the driver's files. The user commits them (and pushes, where the site is another machine), or tells you to.
- **Installing and updating.** `onyx site driver install` and `onyx site driver update` are a person's to run. Never run them, and never pass `--yes`.
- **Adding a repository to a site** (`onyx site repo add`). The same.
- **Their own files.** Everything outside the driver's folder (their scripts, their config, the limits in it) is theirs. Change it only after asking, with what and why, in the step 2 message. Never lower, raise or remove a limit in their files, not even for one test and put back after: on hardware that's the one thing that must not move. To test a limit, set one in the driver's own `[config]` for a `try`, or send a job that asks for more than it allows.

`contract.md`, beside this file, is the reference: every call, a job's folders, `driver.toml`, the commands. Read it once at the start. Use the `onyx` skill for the rest of the CLI.

## The shape of the work

1. **Look**: how the system is run by hand today, and what it can do (step 1).
2. **Pick the first driver, and say so**: what a job will be, in a sentence (step 2).
3. **Ask where it should live, and create it there** around the command that already works (step 3).
4. **Try it from its folder, a piece at a time**, stopping included (step 4).
5. **Write its guide** (step 5).
6. **Hand it to the user to commit and install** (step 6).
7. **Run a real job through the site and read it back** (step 7).

Don't stop to ask what you can decide. Ask only what you can't find out by looking, and what could disturb something of the user's.

## The tools you have

Everything below is a command you can run, except the three marked as the user's. Use them in this order: each one proves a layer before the next is built on it.

| To | Run | What you get back |
| --- | --- | --- |
| **Write a driver** | `onyx site driver new <name> --type <type> --run "<command>"` | a folder that runs as written: `driver.py`, `driver.toml`, `guide.md`, `jobs/short`, `jobs/long`. Edit these, don't start from an empty file |
| **Test it loads and reaches the system** | `onyx site driver health` (in its folder) | `healthy`, `busy: <why>` or the failure, in seconds, with no job |
| **Dry-run a job** | `onyx site driver try [short\|long\|<job folder>] --keep <dir>` | the job's log live, its outcome, and in `<dir>`: `in/` (what the driver was given) and `out/` (the record it left). No site, no commit, nothing queued |
| **Test stopping** | `onyx site driver try long --stop-after 5` | whether `stop()` ended the job and `run()` returned; then look at the system itself |
| **Test a refusal** | `onyx site driver try <a job folder with a bad params.json>` | the `JobFault` from `check()`, before anything starts |
| **Put it on the site** | the user commits, then runs `onyx site driver install` (**theirs**) | `onyx site driver list` shows it with its commit; `onyx site status` shows its units |
| **Run a full job through the queue** | `onyx run --on <type> --name "<what>" [--prop k=v]... --wait` | its id; exit 0 if it succeeded, 9 if not |
| **Read a job's result back** | `onyx jobs get <id>`, then `onyx get <id>` once it has ended | how it ended (`outcome`, `failure`, `reason`); then its record in Onyx: its props, with `driver_version` (which commit of the driver ran it), and its metrics if it has any |
| **Read a job's record** | on the site's machine: `<state>/files/<job>/<attempt>/` (`<state>` is `~/.local/state/onyx-site`, unless the site file's `[site] state_dir` names another) | every file `run()` left, and `_onyx/run.json` (how it went) and `_onyx/driver.log` (its log) |
| **Get a record for a scorer** | `onyx research sample <config> --endpoint <type>` | one real run of the endpoint through the queue and the site, and its record downloaded to a folder here |
| **Test scoring** | `ONYX_RECORD=<that folder> <the scorer command>`, then `onyx research score <config> --endpoint <type>` | the scorer's `METRICS` line: first run by you in seconds, then as a real scoring job on the site from what's pushed |
| **Change it on the site** | the user commits, then runs `onyx site driver update` (**theirs**) | the site switches, or goes back and says why |
| **Let a site run a repository's jobs** | the user runs `onyx site repo add <url>` (**theirs**) | `onyx site repo list` |

A driver never scores: scoring is a program of the research project's that reads the record (the `onyx-research-setup` skill, "Writing and testing a scorer"). What the driver owes it is a complete record and a guide that says what's in it.

## Keep it short for the user

The user is waiting while you work. Most of the time a driver takes goes into a slow loop: change something, run a whole job, wait, find the next mistake. Stay out of it:

- **Wrap what already works.** However the user runs an experiment by hand today (a script, a launch command, a checklist) is most of the driver. Find it first.
- **Say something within seconds.** Before reading anything, tell the user what you'll do and about how long. Then a line at each step.
- **Don't stop for a question that has a default.** Where the driver goes, what the site follows, what a first job does: take the default, say which, and keep working. A change of mind later costs a moved folder. Stop only for what only the user can answer, and what could disturb something of theirs, and send those in one message, early.
- **Start what's slow first**: a build, a simulator coming up. Time one cycle of the system by hand before writing anything: it's the time limit, and the "how long" of the guide.
- **Smallest thing that runs, then grow.** First one job, end to end. Only then the checks on a request, the limits, the guide.
- **Test a piece in seconds.** `onyx site driver health` starts the driver and asks its health, with no job: get that right first. A whole job through `try` is for when the pieces work.
- **Stop first, not last.** The call drivers get wrong most is `stop()`. The moment a job starts anything, try stopping it (`onyx site driver try long --stop-after 5`), then look at the system itself and confirm nothing the job started is still running.
- **Read a failure once.** `try` shows the job's log as it happens and keeps its files (`--keep <folder>`): find the cause there before changing anything.
- **Say where you are.** Tell the user at the start what you'll do and about how long, and a line when each step is done.

## 1. Find out what's there

Before asking the user much, look. Then say what you found and ask what you couldn't find out, in one message.

- `onyx site --version`: onyx-site is on this machine. `onyx site driver list`: what's installed already. Change a driver that's there rather than writing a second one for the same system.
- **How an experiment is run by hand today**: scripts, launch commands, notes. What the user does is the job's order, and the command is what `driver new --run` takes.
- **How the system is reached**: a command, a Python SDK, a network service, another machine over ssh. Try it.
- **What a job could ask for**: a commit of the code under test, and what to do with it (a course, a duration, a configuration). Keep it as open as the system safely allows.
- **What comes back**: logs, recordings, measurements. Keep all of it.
- **What must hold** during a job: it stays inside an area, under a limit. The driver or the layer under it enforces these whatever is asked.
- **Whether the system keeps running between jobs** (a robot that's always up, a simulator that takes minutes to start). The driver then holds a connection to it, and reports what the system says.
- **What's shared, and what's already running** on the machine. Ask what you may stop, restart or use.

## 2. Pick the first driver, and say it

Don't ask the user to choose among kinds of job. Pick, and tell them.

**The default job fits almost any system**: prepare what's under test (build the commit, load it), bring the system up with it, let it run for a duration, record everything, bring it down. A job with no params does exactly that. Add only what the user already does by hand, as params with defaults, so the empty job still runs.

Send the user one message, and carry on unless they object:

- **The job, in a sentence**: "A job brings <what>; the driver <does what> for <how long>; and returns <what>."
- **What it enforces**: the limits you'll hold, each with its value and where you found it.
- **What stopping does** on this system, in order.
- **What of theirs it touches**: only what you must ask.

## 3. Create it

**Put it in the default place, say where, and carry on.** Don't wait for an answer:

- **In the system's own repository** (where you are, when it holds the system's software): `onyx/<name>/`.
- **Elsewhere**: `~/onyx-drivers/<name>`, a repository made for it.
- **The site follows the repository's main branch.** Pinning a site to a tag or a commit is the user's later, when they want it.

Ask only where something says otherwise: a repository the org already keeps drivers in (`onyx site driver list` shows where installed ones came from), or a layout of theirs that has a place for it. If the user names another place, move the folder; nothing is committed yet.

Then create it there:

```bash
onyx site driver new <name> --type <namespace>.<what it is> --run "<the command that works by hand>" --dir onyx
```

Run it **from the folder the command runs from by hand**:

- **`<name>`**: lowercase letters, digits and `_`. It becomes `name` in `driver.toml`, which is what a site calls the driver.
- **`--type`**: the unit type experiments ask for, `<namespace>.<name>`, an asset type in the org's registry (`onyx registry show types`): reuse one that fits. A new one needs no pack: the site adds it when the driver is installed, named by `label` in `driver.toml`, so write a `label` a person would recognise.
- **`--run`**: the command that runs an experiment by hand today, from step 1. Left out, the driver runs a made-up job, which is fine for a first try before anything real is connected. With it, `driver new` records what the command needs on this machine, since an installed driver has only its own folder, never the rest of its repository:
  - **`system_dir`** in `[config]`: the folder you ran it from. A job that brings no commit runs the command there, as by hand; one that brings a commit runs in the commit's files.
  - **`python`** in `[driver]`: a `.venv` (or `venv`) found there or at the repository's top, so the driver and a command that starts with `python` use the system's own libraries (`pyserial`, a vendor SDK). `--python <path>` names another. With neither, it's onyx-site's own Python, which has none of them.

  So don't write a helper to reach the system's libraries, and don't rewrite `run()` to find the system's files: start from what it wrote, and change `COMMAND` and the params it passes.
- **`--dir`**: the folder the driver's folder is made in. Left out, it's the folder you're in when that's in a git repository, else `~/onyx-drivers`.

It writes `<name>/`: `driver.toml`, `driver.py` (the class, about twenty lines around the command), `guide.md` and two sample jobs. It runs as written. What makes a folder a driver is its `driver.toml`: a site checks for it on every install and update.

- **A repository can hold any number of drivers,** in any folders, versions of one driver side by side included. Nothing about its layout, branches or tags is Onyx's to say.
- **Never in a repository a research run changes**: its agents would be able to change it. `driver new` refuses one.
- **There is one form of driver**: this class. A system whose SDK isn't in Python is called from it, as a command.

## 4. Make it real, a piece at a time

```bash
cd <name>
onyx site driver health                   # does it load and reach the system? seconds, no job
onyx site driver try                      # jobs/short through it: its log, its outcome, its files
onyx site driver try long --stop-after 5  # stop a job partway, as a site does
```

These run the folder as it is: nothing is committed or installed, and no site is needed. `try` runs `reset()` before and after, as a site does. Once there are params, try the harshest job the limits allow, then the default one right after it: the second must run as it does alone. If it doesn't, the first left something behind that `reset()` should put back.

- **`driver.toml`**: the unit type and its `label`, its `fidelity` (`sim`, `hil`, `hardware`, `build`), the units (`instances`, one per resource, each with what tells it apart), `time_limit_s`, and `[config]`: the site's settings and limits, never taken from a job. When the driver imports a library (`pyserial`, a vendor SDK), it needs `python` under `[driver]`: `driver new --run` sets it when it finds a `.venv`. With none found, ask the user which environment has the library: `python = "~/project/.venv/bin/python"`, absolute or from `~`, never relative to the driver (`contract.md`).
- **`run()`** starts the job's work with `ctx.run_process(command, cwd=, env=)`, which streams its output to the job's log and gives back a handle. Read the job's params from `inp / "params.json"`.
- **The log is what people watch on the unit.** `self.log(line, level)` (`info`, `warn`, `error`) works from any method or thread, `check()`, `reset()` and `health()` included: it goes in the job's log while a job is on the unit, and in the unit's otherwise. A job's log also gets what a process started with `ctx.run_process` prints and `ctx.log(line, level)`; `ctx.progress(name=number, …)` is its progress. `print()` and `logging` in the driver reach only the site's own log; another process's output reaches nothing unless it's passed to `self.log`. It's for people watching the unit: short status updates and information, compact, not debug output or data (that goes in a file in `out/`). A line per step as it happens (not per sample), no `\r` progress bars or colour codes, what went wrong said in words, no secrets. **A line says only what happened:** the site adds its level, its time and whose it is (`site`, `driver`, or `job` for what a `ctx.run_process` process prints) and shows it as `[WARN]  [16:25:34] [driver]: joint 3 warm`. So no `[warn]`, `ERROR:`, timestamps, `driver:` or `the stack says:` in the text: `self.log("docked")`, `self.log("joint 3 at its effort limit", "warn")`. If the driver relays several parts of its system, a short name tells them apart: `stack: docked`. The site-runner's `DRIVER_GUIDE.md` §14.3 has the rest.
- **`stop()` is the driver's, always.** The site only asks. The template's ends the process the job started; add what else this system needs (halt a motion, brake, park, close a session), in the order that's safe for it.
- **`health()`** says truthfully whether a job could run now, from what the system says: `Health(True)`; `Health.busy("charging")` when it can't just now for a reason that passes by itself (charging, homing, warming up, someone using it by hand), which keeps jobs away without anyone being called; `Health(False, "why")` only when something is wrong and a person should look. Cheap, and it never starts or moves anything.
- **`check()`** refuses a request that can't be run, before anything starts: raise `JobFault`.
- **`reset()`** runs before and after every job, at any fidelity: the scaffold writes one that does nothing yet. Make it put the system back where every job starts: its position, and every setting a job may change (gains, speed and current limits, modes), set again from `[config]`, never left from the last job. A by-hand script that sets only some of them (a jog that sets only speed) moves with whatever the last job left. Delete it only if a job leaves nothing behind.
- **The record** is what `run()` leaves in `out`: the raw data at the system's own rate, the events, the logs, in plain formats (CSV, JSON lines). Return it complete even when the job fails or is stopped.
- **Limits**: enforced here or below. When one is reached, stop the job safely and raise `JobFault("limit_exceeded", "<which limit, the value, the bound, when>")`.
- **Blame**: a failure is the job's (`JobFault`), the system's (`UnitFault`: the unit goes out of service until a person looks) or something around it (`InfraFault`: may be retried).
- **Hard-code no device, port or host**: read them from `self.config`. Nothing secret goes in the repository.
- **`jobs/short`** finishes quickly and **`jobs/long`** runs until stopped. Make both shaped like a real job.

## 5. Its guide

`guide.md` is all anyone outside knows of the system: whoever sends it experiments, and whoever writes the program that scores them. About a page, for a capable engineer who has never seen the system:

- What the system is, and what a job does on it, in order.
- **What a job can ask for**: every param, its meaning, its range and its default.
- **What comes back**: every file of the record, with its columns, units and rate. A scorer is written from this alone, so what's missing here can't be measured.
- **What must hold, and what a job stopped at a limit looks like.**
- How long a job takes.

## 6. Hand it over: commit, then install

When `health`, a short job and a stopped long job all work, tell the user what the driver runs, what it returns, what you tried and what's still rough. Then give them the two steps, which are theirs:

```bash
git add -A && git commit -m "the <name> driver"
onyx site driver install
```

- **`install` shows what the driver is and asks.** The running site starts it within seconds; its units appear in onyx-app.
- **What the site runs is the user's choice**, from how they said they version it. By default the site follows the repository's main branch, so the commit has to be there (merged, not only on a working branch). `--at <branch>` follows another. `--at <commit or tag>` pins the site to exactly that, which suits a shared site: it then moves only with `onyx site driver update <name> --to <commit or tag>`. Tagging is the user's, like committing.
- **The general form**, from anywhere: `onyx site driver install <repository's URL or folder> --path <the driver's folder> [--at <commit, tag or branch>]`. A folder that isn't a driver is refused, with the drivers the repository has.
- **Where the site is another machine**: they push, and on the site run `onyx site driver install <repository's URL> --path <name>`. A private repository needs a read-only key there first (`onyx site repo add <url> --key <file>`).
- **Check it afterwards**: `onyx site driver list` shows it, with its commit; `onyx site status` shows its units.

## 7. Prove it through the site

`try` proved the driver. This proves the rest: the queue, the site fetching the job's commit, the driver as installed, and the record coming back. Do it once the user has installed the driver.

1. **Check it's there:** `onyx site driver list` (the commit you expect) and `onyx site status` (its units, free).
2. **Run one job, the way anyone would send it:**

   ```bash
   onyx run --on <the unit type> --name "driver check" --prop <a param>=<value> --wait
   ```

   A job that brings code names its commit: `--prop git='{"url":"<remote>","commit":"<sha>"}'` (or `onyx run -f -` with the job as JSON). The repository has to be one the site runs jobs from (`onyx site repo list`); if it isn't, the job comes back refused with the command the user runs.
3. **Read it back:** `onyx jobs get <id>`: `outcome` is `succeeded`. `onyx get <id>`: its props' `driver_version` names the commit you installed. Then open the record itself on the site's machine, `<state>/files/<job>/1/`, and check it against `guide.md`: every file the guide promises, with the columns and units it says. Read `_onyx/driver.log` for anything the driver complained about.
4. **Run one that should fail**, and one you cancel (`onyx jobs cancel <id>`) partway: the first ends `failed` with your fault's code and message; the second ends `cancelled`, and nothing it started is still running on the system.
5. **On a personal site** (the user's own machine, made with their sign-in) the same `onyx run` works, sent from the user's own sign-in (`onyx login`): a personal site takes its member's own jobs and their research runs', never another member's or an org API key's. If a shared site offers the same unit type too, whichever syncs first with a free unit takes the job: pin it (`--pin <unit>`) to be sure it runs on this machine. A job that stays `queued` here was sent some other way (an org API key, another member): send it from the user's own sign-in.
6. **If a research project will score this system's runs,** stop here and tell the user the record is ready to write a scorer against. That's the `onyx-research-setup` skill: `onyx research sample` for a record, the scorer run on it by hand, then `onyx research score` through the site.

## Changing a driver

The same loop, and the same two steps at the end:

1. Edit, and `onyx site driver try` from its folder until it's right. Try a stop again if `run()` gained a step that starts something.
2. The user commits (and pushes), then on the site runs `onyx site driver update`, or `onyx site driver update <name> --to <commit or tag>` where the site is pinned.

- **The site does the switch itself**: it ends the old driver, starts the new one and asks its health. A unit running a job switches when the job ends.
- **A commit that doesn't start or isn't healthy is taken back**, and `update` says why. Read the reason, fix it, `try`, and hand it back for another commit.
- **`onyx site driver use <name> <commit>`** goes back by hand, also the user's.
- **Raise `version` in `driver.toml`** when what a job may ask for, or what comes back, changes: every result names the version and the commit, and the guide should say what changed.
