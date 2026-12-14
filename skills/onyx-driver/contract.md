# The driver reference

What calls a driver, what a job is, what `driver.toml` says and what the commands do. The `driver.py` that `onyx site driver new` writes shows it in use.

```python
from onyx_site import Driver, Health, InfraFault, JobFault, Process, RunContext, RunResult, Unit, UnitFault
```

## One instance per unit

The site starts one instance of the class per unit, in a process of its own, and keeps it between jobs. `self.config` is that unit's config: `driver.toml`'s `[config]`, the unit's own entry from `instances` over it, and `id`, `unit_type`, `package_dir` (the driver's folder) and `time_limit_s`. `self.id` is the unit's id. Open connections in `__init__`; hard-code no device, port or host.

A driver for a system that's always running holds a connection to it, not a copy of its state: it reports what the system says, so a restart loses nothing.

## The calls

| call | when | must |
| --- | --- | --- |
| `describe() -> Unit` | when the instance starts | return `Unit(self.id, self.config["unit_type"])` |
| `health() -> Health` | every minute, after each job, and before the unit is given jobs | `Health(True)`: it can take a job now. `Health.busy("charging")` (optionally `until=`): it can't just now, for a reason of its own that passes (charging, homing, warming up, in use by hand); nothing is wrong, it's given no jobs meanwhile and is never taken out of service for it. `Health(False, "why")`: something is wrong; twice in a row and the unit is out of service until a person looks. Cheap, and it never starts or moves anything |
| `run(inp, out, ctx) -> RunResult` | one job | do the job and return |
| `stop() -> None` | from another thread, while `run()` is going, or when nothing is; maybe twice | end the job now and leave the system safe. Returns within 10 s; `run()` then returns too |
| `check(inp) -> None` (optional) | before a job starts | raise `JobFault` for a request that can't be run. Nothing is started |
| `reset() -> RunResult` (optional) | before and after every job, at any fidelity, if the driver has one | put the system back where every job starts: its position, and every setting a job may change (gains, speed and current limits, modes) set again from `[config]`. Raise `UnitFault` if it can't |

`run` never overlaps another `run`, `reset` or `health` on the same instance. Only `stop` arrives while `run` is in flight.

## A job

- `inp` is the job's folder. When the job brings a commit, it's that commit's files (an export: no `.git`). `inp/params.json` is always there: what the job asks for, exactly as its sender wrote it, plus `git` (`url`, `commit`) when it names a commit.
- `out` is an empty folder. Every file written there is kept and handed back: the job's **record**. The job's log is kept beside it (`_onyx/driver.log`).
- `ctx.log(line, level)` is the job's log, shown live (`self.log` too, from any method). A line is only what happened: the site adds its level, time and source (`[WARN]  [16:25:34] [driver]: …`). `ctx.progress(name=value)` is a live number.
- `ctx.remaining()` is the seconds left. `ctx.cancelled` turns true when the job was stopped or its time is up. `ctx.wait(seconds)` sleeps, and returns true at once when cancelled: use it instead of `time.sleep`.
- `ctx.run_process(command, cwd=, env=) -> Process` starts a process for the job, in a process group of its own, with its output going to the job's log. `command` is a list; numbers in it are passed as their text. `proc.wait()` returns its exit code once it has exited; `proc.end(grace=10)` ends it and everything it started as a person would: Ctrl-C (SIGINT) first, so a program that saves its work on Ctrl-C does, SIGTERM `grace` seconds later if it's still there, then SIGKILL, each sent once; it's safe to call twice; `proc.returncode` is None while it runs. `proc.tail` is its last lines, a list; `proc.tail_text()` is the same joined by ` | ` on one line, for a fault's message only. To read what a process reports, have it write a file in `out` and read that. `stop()` needs only `proc.end()`: don't send signals of your own, and don't change their program to handle SIGTERM.
- Return `RunResult(conditions={…}, metrics={…}, valid=True, note="")`. `conditions` is anything worth recording beside the files (a version, a hash, a margin). `metrics` are the driver's own numbers about the run. For a research run's experiment they're information on the job, not its metrics, which only a scorer gives; for any other job they're the job's metrics, and their names must be metric properties in the org's registry. `valid=False` says the job ran but its record can't be trusted; `note` says why, in a line.

## Stopping

Stopping is the driver's. The site only asks, by calling `stop()`: on a cancel, at the time limit, on `onyx site stop`. It does nothing to the system itself.

- What a stop means on the system is the driver's code: end a process, cut the motors, brake, park, close a session, in the order that's safe.
- Keep track of what a job started by giving each job something of its own that can be ended whole: the `Process` from `ctx.run_process`, a container (`docker rm -f <job>`), a remote session. Then `stop()` is one call, and `run()`'s `finally` is the same call.
- If `stop()` doesn't return in time, the site kills the driver's own process. That ends the driver, not the system: a system that can move needs its own watchdog under the driver.

