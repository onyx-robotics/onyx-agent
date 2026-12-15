# Setting up a site

A **site** is a machine at your lab that runs Onyx jobs on your hardware: rigs, benches,
builders, simulators. It runs `onyx-site`, a service that asks onyx-app for work over HTTPS,
runs each job with a **driver** you write for your hardware, and keeps the result files on the
machine. This guide takes one site from nothing to running jobs, as an ordinary user: no
`sudo`.

## What this guide assumes

| | |
|---|---|
| **Operating system** | **Linux or macOS.** onyx-site uses Unix sockets and process groups, so Windows isn't supported (WSL may work but isn't tested). |
| **Python** | 3.12 or later, and [uv](https://docs.astral.sh/uv/) (or pip). |
| **An account on the machine** | An ordinary user that stays logged in or can keep a service running (step 5). It needs no admin rights, but it does need access to the hardware (below). |
| **Hardware access** | That user can open the devices your drivers use: on Linux, usually membership of `dialout` (serial) or a udev rule (USB). Granting that is a one-time admin task, outside this guide. |
| **Network, outgoing** | HTTPS to onyx-app. onyx-site only ever calls out; nothing needs to reach it for syncing. |
| **Network, incoming** | People's browsers reach the site's file server (port 7443 by default) to download results: your lab network or VPN is enough. A port above 1024 needs no root. |
| **TLS for the file server** | A certificate and key for the address people use (`public_url`). Plain HTTP is for trying it on a laptop only. |
| **Disk** | Room for result files: they stay on the machine, deleted oldest first past `[retention]`. |
| **git** | If jobs fetch code to run (a `git: {url, commit}` prop): git on the machine and read-only access to those repositories. |
| **An Onyx admin** | Someone with the admin role in the organization, to approve the site (step 4), and to load a pack if your drivers need types or metrics of their own outside a research run (step 1). |
| **Drivers** | A driver for each kind of unit: a short Python class you write for your hardware, in a git repository (step 7). Not needed to set the site up: a driver is installed on a running site, and its units appear then. |

## The short way

```bash
curl -fsSL https://onyxresearch.ai/install.sh | bash    # choose "Experiments only, for others"
```

or, on a machine that already has the `onyx` command (`--shared`: a site for others, where the
machine is set up for research; a machine installed as a site needs no flag):

```bash
onyx site up --shared
```

`onyx site up` does steps 2 to 5 below in one go: it installs onyx-site if it's missing, writes
the site file, enrolls the machine (your browser opens for an org admin to approve it, and then
goes on to the org's Sites page, where the site comes online), and starts the service, which then
starts again at every login. It ends with the site's page in the app.
Run it again any time: it does only what's missing, and restarts the service when the site file
changed. `onyx site down` stops the service. Then go to step 6.

**Your own machine, for your own research runs,** needs none of this guide: the installer's
"Research and experiments" choice makes it your own site and starts it (`onyx site up` on a
machine set up for research does the same, and `onyx research run` brings it up if it's stopped).
That is a personal site, made with your sign-in, no admin needed. What it offers is the computer
itself, running two experiments at a time (`slots` under `[site]`), each the way the experiment's
own commit says, and it takes only your own jobs: what you send yourself (`onyx run`, signed in as
you) and your research runs' experiments, never anyone else's. Underneath it is the local program
driver ([DRIVERS.md](DRIVERS.md), "The example"), not something of its own. It has no file server: its results are read on
the machine, and the app shows where they are.

## 1. Prepare the organization

Every unit a site offers has a **unit type**, an asset type in the org's registry. A driver's
own type, named `<namespace>.<name>` in its `driver.toml`, needs nothing done: when the driver is
installed, the site's next sync adds a type the registry doesn't have, under the driver's
`label`. A type with no namespace has to be there already: onyx-app refuses a site's units if one
has a type it doesn't know and can't add. The metrics its drivers report must be metrics there too, or onyx-app refuses them (the job still ends, as
`failed` / `invalid`).

**To start, there's nothing to do here:** the built-in `hardware` pack, which every org has,
gives `hardware_system`, `hardware_subsystem` and `hardware_component`, and the site file
`onyx site init` writes (step 3) uses them. Come back to this step when your drivers report
metrics of their own, or when you want types of your own.

**For a research run's endpoints, there's nothing to do either:** the run adds the types and
metrics its `research.json` names (`onyx research vocabulary <config>` does only that, before the
site starts). Until then a site that offers one of those types retries its sync, and carries on
once they're there.

Otherwise an admin loads a pack that declares them (Admin → Registry):

```yaml
key: bench
version: 1
label: Motor bench
requires: [hardware]
types:
  - { key: bench.motor_rig, kind: asset, parent: environment, label: Motor rig }
  - { key: bench.speed_test, kind: activity, parent: control_test, label: Speed test }
properties:
  - { key: bench.final_rpm, label: Final speed, type: number, unit: rpm, metric: true }
  - { key: bench.overshoot_pct, label: Overshoot, type: number, unit: "%", metric: true, better: lower }
```

An org's own pack names everything `<pack>.<key>`, so a driver reports `bench.final_rpm`, not
`final_rpm`.

## 2. Install the site runner

`onyx site` runs the site runner, a Python package called `onyx-site`. `onyx site up` and the
installer's "Experiments only, for others" choice install it for you; by hand, as the user that will run it:

```bash
uv tool install onyx-site
onyx site --version
```

For the `enroll` command, use `onyx-site` 0.1.3 or later. If you installed an older version
with uv, run `uv tool upgrade onyx-site`. Existing sites keep their enrollment.

uv gives it a Python of its own: your drivers run on it. Every command of the site is
`onyx site <command>`; you never need to call the package's own program.

The site's files live in your home directory, where onyx-site looks for them by default: the site
file at `~/.config/onyx-site/site.toml`, its state in `~/.local/state/onyx-site`. (Root, and a
service user whose site is already in `/etc/onyx-site` and `/var/lib/onyx-site`, keep those;
`--site`, `--state-dir`, `ONYX_SITE_CONFIG` and `ONYX_SITE_STATE_DIR` point anywhere else.)

Keep the state folder's path short: the local control socket lives there, and macOS limits a
socket's path to about 100 characters.

## 3. Write the site file

```bash
onyx site init
```

It says what it does:

```
onyx site init
  created ~/.config/onyx-site/  (the site file's folder)
  created ~/.local/state/onyx-site/  (the state folder, mode 0700: the site's key, its journal, the jobs' folders)
  wrote   ~/.config/onyx-site/site.toml  (onyx-app: https://app.onyxresearch.ai; site name: "bench-pc")
  no environment variables needed: onyx-site finds these by default
next:
  1. uncomment one unit in ~/.config/onyx-site/site.toml, and give it your own id
  2. onyx site enroll
  3. onyx site run
```

The site file is ready to use. Its `[site]` section names the site: this machine's hostname, or
`onyx site init --name "Bench lab"`; edit it any time before you enroll.
The file already points at onyx-app (`[site].server`; `--server` sets another) and holds
commented examples of units, one per kind (below). Two things in it are yours to set before real
use: `[policy].max_deadline_s` is 60 seconds, so set it to your longest job; and the file server
(`[files]`) is off until you give it a certificate, so jobs run but their files can't be
downloaded yet (the file has the lines to uncomment).

The examples:

| Example | Unit type | Fidelity |
|---|---|---|
| a robot, a rig, a test stand | `hardware_system` | hardware |
| a simulated robot | `hardware_system` | sim |
| a subsystem on its own (an arm, a drivetrain) | `hardware_subsystem` | hardware |
| a component on a bench (a motor, an encoder) | `hardware_component` | hardware |

Those types come with onyx-app's built-in `hardware` pack, so every org has them.

**You don't have to add a unit here.** A driver you write brings its own units when you install it
(steps 7 to 9), with no edit to this file. Uncomment an example only to show a unit in onyx-app
before its driver exists (its `[drivers.…]` and its `[unit_types.…]` block, with your own id):

```toml
[drivers.robot]
ref = "onyx_site.drivers.placeholder:Placeholder"
config = { unit_type = "hardware_system", todo = "the driver is being written" }
instances = [{ id = "robot-1" }]

[unit_types.hardware_system]
driver = "robot"
fidelity = "hardware"                    # physical: reset before and after every job
```

A unit type has one fidelity per site, so the real and the simulated robot can't both be
`hardware_system` on one site: use your own pack's types for that (`<pack>.<name>`, step 1).

- **The placeholder** (`onyx_site.drivers.placeholder:Placeholder`) ships with onyx-site. Its
  unit shows in onyx-app as soon as the site runs (step 6), offline with its `todo` as the
  reason, and gets no jobs. When you install the unit's driver (step 9), take the placeholder's
  blocks out of this file: a unit has one driver, and this file's wins.
- **Files**: results stay on this machine. Anyone who opens a job in onyx-app downloads its
  files straight from here through a link that works for ten minutes, so `public_url` must be
  reachable from their browsers. It needs TLS; `insecure_http = true` is for development only.
- **Policy** is the site's own and onyx-app can't loosen it: which unit types run here
  (`unit_types`), how long a run may take, and which repositories a job may fetch code from
  (`onyx site repo add`, below). A job it refuses ends `failed` / `refused` without starting.

The site file `onyx site init` writes is commented, and the onyx-site [README](https://pypi.org/project/onyx-site/) ("The site file") lists every section.

### The repositories a site runs jobs from

A site runs a job's code only from a repository a person added to it. On the site, for each
repository whose experiments it should run:

```bash
onyx site repo add https://github.com/you/project.git
```

- **The URL is the one jobs carry,** character for character (for a research run, its config's
  `remote`).
- **It checks the site can read the repository, shows it and asks.** Adding one is a person's:
  it asks at a terminal, and `--yes` is theirs to type.
- **A running site takes it up within seconds.** No site file edit and no restart.
- **`onyx site repo list`** shows every repository the site runs jobs from, and who added each.
  **`onyx site repo remove <name or URL>`** takes one off: its jobs are refused from then on.
- **A job from any other repository is refused,** and the refusal names the command to add it.
- **A personal site** (your own machine, your own jobs and runs) accepts any repository instead:
  `any_repository = true` under `[policy]`, which `onyx site up` sets for it.

### Giving the site read access to a private repository

The site fetches a job's commit itself, with a credential of its own that can only read. For a
GitHub repository, a deploy key:

```bash
mkdir -p ~/.config/onyx-site/keys && chmod 700 ~/.config/onyx-site/keys
ssh-keygen -t ed25519 -N "" -C "bench-lab site (read-only)" -f ~/.config/onyx-site/keys/project_ro
gh repo deploy-key add ~/.config/onyx-site/keys/project_ro.pub -R you/project -t "bench-lab site (read-only)"
```

(`gh` can run on any computer with the `.pub` file; or add it in the repository's Settings →
Deploy keys, leaving "Allow write access" off.)

The site fetches with `StrictHostKeyChecking=yes`, so its user must already trust GitHub's host
key, or every fetch fails. Take it from GitHub's API rather than a scan of the network:

```bash
gh api meta -q '.ssh_keys[]' | sed 's/^/github.com /' >> ~/.ssh/known_hosts
```

Then add the repository with its key:

```bash
onyx site repo add git@github.com:you/project.git --key ~/.config/onyx-site/keys/project_ro
```

It fails, saying why, if the site can't read the repository with that key. To check the key
can't push:

```bash
export GIT_SSH_COMMAND="ssh -i ~/.config/onyx-site/keys/project_ro -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes"
git push git@github.com:you/project.git HEAD:refs/heads/x  # from any clone: refused, it can't write
```

For an https URL, use `--token-file` instead: a file holding a fine-grained token with read-only
access to that repository's contents.

A driver installed from a private repository (step 9) uses the same key: add its repository
first. A `[repos.<name>]` entry in the site file (`url`, `ssh_key` or `token_file`) is still
read, and does the same.

### Gates, and who is responsible for safety

A gate makes every job for one kind of unit first run on another: a robot, after its simulator. It isn't set in the site file. An admin of the org sets it, and lifts it, at any time:

```bash
onyx units gate acme.arm --on acme.arm_sim --description "the arm's limits, in sim"
onyx units gate acme.arm --off
onyx units gates
```

- **What then happens to a job for the robot:** the app queues a run of it on the simulator first, and offers the job to the robot's site only if that run succeeded. Whoever sent it is told it didn't run on the robot, and why.
- **What fails the simulator's run is the simulator's side, not the app.** Safety is the driver's, or something under it, on every job, gated or not: something watches the system's limits for as long as a job runs and stops it at the first one exceeded. That's the driver itself where it sees the system fast enough; where it doesn't, it's what's under the driver (a controller, firmware, a safety PLC, the simulator's own monitor), and the driver reports why it stopped. Either way the job fails with `JobFault("limit_exceeded", "<which limit, the value, the bound, when>")`. A program run by `local_program` says the same by leaving `violation.json` in `$ONYX_OUT` (`{"limit", "value", "bound", "at_s"}`).
- **A simulator used as a gate watches the robot's limits.** That is all a gate checks: a simulator that watches nothing passes everything. Keep the limits as data beside the drivers (a file both drivers' config points at), so the two can't drift apart.
- **Nothing here judges how good a run was.** A run on the simulator is scored, if at all, by the research project's scorer for that endpoint, like any other run there.

## 4. Enroll the site

```bash
onyx site enroll
```

It prints a link and a code:

```
To approve this site-runner, an org admin opens:
  https://app.onyxresearch.ai/device?code=VNXQ-JPZD
and checks the code VNXQ-JPZD.
Waiting for approval…
```

An admin opens the link on any computer and checks that the code matches. Then they pick the
organization, confirm the site's name (it's filled in from the site file's `name`; they can change
it), and approve. The machine stores its key in the state folder's `token` file (mode 0600, only
the site's user can read it) and prints `Enrolled as site Bench lab in …`.

A site enrolled by an older onyx-site may have its key in the OS keyring, which onyx-site no
longer reads: it logs that it has no key and says to run `onyx site enroll` again.

The key only lets the site run jobs: it can't read or change anything else in Onyx, and it never
appears in the site file, an environment variable or a log. The site replaces it every 30 days
by itself.

## 5. Run it as a service

`onyx site up` writes the file below for your OS and starts it (`onyx site service install`
only writes it). By hand:

### Linux: a systemd user service

`~/.config/systemd/user/onyx-site.service`:

```ini
[Unit]
Description=Onyx site-runner
After=network-online.target

[Service]
Environment=ONYX_SITE_CONFIG=%h/.config/onyx-site/site.toml
Environment=ONYX_SITE_STATE_DIR=%h/.local/state/onyx-site
ExecStart=%h/.local/bin/onyx site run
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now onyx-site
loginctl enable-linger "$USER"     # keep it running after you log out, and start it at boot
```

`enable-linger` is allowed for your own user on most distributions. If yours refuses it, an
admin runs it once for you.

### macOS: a launchd agent

`~/Library/LaunchAgents/com.onyx.site.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.onyx.site</string>
  <key>ProgramArguments</key>
  <array><string>/Users/YOU/.local/bin/onyx-site</string><string>run</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ONYX_SITE_CONFIG</key><string>/Users/YOU/.config/onyx-site/site.toml</string>
    <key>ONYX_SITE_STATE_DIR</key><string>/Users/YOU/.local/state/onyx-site</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/Users/YOU/.local/state/onyx-site/service.log</string>
</dict>
</plist>
```

```bash
launchctl load ~/Library/LaunchAgents/com.onyx.site.plist
```

A launchd agent runs while you're logged in; for a machine nobody logs in to, enable automatic
login for that user, or ask an admin for a system daemon instead.

Then, on either:

```bash
onyx site status
```

It only makes outgoing HTTPS requests to onyx-app (no open connections, nothing to allow in for
them); the one thing that listens is the file server.

## 6. See your units in onyx-app

**Admin → Sites** shows the site online (it syncs every few seconds), its version, its units with
their state (free, busy, held, offline) and where its file server is.

A site with no units yet shows none: they appear when you install a driver (step 9). A unit on
the placeholder is there already, **offline**, with its reason: `waiting for its driver: the
driver is being written`. It gets no jobs, and it isn't quarantined.

## 7. Write your driver

A driver is a short Python class that tells the site how to run a job on your system. It lives
in a folder of its own, in a git repository: the system's own repository where there is one.
Start from the command that runs an experiment on the system by hand today:

```bash
cd ~/code/motor-rig                   # the system's repository
onyx site driver new motor_rig --type bench.motor_rig --run "python3 run_step.py"
```

It writes `motor_rig/`, which runs as written:

```
motor_rig/
├── driver.toml         its name, its unit type, its units
├── driver.py           the class, about twenty lines around your command
├── guide.md            what a job can ask for and what comes back (you fill it in)
└── jobs/               two sample jobs: short, and long (runs until stopped)
```

- **`driver.py`** starts your command for each job with `ONYX_PARAMS` (the job's settings, a
  JSON file) and `ONYX_OUT` (the folder whose files are kept) in its environment: in the
  folder you ran `driver new` from (`system_dir` in `driver.toml`), or in a job's commit when
  it brings one. A `.venv` there becomes the driver's Python (`python` in `driver.toml`), so
  `python3 run_step.py` runs with your project's libraries. Its output is the job's log. Grow the class from there: a `health()` that asks
  the rig, a `reset()` that homes it, a `stop()` that leaves it safe.
- **`driver.toml`** lists the units, one entry per rig, each with what tells it apart (its
  serial port, its address). Set `fidelity = "hardware"` for a real rig: it's then reset before
  and after every job.
- **Without `--run`** the driver runs a made-up job, so steps 8 and 9 work before any hardware
  is connected.
- **Outside a git repository,** `driver new` makes one for the driver: `~/onyx-drivers/motor_rig`.

[DRIVERS.md](DRIVERS.md) has the whole contract: every call, a job's folders, what stopping
means, the faults.

**Libraries your driver needs** (for example `pyserial` for a serial port): if they're already in
a Python environment of yours, name its Python in `driver.toml`, under `[driver]`, and the driver
runs on it:

```toml
python = "~/motor_project/.venv/bin/python"
```

The path starts with `~` or `/`: an installed driver runs from a copy the site makes, not from
your folder, so a path relative to the driver wouldn't lead to your environment. The environment
stays where it is, outside the repository, and must be on the machine the site runs on with
Python 3.12 or later. It needs only your libraries: the site brings onyx-site's own part.
`driver health`, `try`, `install` and `update` say so in one line when that Python is missing,
too old, or can't run the driver.

Without an environment of your own, put the libraries into onyx-site's Python instead:

```bash
uv tool install --force --with pyserial onyx-site
```

## 8. Try the driver

From the driver's folder, as it is, with no site and nothing committed. With the rig connected:

```bash
cd motor_rig
onyx site driver health                   # does it load and reach the rig? seconds, no job
onyx site driver try                      # the short sample job: its log, its outcome, its files
onyx site driver try long --stop-after 5  # stop a job partway, as a site does
```

Edit and `try` until a job runs and a stopped one leaves the rig safe: after `--stop-after`,
look at the rig itself. `No module named 'serial'` means a library is missing from the Python
the driver runs on (step 7).

## 9. Install it on the site

Commit the driver, then have the site take it:

```bash
git add -A && git commit -m "the motor_rig driver"
onyx site driver install
```

It shows what the driver is and asks. The running site starts it within seconds, and its units
appear in onyx-app, free once their health passes. From another machine, push it and name the
repository on the site instead:

```bash
onyx site driver install git@github.com:you/motor-rig.git --path motor_rig
```

(`--path` is the driver's folder in the repository; `--at` a commit, tag or branch other than
its main one.)

**After a change:** commit it (and push it, where the site is another machine), then

```bash
onyx site driver update
```

The site takes the newest commit of the branch it follows (the repository's main one, unless
`install --at <branch>` named another). To have a site stay on exactly one version, as a shared
site often should, install a commit or a tag (`onyx site driver install --at v0.2.0`) and move it
by hand (`onyx site driver update motor_rig --to v0.3.0`). How the repository is laid out,
branched and tagged is yours. Either way the site ends the old driver, starts the
new one and asks its health; a commit that doesn't start or isn't healthy is taken back, and
`update` says why. A unit running a job switches when the job ends.

Submit a test job for one of its unit types, from a script with an API key that has the `jobs`
scope, or with onyx-app's CLI:

```bash
onyx run --on bench.motor_rig --type bench.speed_test --name "first run" --prop kp=2.0 --wait
```

It runs on a free unit; its item in onyx-app shows its status, the unit it ran on, which driver
ran it (its version and commit) and, under its files, what your driver left.

## Day to day

| To… | Do |
|---|---|
| Take a unit out of service (maintenance, a broken belt) | `onyx site hold --unit rig-1 --reason "belt"`, then `onyx site release --unit rig-1` |
| Stop a job now, even with the network down | `onyx site stop --job <id>`: it's reported `cancelled` |
| See which drivers it runs, and at which commit | `onyx site driver list` |
| Take a driver's newest commit | `onyx site driver update` |
| Go back to a commit of a driver it ran before | `onyx site driver use <name> <commit>` |
| Take a driver and its units off the site | `onyx site driver remove <name>` |
| Run experiments from another repository | `onyx site repo add <url>` |
| See what it's doing | `onyx site status`, and the service's log (`journalctl --user -u onyx-site`, or the log file on macOS) |
| Replace its key now | `onyx site rotate` (the old key works ten more minutes) |
| Retire it, or if the machine is compromised | **Revoke** on Admin → Sites: its keys stop at once |
| Reinstall the machine | Enroll again; an admin re-approves it as the same site, and its old keys stop |

A unit whose health check fails shows **offline** with the check's reason and gets no jobs. It's
checked again every minute, and the first check that passes makes it free again.

- **A unit that has been healthy and fails two checks in a row is quarantined:** it isn't checked
  any more, and stays out of service until a person releases it (`onyx site release --unit <id>`).
- **A unit that has never been healthy** since it was added (its driver isn't there yet, or not
  working yet) **is never quarantined:** it stays offline, with its reason, and comes free by itself
  on its first check that passes. So a unit can be in the site file, and on onyx-app's site page,
  from the start, with a driver whose `health()` says what's still to do.

A job that fails because of the unit puts it on **hold** in onyx-app until someone resumes it
there, since a physical rig may need looking at first.

## When something's wrong

| You see | Likely |
|---|---|
| Admin → Sites says **offline** | The service is down or can't reach onyx-app: `systemctl --user status onyx-site` (or `launchctl list com.onyx.site`), then the log |
| The log says the key is no longer accepted | The site was revoked: enroll again |
| "no local control socket: … path too long" in the log | The state folder's path is too long (step 2); the service still runs, but `hold`, `release` and `stop` can't reach it |
| Jobs end `failed` / `invalid` with "refused its results" | A metric the driver reports isn't in the org's registry (step 1) |
| Jobs end `failed` / `refused` | The site's policy refused them: a unit type it doesn't allow, or a repository that wasn't added (`onyx site repo add <url>`) |
| A unit never gets jobs | Its unit type isn't an asset type in the org, or the unit is held, offline or quarantined (`onyx site status`) |
| A driver can't open its device | The user lacks access to it (see the assumptions) |
| You changed the driver and nothing's different | A site runs a driver as it's committed: commit the change (and push it), then `onyx site driver update` |
| `update` says the site went back | The new commit didn't start or wasn't healthy, and it says why. Fix it, `onyx site driver try`, commit, `update` again |
| Download links don't open | `public_url` isn't reachable from the browser, or its certificate isn't trusted |

## Trying it on a laptop

For Onyx's own developers, in a checkout of the Onyx repository: against a local onyx-app
(`bun run dev` in `typescript/onyx-app`), with the simulated motor rig that ships with onyx-site
and plain HTTP:

```toml
[site]
server = "http://localhost:3000"
state_dir = "state"

[files]
bind = "127.0.0.1:7443"
public_url = "http://localhost:7443"
insecure_http = true

[drivers.sim_motor]
ref = "onyx_site.drivers.sim_motor:SimMotor"
config = { unit_type = "bench.motor_rig", metrics_prefix = "bench." }
instances = [{ id = "rig-1" }, { id = "rig-2" }]

[unit_types."bench.motor_rig"]
driver = "sim_motor"
fidelity = "sim"
```

```bash
cd python/site-runner
uv run onyx-site --site path/to/site.toml enroll   # approve as admin@acme.test
uv run onyx-site --site path/to/site.toml run
```
