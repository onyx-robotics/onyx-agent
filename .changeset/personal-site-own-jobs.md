---
"@onyx-robotics/agent": patch
---

Your own site (a personal site) now runs the jobs you send yourself: `onyx run --on <type>` from your own sign-in is taken by your site when it offers that type, not only your research runs' experiments. Another member's jobs and jobs sent with an org API key still never go to it. The `onyx-driver` skill's end-to-end check uses `onyx run` on a personal site too, instead of sending you to `onyx research sample`.
