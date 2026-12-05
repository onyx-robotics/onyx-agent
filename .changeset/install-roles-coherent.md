---
"@onyx-robotics/agent": patch
---

A machine set up for research only has `onyx site up`, `down` and `status` for its own site, which a run can bring up there; a shared site's commands stay a site's. The installer exits non-zero when setup fails or stops short and says what to run to finish, checks the new `onyx` before it replaces the old one, and runs nothing from a download cut short. `onyx setup --role site --json` reports `ready` as its checklist does.
