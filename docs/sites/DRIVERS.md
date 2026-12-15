# Writing a driver

A site (`onyx site`) manages a machine's **resources**: rigs, sim environments, build slots, the GPUs on a computer. It takes jobs from onyx-app and decides which resource runs each one. It also fetches the code a job names, keeps the results, watches each resource's health, and handles holds. What it can't know is how to run a job on *your* system. That's the **driver**: the code you write, and the only code you write.

A driver is a short Python class in a folder of its own, in a git repository. You write it and commit it; a site runs it as it's committed, and takes a later commit when you ask it to. This page takes one from nothing to running jobs, then gives the whole contract.

Most single computers need no driver: a compute slot runs an experiment the way its own commit says ("Without a driver", at the end). Write one when a job has to reach something the commit can't describe by itself: a robot, a test stand, a simulator that stays up, another machine.

The rest of a site is in [SETUP.md](SETUP.md): enrolling, approval, running it as a service.

## Start from the command that already works

However you run an experiment on the system by hand today is most of the driver. Give that command to `driver new`:

```bash
onyx site driver new my_rig --type acme.rig --run "python3 run_experiment.py"
```

It writes a folder that runs as written:

```
my_rig/
├── driver.toml         what a site needs to run it: its name, its unit type, its units
├── driver.py           the class, about twenty lines around your command
├── guide.md            what anyone outside knows of the system (you fill it in)
└── jobs/
    ├── short/params.json    a sample job that finishes quickly
    └── long/params.json     one that runs until it's stopped
```

- **What the command needs on this machine is recorded,** because an installed driver has only its own folder, not the rest of the repository. Run `driver new` from the folder the command runs from by hand: it writes that folder as `system_dir` in `[config]` (a job that brings no commit runs the command there), and a `.venv` it finds there as `python` in `[driver]`, so a command starting with `python` and the driver itself use your system's libraries. `--python <path>` names another environment.
- **How your repositories are laid out is yours.** One repository for all of an org's drivers, a driver beside each system's code, two versions of a driver in two folders: all work. A site asks only that the folder it's pointed at is a driver (it holds a `driver.toml`), at a commit.
- **Where the folder goes:** in the git repository you're in, as a folder of it, which is right when that's the system's own repository. Outside a repository, it's `~/onyx-drivers/my_rig`, a repository made for it. A driver belongs with the hardware's code, not with a research project's: `driver new` refuses a repository a research run changes.
- **Its name** is the `name` in its `driver.toml`: what `update`, `use` and `list` call it on a site. On one site a name is one driver's; a second driver with the same name is given another there (`install --as <name>`).
- **`--type`** is the unit type experiments name, `<namespace>.<name>`: an asset type in your org's registry. A new one needs nothing done there: installing the driver on a site adds it, under `label` in `driver.toml` ([SETUP.md](SETUP.md), step 1).
- **Without `--run`** the driver runs a made-up job (it waits, and leaves one file), so everything below works before anything real is connected.

## Try it, from its folder

```bash
cd my_rig
onyx site driver health                   # does it load and reach the system? seconds, no job
onyx site driver try                      # jobs/short through it: its log, its outcome, its files
onyx site driver try long --stop-after 5  # stop a job partway, as a site does
```

- **These run the folder as it is,** uncommitted, with no site and no onyx-app. This is the loop to stay in while you write: edit, `try`, look.
- **`try <folder>`** runs any other job: a folder with a `params.json`, shaped like a job's input (below).
- **`--keep <folder>`** keeps the job's `in/` and `out/` to look at.
- **Try stopping as soon as a job starts anything.** `stop()` is the call drivers get wrong most. After `--stop-after`, look at the system itself and confirm nothing the job started is still running.

## Put it on the site

```bash
git add -A && git commit -m "the my_rig driver"
onyx site driver install
```

