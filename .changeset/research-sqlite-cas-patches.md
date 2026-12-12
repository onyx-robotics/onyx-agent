---
"@onyx-robotics/agent": minor
---

- **Breaking:** Removed the unused `onyx research mcp` subcommand.
- Replaced monolithic `state.json` and busy-spin lockfiles in research run directories with an ACID SQLite WAL store (`state.db`), with automatic one-time migration of legacy run directories (and quarantine of corrupt legacy `state.json` files to `state.json.corrupt`).
- Added content-addressed (CAS) code patch submission (`props.code`) using deterministic cross-runtime `fflate` gzip diffs uploaded once by SHA-256 via two-phase `/storage/blobs/presign` and `/storage/blobs/commit`, falling back cleanly to `git push` when org storage is disabled or unavailable.
- Bumped `engines.node` to `>=22.13.0` (unflagged `node:sqlite`) for the TypeScript SDK and documented that `onyx research` commands require Bun (`>=1.3.14`).
