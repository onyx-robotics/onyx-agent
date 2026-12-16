# `onyx/research.json`, field by field

```json
{
  "name": "solver speed",
  "goal": "Make solver.py as fast as possible while staying valid on every instance. Speedup matters most.",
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
      "run": "python3 onyx/endpoints/bench.py",
      "scorer": "python3 onyx/endpoints/score.py"
    }
  ],
  "workers": 2,
  "minutes": 30
}
```

Paths are from the repository's root.

## The run

| Field | Default | What it is |
| --- | --- | --- |
| `name` | required | The run's name. Its folder is `.onyx-research/<name, as a slug>/`. |
| `goal` | required | What to improve and what must stay true, for every agent. Say here which metric matters most: there's no field for it (`greedy` takes the first in `metrics`). |
| `remote` | required | The git remote workers push their branches to (`research/<run>/<worker>`) and the site fetches from, so this machine needs push access. A folder works too (a bare repository), when the site is this machine. Stop a run before changing it. |
| `baseBranch` | `main` | The branch runs start from, as `remote` has it. |
| `editable` | required | The paths workers may change. |
| `measurement` | `["onyx/endpoints"]` | The paths that define how results are measured. Only a measurement hypothesis changes them. |
| `metrics` | required | Every metric the scorers report: `key`, `better` (`higher` or `lower`), and optionally `label` and `unit`. |
| `endpoints` | required | Where experiments run, below. |
| `agent` | `claude` | The agents' CLI: `claude` or `codex`. |
| `models` | the CLI's | A model per role: `base`, `varop`, `worker`, `ghost`. |
| `workers` | `2` | How many worker turns run at once. |
| `minutes` | `30` | How long agents propose, from the first `onyx research run` (its `--minutes` says otherwise). What's running then is let finish. |

## Each endpoint

| Field | Default | What it is |
| --- | --- | --- |
| `type` | required | Its unit type, `<namespace>.<name>`. |
| `label` | required | What it's for, in a line. |
| `guide` | required | The path of its guide for workers. |
| `run` | | The command that runs one experiment. Required unless `site` is true. `driver` is its older name. |
| `scorer` | none | The command that turns a record into metrics. Without one, experiments aren't scored. |
| `site` | `false` | `true`: a unit of this type on a site runs it, with that site's driver, and there's no `run`. |
| `records` | `false` | `true`: its experiments read the records the run has kept so far (`$ONYX_RECORDS`). |
| `capacity` | `1` | How many experiments it runs at once. |
| `timeoutS` | `1800` | The time limit per experiment, in seconds (10 to 86400). |
| `icon` | none | A [Lucide](https://lucide.dev/icons) icon's name, for its type when the run declares it. |

## Where a `run` command runs

An endpoint with a `run` isn't run by `onyx research` itself. Each experiment is a job for this machine's own site, which `onyx research run` starts if it isn't running:

- **On its slots:** the `onyx.compute` units `onyx site status` lists (`slots` in `~/.config/onyx-site/site.toml`, 2 by default). An endpoint never has more than its `capacity` running, however many slots are free, and scoring jobs take a slot too.
- **In a fresh checkout** of the experiment's commit, from the repository's root, with `sh -c`. Nothing is installed first, and only committed files are there.
- **With the service's environment, not your shell's:** no shell profile is read, so on macOS `PATH` is only `/usr/bin:/bin:/usr/sbin:/sbin`, and `python3` is the system's, without your packages. Have the command find its own tools. With [uv](https://docs.astral.sh/uv/), commit `pyproject.toml` and `uv.lock` and run `"$HOME/.local/bin/uv" run --frozen python onyx/endpoints/bench.py`.
- **Stopped at its time limit:** the slot stops the command, and whatever it started, at `timeoutS` (or what `onyx research limit` set), and the experiment fails. The command needn't do it.

A command that works in your terminal can still fail there, so check it with `onyx research sample`.