- **A site runs a driver only as it's committed.** `install` shows what the driver is and asks. What the folder has that isn't committed is said, and not taken.
- **In general, a driver is three things: a repository, a folder in it, and a commit.**

  ```bash
  onyx site driver install <repository> [--path <folder> | --name <driver>] [--at <ref>]
  ```

  The repository is its URL (`git@github.com:acme/rig.git`) or a folder on this machine. `--path` is the driver's folder in it; `--name` finds it by the name in its `driver.toml` instead; a repository with one driver needs neither. In a driver's own folder, `onyx site driver install` alone means that driver. A private repository needs a read-only key the site can use ([SETUP.md](SETUP.md), "Giving the site read access").

  ```bash
  onyx site driver install git@github.com:acme/rig.git --path my_rig
  ```

  `--path` is the driver's folder in the repository. A private repository needs a read-only key the site can use ([SETUP.md](SETUP.md), "Giving the site read access").
- **`--at` is what the site runs, named however your repository names it.** A commit or a tag: the driver stays exactly there until a person moves it. A branch: the site follows it, and `update` takes its newest commit. Left out, it's the repository's main branch, whichever branch a checkout is on.
- **Releases are yours to define.** Tag them as you like and install or update to the tag (`--at v0.2.0`, `update my_rig --to v0.3.0`). On a shared site, pinning to a tag or a commit means nothing changes there until someone says which one.
- **One system has one driver.** A driver whose unit type or units another driver on the site already has is refused, at install and at update, with whose they are.
- **A folder that isn't a driver is refused,** and the site says which drivers the repository has at that commit.
- **Installing is a person's.** It asks at a terminal, and `--yes` is theirs to type: an agent never installs or updates a driver.
- **The driver's units appear in onyx-app** as soon as the running site takes it, which is within seconds. No site file edit and no restart.

## Change it

```bash
# edit, then: onyx site driver try
git commit -am "hold the gripper closed while it moves"
onyx site driver update            # on the site; from another machine, push first
```

- **`update` takes the newest commit of the branch the driver follows.** `--to <ref>` moves it instead, to a commit or a tag (it stays there) or to a branch (followed from then on). A pinned driver moves only with `--to`. Without a name, `update` is the driver of the folder you're in, else every installed driver. It doesn't ask: the driver was approved when it was installed.
- **The running site does the switch.** It ends the old instance, starts the new one and asks its health, so only one driver is on the system at a time. A unit that's running a job switches when the job ends.
- **A commit that doesn't start, or isn't healthy, is taken back.** The site goes back to the last commit it saw healthy, and `update` says why.
- **To go back by hand:** `onyx site driver use my_rig <commit>`, any commit the site ran before.
- **To take a driver off a site:** `onyx site driver remove my_rig`. Its units go with it.
- **`onyx site driver list`** shows what's installed: each driver's version, commit, repository, what it follows, who installed it, and a commit that was tried and taken back.
- **Every result says which driver ran it:** its name, version and commit, in the job's `driver_version` and in the record (`_onyx/run.json`).

## The driver's world

A site keeps one **instance** of the class running per unit, each in its own process. An instance only ever deals with its own unit: one job at a time, handed to it when the unit is able to run it. It sees exactly this, and nothing else:

- **Its config** (`self.config`): `driver.toml`'s `[config]` with the unit's own entry from `instances` over it, plus `id` (also `self.id`), `unit_type` and `time_limit_s`.
- **Calls from the site:** `describe`, `health`, `check`, `reset`, `run`, `stop`.
- **For a job:** two folders, `in/` and `out/`, and a `ctx` for logging, progress, starting a process and stopping.

It never talks to onyx-app, never sees the queue or the other units, and never handles keys. All it knows of a job is what's in `in/`.

An instance is kept between jobs, so it can hold things: an open port, a connection to a platform that's always running, a loaded simulator. Hold a connection, not a copy of the system's state: ask the system what's true, so a restart loses nothing.

