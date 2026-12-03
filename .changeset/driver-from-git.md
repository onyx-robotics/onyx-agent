---
"@onyx-robotics/agent": minor
---

A driver is now a short Python class in a git repository that a site runs as it's committed. `onyx site driver new <name> --run "<command>"` writes one around the command that already runs an experiment by hand; `onyx site driver health` and `try` run it from its folder; `onyx site driver install` puts it on the site (from its folder, or a repository's URL), and `onyx site driver update` takes the newest commit of the repository's main branch, or with `--releases` the driver's newest release (a tag its author makes): the running site switches to it, checks it's healthy, and goes back to the last healthy commit if it isn't. `onyx site repo add <url>` has a site run jobs from a repository, with no site file edit. Every result names the driver's version and commit. The site guides are rewritten around this, and `onyx setup` installs an `onyx-driver` skill for writing a driver with a coding agent.