## Blame

Raise the one that says whose failure it is; the first argument is a short code, the second what happened:

- `JobFault("build_failed", "…")`: the job's own (its code, its request). Goes back to its sender; the unit takes the next job. `JobFault("limit_exceeded", "<which limit, the value, the bound, when>")` for a job stopped at a limit.
- `UnitFault("encoder_lost", "…")`: the system itself. The unit goes out of service until a person looks. Use it only for that.
- `InfraFault("link", "…")`: something around it (network, disk, a tool). May be tried again.

Anything else that escapes `run()` is treated as an infrastructure fault.

## `driver.toml`

```toml
[driver]
name = "arm_sim"                 # lowercase letters, digits and _
version = "0.1.0"                # its author's label; a result says it, and the commit
entry = "driver:ArmSim"          # the class, module:Class
python = "~/arm/.venv/bin/python"  # optional: the Python it runs on, with its libraries

[unit]
type = "arm.sim"                 # what experiments name: an asset type in the org's registry.
                                 # A new one is added there when a site installs the driver
label = "…"                      # what it is, in a line: the type's name in the app
fidelity = "sim"                 # sim | hil | hardware | build. reset(), if the driver has
                                 # one, runs before and after every job, at any fidelity
instances = [{ id = "arm-sim-1" }]   # one per resource; an entry's other keys are that unit's
                                 # own config
time_limit_s = 600               # the longest a job may take here; the site stops it after

[config]                         # every unit's settings and limits: never taken from a job.
max_duration_s = 60              # Any keys; they reach the driver as self.config
```

A driver runs on onyx-site's own Python unless `[driver]` names one: `python = "~/project/.venv/bin/python"`, an environment on the site's machine with the libraries it imports (Python 3.12 or later). The path is absolute or starts with `~`, never relative: a site runs a copy of the driver's folder, not the folder. The environment needs only the driver's libraries; the site loads onyx-site's part into it. `driver health`, `try`, `install` and `update` say in one line when it's missing, too old, or can't run the driver. With no environment of the user's, a library goes into onyx-site's Python instead (`uv tool install --force --with <library> onyx-site`). What a job's process needs is its own.

## Sample jobs

`jobs/short` finishes quickly and `jobs/long` runs until it's stopped. Each is a folder shaped like a job's `inp`: a `params.json`, and any files a job would bring beside it. `try` hands the driver a copy of the folder. To try any other request, make a folder with a `params.json` and name it: `onyx site driver try <folder>`.

## The commands

| command | what it does | whose |
| --- | --- | --- |
| `onyx site driver new <name> --type <namespace>.<name> --run "<command>"` | a driver's folder to start from, around the command | anyone's |
| `onyx site driver health` | starts the driver from its folder, calls `describe` and `health` | anyone's |
| `onyx site driver try [job]` | one job from the folder as it is: `health`, `check`, (`reset`), `run`, (`reset`). `job` is `short` (the default), `long`, or a folder. Prints the log live, then the outcome and the files | anyone's |
| `onyx site driver try long --stop-after 5` | the same, then `stop()` five seconds in | anyone's |
| `onyx site driver try [job] --keep <folder>` | keeps the job's `in/` and `out/` there | anyone's |
| `onyx site driver list` | what's installed: each driver's version, commit, repository, and a commit that was taken back | anyone's |
| `onyx site driver install [repository] [--path <folder> \| --name <driver>] [--at <ref>] [--as <name>]` | the site runs the driver as it's committed. The repository is a URL or a folder (default: the folder you're in); `--path` is the driver's folder in it, or `--name` its name; `--at` is a commit or tag (it stays there) or a branch (followed), by default the repository's main branch; `--as` is its name on this site, when that name is taken. Shows what it is and asks | **a person's** |
| `onyx site driver update [name] [--to <ref>]` | the site takes the newest commit of the branch the driver follows, or `--to`: a commit or tag (it stays there) or a branch (followed from then on). It checks the new one is healthy, and goes back if it isn't. `name` is the driver's name on the site; without one, the driver of the folder you're in, else every installed driver | **a person's** |
| `onyx site driver use <name> <commit>` | back to a commit the site ran before | **a person's** |
| `onyx site driver remove <name>` | takes the driver and its units off the site | **a person's** |
| `onyx site repo add <url> [--key <file>]` | the site runs jobs from this repository (and can read it, with the key) | **a person's** |

`health` and `try` take `--package <folder>` to work on a driver from elsewhere, and `--instance <id>` to pick one of its units.

A site asks nothing of a repository's layout, branches or tags: only that the folder it's given holds a driver (`driver.toml`) at that commit. On a site a name is one driver's, and so are a unit type and a unit's id: an install or update that would give one to a second driver is refused.

A request `check()` refuses shows in `try` as a failed job with the fault's code and message, before anything starts: that's how to test refusals.