`print()` in a driver goes to the site's own log. Use `ctx.log()` for a job's log.

## `driver.toml`

```toml
[driver]
name = "my_rig"                   # lowercase letters, digits and _
version = "0.1.0"                 # yours to raise; a result says it, and the commit
entry = "driver:MyRig"            # the class, module:Class
python = "~/rig/.venv/bin/python" # optional: the Python it runs on, with its libraries

[unit]
type = "acme.rig"                 # what experiments name: an asset type in the org's registry,
                                  # added there when a site installs this, if it's new
label = "the bench arm, with its gripper"   # what it is, in a line
fidelity = "hardware"             # sim | hil | hardware | build
instances = [                     # one per resource; an entry's other keys are that one's config
  { id = "rig-1", port = "/dev/ttyUSB0" },
  { id = "rig-2", port = "/dev/ttyUSB1" },
]
time_limit_s = 600                # a job is stopped after this long

[config]                          # every unit's settings and limits: never taken from a job
max_speed = 1.5
```

- **A driver's `reset()` runs before and after every job,** at any fidelity, on a unit that takes one job at a time. `hardware` and `hil` units are physical: they're always reset, so their driver must have `reset()`.
- **`python`** names a Python environment the driver runs on, so it can import the libraries already installed there (`pyserial`, a vendor SDK). An absolute path or one from `~`, on the machine the site runs on, Python 3.12 or later: a site runs a copy of the driver's folder, so a path relative to it wouldn't lead there. The environment needs only those libraries; the site loads onyx-site's own part into it. Left out, the driver runs on onyx-site's own Python.
- **Hard-code no device, port or host** in `driver.py`: read them from `self.config`.
- **Nothing secret goes in the repository:** no keys, and nothing an experiment mustn't see (a simulator's true parameters, held-out cases). Read those from a file on the site's machine, named in `[config]`.
- **A site file with `[policy] unit_types`** has to list the driver's type itself.

## The calls

| Call | When the site makes it | Answer | Limit |
|---|---|---|---|
| `describe()` | When the instance starts | `Unit(self.id, self.config["unit_type"])`: what this unit is | 60 s |
| `health()` | Between jobs (every `health_interval_s`, 60), after each job, after a failure | `Health(True)`: it can take a job now. `Health.busy("charging")` (optionally `until=`): it can't just now, for a reason of its own that passes (charging, homing, warming up, in use by hand); nothing is wrong, it's given no jobs meanwhile and is never taken out of service for it. `Health(False, "why")`: something is wrong; twice in a row and the unit is out of service until a person looks. Cheap, and it never starts or moves anything |
| `check(inp)` *(optional)* | Before a job starts | nothing; raise `JobFault` to refuse the job | the job's deadline |
| `reset()` *(optional; required for physical units)* | Before and after every job | `RunResult`: what it did | the deadline before; 300 s after |
| `run(inp, out, ctx)` | To run a job | `RunResult` | the job's deadline |
| `stop()` | At any time during a job, from another thread, maybe twice: a cancel, the deadline, `onyx site stop` | nothing | `stop_timeout_s` (10) |

**The site only hands an instance work it can take.** It never sends a job to a unit that's running one, or that's held, offline or quarantined. While a unit is being reset or health-checked, it isn't offered for jobs. So `run` never overlaps another `run`, `reset` or `health` on the same instance. Only `stop` can arrive while `run` is in flight.

