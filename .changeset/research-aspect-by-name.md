---
"@onyx-robotics/agent": patch
---

`onyx research aspect` and `--about` tell aspects apart by their name (case and punctuation aside), not by embedding similarity: gte-small scores unrelated short names about 0.8, so "Algorithm choice" was refused as a duplicate of "Sieve memory layout", and `--about "Algorithm choice"` could tag an item with the other aspect.
