---
name: onyx-driver
description: Write an Onyx driver with the user - what lets experiments run on a system (a simulator, a robot, a test stand, a plant). A driver is a short Python class in a git repository that runs a job on the system and returns what happened; it judges nothing. Find how the system is run by hand, wrap that, try it from its folder, and have the user commit and install it. Use when the user asks to write, change, update or debug an Onyx driver, or to connect a system, simulator, robot or bench to Onyx.
---

# Writing an Onyx driver

A **driver** makes a system something experiments can run on. It takes a job (a commit, and params that say what to do), runs it on the system within the system's limits, and returns **the record**: everything that happened, as files. It's a short Python class in a folder of its own, in a git repository. The machine that runs it (its **site**) keeps one copy of the class running per unit, and runs it only as it's committed.

A driver doesn't judge. What an experiment is scored by is the research project's scorer, a program that reads the record, written by someone who never sees this system's code. So don't ask the user what to measure: ask what the system can do and what it gives back.

Three things are the user's, never yours:

- **Committing.** You may write and edit the driver's files. The user commits them (and pushes, where the site is another machine), or tells you to.
- **Installing and updating.** `onyx site driver install` and `onyx site driver update` are a person's to run. Never run them, and never pass `--yes`.
- **Adding a repository to a site** (`onyx site repo add`). The same.

`contract.md`, beside this file, is the reference: every call, a job's folders, `driver.toml`, the commands. Read it once at the start. Use the `onyx` skill for the rest of the CLI.

## The shape of the work

1. **Look**: how the system is run by hand today, and what it can do (step 1).
2. **Pick the first driver, and say so**: what a job will be, in a sentence (step 2).
3. **Ask where it should live, and create it there** around the command that already works (step 3).
4. **Try it from its folder, a piece at a time**, stopping included (step 4).
5. **Write its guide** (step 5).
6. **Hand it to the user to commit and install** (step 6).

Don't stop to ask what you can decide. Ask only what you can't find out by looking, and what could disturb something of the user's.

## Keep it short for the user

The user is waiting while you work. Most of the time a driver takes goes into a slow loop: change something, run a whole job, wait, find the next mistake. Stay out of it:

- **Wrap what already works.** However the user runs an experiment by hand today (a script, a launch command, a checklist) is most of the driver. Find it first.
- **Ask early, all at once.** The questions only the user can answer go to them in one message, while you keep reading.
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

**First ask the user where the driver should live.** It's their repository and their layout, so this one is always asked, never assumed. Say what you found and offer what fits:

- **With the system's own code**: a folder of the repository that holds the system's software. Good when one team owns both.
- **In a repository the org keeps for its drivers**: a folder each. Ask for it, or look for one (`onyx site driver list` shows where installed drivers came from).
- **In a repository of its own**: `~/onyx-drivers/<name>`, made for it. Good when there's nowhere else yet.

Ask in the same message for the folder inside the repository if they care (`drivers/<name>`, `onyx/<name>`), and how they version it: which branch a site should follow, or whether they pin sites to tags or commits. Don't impose any of it.

Then create it there:

```bash
onyx site driver new <name> --type <namespace>.<what it is> --run "<the command that works by hand>" [--dir <the folder it goes in>]
```

- **`<name>`**: lowercase letters, digits and `_`. It becomes `name` in `driver.toml`, which is what a site calls the driver.
- **`--type`**: the unit type experiments ask for, an asset type in the org's registry (`onyx registry show types`): reuse one that fits.
- **`--run`**: the command that runs an experiment by hand today, from step 1. Left out, the driver runs a made-up job, which is fine for a first try before anything real is connected.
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

These run the folder as it is: nothing is committed or installed, and no site is needed.

- **`driver.toml`**: the unit type and its `label`, its `fidelity` (`sim`, `hil`, `hardware`, `build`), the units (`instances`, one per resource, each with what tells it apart), `time_limit_s`, and `[config]`: the site's settings and limits, never taken from a job.
- **`run()`** starts the job's work with `ctx.run_process(command, cwd=, env=)`, which streams its output to the job's log and gives back a handle. Read the job's params from `inp / "params.json"`.
- **`stop()` is the driver's, always.** The site only asks. The template's ends the process the job started; add what else this system needs (halt a motion, brake, park, close a session), in the order that's safe for it.
- **`health()`** says truthfully whether a job could run now, from what the system says: `Health(True)`; `Health.busy("charging")` when it can't just now for a reason that passes by itself (charging, homing, warming up, someone using it by hand), which keeps jobs away without anyone being called; `Health(False, "why")` only when something is wrong and a person should look. Cheap, and it never starts or moves anything.
- **`check()`** refuses a request that can't be run, before anything starts: raise `JobFault`.
- **`reset()`** for a `hardware` or `hil` unit: it runs before and after every job.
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

## Changing a driver

The same loop, and the same two steps at the end:

1. Edit, and `onyx site driver try` from its folder until it's right. Try a stop again if `run()` gained a step that starts something.
2. The user commits (and pushes), then on the site runs `onyx site driver update`, or `onyx site driver update <name> --to <commit or tag>` where the site is pinned.

- **The site does the switch itself**: it ends the old driver, starts the new one and asks its health. A unit running a job switches when the job ends.
- **A commit that doesn't start or isn't healthy is taken back**, and `update` says why. Read the reason, fix it, `try`, and hand it back for another commit.
- **`onyx site driver use <name> <commit>`** goes back by hand, also the user's.
- **Raise `version` in `driver.toml`** when what a job may ask for, or what comes back, changes: every result names the version and the commit, and the guide should say what changed.