**A crash** (the instance's process exits) fails the call in flight as an infrastructure fault, and the instance is started again on its next call. **A hang** (a call past its limit) gets its process killed, with the same result. Other instances aren't affected.

## One job

When onyx-app assigns a job to one of your units, the site checks it against its policy: the unit type, the deadline, and whether its repository is one the site runs jobs from (`onyx site repo add`, [SETUP.md](SETUP.md)). A refused job never reaches the driver. Then:

**1. It prepares the folders:**

```
in/
├── …               the job's commit, if it names one (props.git = {url, commit}),
│                   exported with git archive: its files, no .git
└── params.json     the job's props, exactly as its sender wrote them
out/                empty
```

`params.json` is what the job asks for. The site reads only `git` from it, to fetch the commit. Everything else means what your `guide.md` says it means.

**2. It calls the instance:** `check(inp)`, then `reset()` if the driver has one, then `run(inp, out, ctx)`. `ctx` is the job's context:

- `ctx.log(line, level)` writes a line to the job's log, shown live. Only what happened: the site adds its level, time and source, shown as `[WARN]  [16:25:34] [driver]: joint 3 warm`.
- `ctx.progress(name=value)` sends a live number.
- `ctx.wait(seconds)` sleeps but wakes at once on a stop, and returns True if stopped. Use it instead of `time.sleep`.
- `ctx.cancelled` is True once a stop was asked for, or the deadline passed.
- `ctx.remaining()` is the seconds left.
- `ctx.params` is the props again.
- `ctx.run_process(command, cwd=, env=)` starts a process for the job and gives back a handle. Its output goes to the job's log. `proc.wait()` waits for it and returns its exit code; `proc.end()` ends it and everything it started, Ctrl-C first, so a program that saves its work on Ctrl-C does; `proc.tail_text()` is the end of its output.

**3. A stop can come at any time** during `run`. The site sets `ctx.cancelled` and calls `stop()` in another thread.

- **Stopping is the driver's, always.** The site only asks. What a stop means on your system (end a process, cut the motors, brake, park, close a session) is your code, in the order that's safe for it. The template's `stop()` ends the process the job started: add what else your system needs.
- **`run` then returns.** If `stop` doesn't return within `stop_timeout_s`, or `run` hasn't returned that long after it, the instance's process is killed. That ends the driver, not your system: a system that can move needs its own watchdog under the driver.

**Safety is the driver's, or something under it, on every job.** Nothing above the driver checks what a job does to the system. Something watches the system's limits while a job runs and stops it at the first one exceeded: the driver where it sees the system fast enough, else what's under it (a controller, firmware, a safety PLC, a simulator's own monitor). Either way the driver fails the job with `JobFault("limit_exceeded", "<which limit, the value, the bound, when>")`, and nothing that waits on that job runs. A simulator that stands in for hardware watches the hardware's limits: that's what a gate on the hardware relies on ([SETUP.md](SETUP.md), "Gates").

**4. What `run` returns becomes the result:**

| `run`… | becomes |
|---|---|
| writes files to `out/` | **the record**: kept on the site's machine, each a ref on the job, downloadable through onyx-app. The job's log is kept beside them (`_onyx/driver.log`) |
| returns normally | `succeeded` |
| returns `RunResult(conditions={"supply_v": 24.0})` | the job's props, merged at the top level; 16 KB at most, past which they're kept as a file instead |
| returns `RunResult(metrics={"peak_current_a": 3.1})` | the driver's own numbers about the run, kept in the record (`_onyx/run.json`). For a research run's experiment they go on the job as its `driver` property: information, not the experiment's metrics. For any other job they're the job's metrics, so their names must be metric properties in the org's registry (`<pack>.<key>`), or onyx-app refuses the results |
| returns `RunResult(valid=False, note="why")` | `failed` / `invalid`: it ran but its record can't be trusted. What it left is kept |
| raises `JobFault(code, message)` | `failed` / `job`: the job's own fault (bad params, code that crashes). Never retried |
| raises `UnitFault(code, message)` | `failed` / `unit`: the system itself failed. The unit goes offline (quarantined after two failures in a row, once it has been healthy), and onyx-app holds it until a person resumes it |
| raises `InfraFault(code, message)` | `failed` / `infra`: anything around the job (a network, a missing tool). Retried if the job has retries left |

