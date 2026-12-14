/**
 * The installer (scripts/install.sh), run with sh in a home folder of its own, with stand-ins for
 * curl, uv and the onyx it downloads: nothing comes off the network, nothing is installed for real.
 */
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const SCRIPT = join(import.meta.dir, "install.sh")
const OLD = "#!/bin/sh\n# the onyx that was here\nexit 0\n"

function exe(path: string, text: string) {
  writeFileSync(path, text)
  chmodSync(path, 0o755)
}

/**
 * A machine: an empty home, a release to download (an onyx that logs what it's asked, and exits
 * as told for `help` and `setup`), and a PATH with a curl that copies from that release and a uv
 * that installs nothing.
 */
function machine(o: { help?: number; setup?: number; old?: boolean; legacy?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "onyx-install-"))
  const home = join(root, "home")
  const bin = join(root, "bin")
  const release = join(root, "release")
  for (const d of [home, bin, release]) mkdirSync(d)
  const log = join(root, "asked.log")
  const onyx = `#!/bin/sh\n# the new onyx\necho "onyx $*" >> "${log}"\ncase "$1" in\n  help) echo "onyx setup ${o.legacy ? "" : "--role"}"; exit ${o.help ?? 0} ;;\n  setup) exit ${o.setup ?? 0} ;;\nesac\nexit 0\n`
  const sum = createHash("sha256").update(onyx).digest("hex")
  const names = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"].map((n) => `onyx-${n}`)
  for (const n of names) writeFileSync(join(release, n), onyx)
  writeFileSync(join(release, "SHA256SUMS"), names.map((n) => `${sum}  ${n}\n`).join(""))
  // curl -fsSL -o <file> <url>: the release's file of that name
  exe(
    join(bin, "curl"),
    `#!/bin/sh\necho "curl $*" >> "${log}"\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && out="$2"; shift; done\ncp "${release}/$(basename "$1")" "$out"\n`
  )
  exe(join(bin, "uv"), `#!/bin/sh\necho "uv $*" >> "${log}"\nexit 0\n`)
  const installed = join(home, ".local", "bin", "onyx")
  if (o.old) {
    mkdirSync(join(home, ".local", "bin"), { recursive: true })
    exe(installed, OLD)
  }
  return {
    installed,
    asked: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
    async install(args: string[], script = SCRIPT) {
      const p = Bun.spawn(["sh", script, ...args], {
        cwd: root,
        env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, ONYX_RELEASE_URL: "https://release.test" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const [out, err] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
      ])
      return { code: await p.exited, out, err }
    },
  }
}

test("it installs onyx and the site runner, sets the machine up, and exits 0; again, it replaces onyx", async () => {
  for (const old of [false, true]) {
    const m = machine({ old })
    const r = await m.install(["--role", "all"])
    expect(r.err).toBe("")
    expect(r.code).toBe(0)
    expect(readFileSync(m.installed, "utf8")).toContain("the new onyx")
    expect(m.asked()).toContain("uv tool install --quiet --force onyx-site")
    expect(m.asked()).toContain("onyx setup --role all --human")
    // nothing of the download is left beside it
    expect(readdirSync(join(m.installed, ".."))).toEqual(["onyx"])
  }
})

test("a setup that fails is the installer's failure, with what to run to finish", async () => {
  const m = machine({ setup: 4 })
  const r = await m.install(["--role", "research"])
  expect(r.code).not.toBe(0)
  expect(r.err).toContain("setup didn't finish (onyx setup exited 4)")
  expect(r.err).toContain("onyx setup --role research")
  // onyx itself is installed: only its setup is left
  expect(readFileSync(m.installed, "utf8")).toContain("the new onyx")
  // a site isn't brought up on a machine whose setup failed
  const site = machine({ setup: 1 })
  const s = await site.install(["--role", "site"])
  expect(s.code).not.toBe(0)
  expect(s.err).toContain("onyx setup --role site && onyx site up")
  expect(site.asked()).not.toContain("onyx site up")
})

test("a new onyx that doesn't run here leaves the old one as it was", async () => {
  const m = machine({ help: 1, old: true })
  const r = await m.install(["--role", "research"])
  expect(r.code).not.toBe(0)
  expect(r.err).toContain("left as it was")
  expect(readFileSync(m.installed, "utf8")).toBe(OLD)
  expect(readdirSync(join(m.installed, ".."))).toEqual(["onyx"])
  expect(m.asked()).not.toContain("onyx setup")
  // and on a machine with none, installs nothing
  const fresh = machine({ help: 1 })
  expect((await fresh.install(["--role", "research"])).code).not.toBe(0)
  expect(existsSync(fresh.installed)).toBe(false)
})

test("during release an older binary cannot replace an installation or start setup", async () => {
  const m = machine({ legacy: true, old: true })
  const r = await m.install(["--role", "site"])
  expect(r.code).not.toBe(0)
  expect(readFileSync(m.installed, "utf8")).toBe(OLD)
  expect(m.asked()).not.toContain("uv tool install")
  expect(m.asked()).not.toContain("onyx setup")
})

test("a download cut short runs nothing", async () => {
  const m = machine()
  const whole = readFileSync(SCRIPT, "utf8")
  // cut at the end of a line well into it, as a dropped connection could
  const cut = join(tmpdir(), `onyx-install-cut-${process.pid}.sh`)
  for (const part of [0.5, 0.9, 0.99]) {
    const at = whole.lastIndexOf("\n", Math.floor(whole.length * part))
    writeFileSync(cut, whole.slice(0, at + 1))
    await m.install(["--role", "research"], cut)
    expect(m.asked()).toBe("")
    expect(existsSync(m.installed)).toBe(false)
  }
})
