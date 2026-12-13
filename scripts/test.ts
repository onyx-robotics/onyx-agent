// Own the scratch space for every fixture and child process in this test run.
// An isolated JS global per file does not clean up anything on disk.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "onyx-tests-"))
try {
  const run = Bun.spawnSync(
    [process.execPath, "test", "--isolate", "src", "scripts", ...process.argv.slice(2)],
    {
      env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir },
      stdout: "inherit",
      stderr: "inherit",
    }
  )
  process.exitCode = run.exitCode
} finally {
  rmSync(dir, { recursive: true, force: true })
}