**A driver judges nothing.** An experiment's metrics come from the research project's scorer, a program that reads the record. So return the record complete (the raw data, the events, the logs), in plain formats, even when the job fails or is stopped: a failed run's record is what explains it.

**5. Afterwards** the site stores `out/` and reports the end to onyx-app, resending it until it's acknowledged, whatever restarts happen. It then resets the unit if its driver has `reset()` and checks its health, and only after that offers it again.

## Its guide

`guide.md` is all anyone outside knows of the system: whoever sends it experiments, and whoever writes the program that scores them. About a page, for a capable engineer who has never seen the system:

- What the system is, and what a job does on it, in order.
- **What a job can ask for:** every param, its meaning, its range and its default.
- **What comes back:** every file of the record, with its columns, units and rate. A scorer is written from this alone, so what's missing here can't be measured.
- **What must hold,** and what a job stopped at a limit looks like.
- How long a job takes.

## Common shapes

- **A program, or a simulator, per job:** `ctx.run_process` in `run`, `proc.end()` in `stop`. This is the template.
- **A service each job talks to** (a simulator to connect to, a server): start it in `run` before the job's code, wait until it's ready, point the job's code at it (an environment variable), and end it in a `finally`. If it's slow to start and safe to reuse, start it once in `__init__` and reset it between jobs instead.
- **A system that's sometimes busy on its own** (a robot charging or homing, a rig warming up, a bench someone is using by hand): answer `Health.busy("charging")` from `health()` while it is. The unit stays in service, shows the reason in onyx-app, and takes no jobs; a job waiting for it says what it waits for, and runs when the driver answers `Health(True)`. A job that reaches the unit just as it turns busy is handed back to the queue untouched: it hasn't failed, and no retry is spent.
- **A platform that's always running** (a robot that takes jobs over its own interface): connect in `__init__`, answer `health()` from what the platform says, and in `run` send the job, follow it and collect what it left. `stop()` tells the platform to stop, the way that's safe for it.
- **The system is on another machine:** `run` sends the work over SSH (or another channel), streams the output back, and copies the results into `out/`.
- **A system whose SDK isn't in Python:** call it from the class, as a command.
- **Units that can't run at the same time** (two rigs on one power supply): `describe()` gives them the same `exclusive_group`. The site then runs at most one of them at a time.
- **A rig that must be homed:** `fidelity = "hardware"` and a `reset()`. It runs before and after every job.

**Libraries your driver needs** (`pyserial`, a vendor SDK): name the Python environment that has them as `python` in `driver.toml` (above). Without one, put them into onyx-site's Python: `uv tool install --force --with pyserial onyx-site`. What a job's process needs is its own: start it with its own interpreter or environment.

## Without a driver: a slot on this computer

A computer by itself needs no driver. `slots = N` under `[site]` in the site file makes N compute slots (units `slot-1`…, of type `onyx.compute`), which is what your own site is made with. Each slot runs a research run's experiment the way the experiment's own commit says: the `run` command of the endpoint the job names, from the commit's `onyx/research.json`. So the site names no project, and one computer serves every project and run on it.

The program runs in `in/`, with `ONYX_IN`, `ONYX_PARAMS`, `ONYX_OUT` and `ONYX_UNIT` set. Its output is the job's log, and what it writes to `$ONYX_OUT` is the record. It runs code directly, as you, so it's for code you trust.

## Drivers in the site file

Before drivers were installed from git, a driver was a `[drivers.<name>]` entry in the site file with a `ref` (a Python class on the site's own path), and a matching `[unit_types.<type>]`. Those entries are still read, and the drivers that ship with onyx-site are named that way: the compute slot (`onyx_site.drivers.local_program:LocalProgram`), and the **placeholder** (`onyx_site.drivers.placeholder:Placeholder`), which shows a unit in onyx-app, offline with a reason, before its driver exists. A driver you write is installed instead. When you install it, take a placeholder for the same unit out of the site file: a unit has one driver, and the site file's wins.
