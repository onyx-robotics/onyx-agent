import { expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { NO_TOOLS, readOnlyTools, workerTools } from "./agents"
import {
  expandsVariable,
  gateFiles,
  judge,
  onlyReads,
  patchPaths,
  runGate,
  simpleCommands,
} from "./gate"

const sh = (command: string) => ({ command })
const ok = { allow: true } as const

test("a command is split where the shell would, quotes kept whole", () => {
  expect(simpleCommands(`cd w && onyx research note "a && b; c" | tail -3; echo $?`)).toEqual([
    "cd w",
    `onyx research note "a && b; c"`,
    "tail -3",
    "echo $?",
  ])
  expect(simpleCommands("onyx research run x 2>&1 | tail")).toEqual(["onyx research run x", "tail"])
  expect(simpleCommands("git status > /dev/null")).toEqual(["git status"])
})

test("what no rule can vouch for isn't split, it's refused", () => {
  for (const c of [
    "echo $(python x.py)",
    'echo "`python x.py`"',
    "cat x > y.py",
    "echo hi >> notes",
    "cat < x",
    "(python x.py)",
    "{ python x.py; }",
    `echo "unclosed`,
  ])
    expect([c, simpleCommands(c)]).toEqual([c, null])
  // in single quotes it's text
  expect(simpleCommands(`onyx research note '$(not run) > nowhere'`)).toEqual([
    `onyx research note '$(not run) > nowhere'`,
  ])
})

test("a worker runs onyx research and read-only git, edits files, and nothing else", () => {
  const w = workerTools()
  expect(judge(w, "Bash", sh("cd /w && onyx research run bench x | tail -30"))).toEqual(ok)
  expect(judge(w, "Bash", sh("git diff HEAD~1"))).toEqual(ok)
  expect(judge(w, "apply_patch", { command: "*** Begin Patch\n..." })).toEqual(ok)
  for (const c of ["python bench.py", "cd /w && python bench.py", "git commit -m x", "bash -c 'x'"])
    expect(judge(w, "Bash", sh(c)).allow).toBe(false)
  expect(judge(w, "Bash", sh("python bench.py"))).toEqual({
    allow: false,
    reason: "`python bench.py` isn't a command this agent may run",
  })
})

test("a shell argv is checked as the script it runs", () => {
  const w = workerTools()
  expect(judge(w, "Bash", { command: ["bash", "-lc", "onyx research help"] })).toEqual(ok)
  expect(judge(w, "Bash", { command: ["/bin/zsh", "-c", "python x.py"] }).allow).toBe(false)
  expect(judge(w, "Bash", { command: ["python", "x.py"] }).allow).toBe(false)
})

test("a read-only agent runs only its commands and edits nothing; a ghost does nothing", () => {
  const r = readOnlyTools(["onyx research aspect *"])
  expect(judge(r, "Bash", sh(`onyx research aspect "speed" "the loop"`))).toEqual(ok)
  expect(judge(r, "Bash", sh("onyx research propose x")).allow).toBe(false)
  expect(judge(r, "apply_patch", { command: "*** Begin Patch" }).allow).toBe(false)
  expect(judge(r, "Edit", { file_path: "x" }).allow).toBe(false)
  expect(judge(NO_TOOLS, "Bash", sh("ls")).allow).toBe(false)
  // a tool that's neither a shell nor an edit (an MCP server's, say) isn't any agent's
  expect(judge(workerTools(), "mcp__x__y", { q: 1 }).allow).toBe(false)
})

test("the hook refuses with exit 2, says why, and keeps what it refused and let through", () => {
  const dir = mkdtempSync(join(tmpdir(), "onyx-gate-"))
  const rules = join(dir, "rules.json")
  writeFileSync(rules, JSON.stringify(workerTools()))
  const call = (command: string) =>
    runGate(rules, JSON.stringify({ tool_name: "Bash", tool_input: { command } }))
  expect(call("onyx research help")).toEqual({ exit: 0, stderr: "" })
  const no = call("python x.py")
  expect(no.exit).toBe(2)
  expect(no.stderr).toContain("refused by the run")
  const f = gateFiles(rules)
  expect(readFileSync(f.denied, "utf8")).toBe('{"tool":"Bash","command":"python x.py"}\n')
  expect(readFileSync(f.allowed, "utf8")).toBe("1\n")
  // no rules, or a call it can't read: nothing gets through
  expect(runGate(join(dir, "none.json"), "{}").exit).toBe(2)
  expect(runGate(rules, "not json").exit).toBe(2)
})

test("an agent that may read files may read them with its shell, as Codex does", () => {
  const r = readOnlyTools(["onyx research aspect *"])
  for (const c of [
    "cat model.py",
    "sed -n '1,200p' onyx/endpoints/cyclelife.md",
    "sed -n '1,80p;120,160p' model.py | nl -ba",
    "rg -n 'def fit' --glob '*.py'",
    "rg --files",
    "find . -name '*.py' -not -path './.venv/*'",
    "cd /repo && ls -la && wc -l model.py",
    `grep -rn "val_mape" onyx`,
    "ls src/*.py",
  ])
    expect([c, judge(r, "Bash", sh(c))]).toEqual([c, ok])
  // and look at an image, as Read does
  expect(judge(r, "view_image", { path: "plots/batch3.png" })).toEqual(ok)
  expect(judge(NO_TOOLS, "view_image", { path: "x.png" }).allow).toBe(false)
  // still only its own onyx research command
  expect(judge(r, "Bash", sh("cat x && onyx research propose y")).allow).toBe(false)
})

test("a read that writes or runs a program is refused", () => {
  for (const c of [
    "sed -i 's/a/b/' model.py",
    "sed -n '1w out' model.py",
    "sed -n 'e python x.py' model.py",
    "sed -n -f script.sed model.py",
    "sed -n '1,5p' -i model.py",
    "find . -exec python {} ;",
    "find . -name x -delete",
    "find . -fprint out",
    "find * -name x",
    "rg --pre python x",
    "rg --pre=./x.sh y",
    "rg $FLAGS x",
    "python model.py",
    "sort -o x y",
  ])
    expect([c, onlyReads(c)]).toEqual([c, false])
  const r = readOnlyTools(["onyx research aspect *"])
  expect(judge(r, "Bash", sh("cat x > y")).allow).toBe(false)
  expect(judge(r, "Bash", sh("cat $(python x.py)")).allow).toBe(false)
  // an agent with no Read reads nothing with its shell
  expect(
    judge(
      { tools: ["Bash"], allow: ["Bash(onyx research *)"], mode: "dontAsk" },
      "Bash",
      sh("cat x")
    ).allow
  ).toBe(false)
})

test("a worker's edits stay in its directories", () => {
  const w = { ...workerTools(), writable: ["/runs/r/worktrees/a", "/runs/r/experiments/a"] }
  const patch = (...files: string[]) => ({
    command: `*** Begin Patch\n${files.map((f) => `*** Update File: ${f}\n@@\n-a\n+b`).join("\n")}\n*** End Patch`,
  })
  expect(
    patchPaths(
      "*** Begin Patch\n*** Add File: x.py\n+1\n*** Update File: y.py\n*** Move to: z.py\n"
    )
  ).toEqual(["x.py", "y.py", "z.py"])
  expect(judge(w, "apply_patch", patch("model.py"))).toEqual(ok)
  expect(
    judge(w, "apply_patch", patch("/runs/r/worktrees/a/sub/x.py", "/runs/r/experiments/a/notes.md"))
  ).toEqual(ok)
  for (const f of [
    "../b/model.py",
    "/home/u/.bashrc",
    "/runs/r/worktrees/ab/y",
    "/runs/r/state.json",
  ])
    expect([f, judge(w, "apply_patch", patch("model.py", f)).allow]).toEqual([f, false])
  expect(
    judge(w, "apply_patch", { command: "*** Begin Patch\n*** Move to: ../../x\n" }).allow
  ).toBe(false)
  expect(judge(w, "apply_patch", { command: "*** Begin Patch\n*** End Patch" }).allow).toBe(false)
  // rules with nowhere named (Claude Code's own, say) don't limit where
  expect(judge(workerTools(), "apply_patch", patch("/anywhere/x"))).toEqual(ok)
})

/** a worker's directories on disk (its worktree, its experiments' files) and a file beside them it mustn't read */
function confinedWorker() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "onyx-confine-")))
  const wt = join(root, "run", "worktrees", "a")
  const exp = join(root, "run", "workers", "a", "experiments")
  mkdirSync(join(wt, "src"), { recursive: true })
  mkdirSync(exp, { recursive: true })
  writeFileSync(join(wt, "model.py"), "x")
  writeFileSync(join(root, "heldout.csv"), "secret")
  // a link in its worktree to what's outside reads what's outside
  symlinkSync(join(root, "heldout.csv"), join(wt, "data.csv"))
  const rules = { ...workerTools(), readable: [wt, exp], writable: [wt, exp] }
  return { root, wt, exp, rules }
}

// held-out evaluation data, other projects and keys sit on the machine the workers run on
test("a worker's file tools read only its worktree and its experiments' files", () => {
  const { root, wt, exp, rules } = confinedWorker()
  for (const [tool, input] of [
    ["Read", { file_path: "model.py" }],
    ["Read", { file_path: join(wt, "src", "new.py") }],
    ["Read", { file_path: join(exp, "e1", "plot.png") }],
    ["Glob", { pattern: "**/*.py" }],
    ["Glob", { pattern: `${exp}/**/*.png` }],
    ["Grep", { pattern: "/etc/hosts", path: "src" }],
    ["view_image", { path: join(exp, "a.png") }],
  ] as const)
    expect([tool, input, judge(rules, tool, input, wt)]).toEqual([tool, input, ok])
  for (const [tool, input] of [
    ["Read", { file_path: "/etc/hosts" }],
    ["Read", { file_path: join(root, "heldout.csv") }],
    ["Read", { file_path: "../../../heldout.csv" }],
    ["Read", { file_path: "data.csv" }],
    ["Read", { file_path: "~/.config/onyx/config.json" }],
    ["Glob", { pattern: "/etc/*" }],
    ["Glob", { pattern: "../../**/*.csv" }],
    ["Glob", { pattern: "*.py", path: root }],
    ["Grep", { pattern: "x", path: "/etc" }],
    ["view_image", { path: "/Users/someone/Desktop/a.png" }],
  ] as const)
    expect([tool, input, judge(rules, tool, input, wt).allow]).toEqual([tool, input, false])
})

test("a worker's shell reads only its directories too", () => {
  const { exp, wt, rules } = confinedWorker()
  for (const c of [
    "cat model.py",
    "ls",
    "ls -la src",
    `cat ${exp}/e1/log.txt`,
    "cd src && ls && cat ../model.py",
    `grep -rn "/api/v1" src`,
    "onyx research run bench x | tail -30",
    "wc -l model.py src/*.py",
    "head -n 5 model.py; echo $?",
    `onyx research note 'costs $HOME nothing'`,
  ])
    expect([c, judge(rules, "Bash", sh(c), wt)]).toEqual([c, ok])
  for (const c of [
    "cat /etc/hosts",
    "head -n 5 /etc/hosts",
    "tail ../../../heldout.csv",
    "cat data.csv",
    "ls /",
    "ls ~",
    "ls ~/.ssh",
    "cd /etc && cat hosts",
    "cd .. && cat ../heldout.csv",
    "cd",
    "grep -r token /Users",
    "grep -f /etc/hosts model.py",
    "grep -e x -- /etc/hosts",
    "tail -n1 -f/etc/hosts",
    "cat .*/heldout.csv",
    "cat $HOME/.netrc",
    "wc -l ../*",
  ])
    expect([c, judge(rules, "Bash", sh(c), wt).allow]).toEqual([c, false])
  expect(judge(rules, "Bash", sh("cat /etc/hosts"), wt)).toEqual({
    allow: false,
    reason: "`/etc/hosts` is outside the directories this agent reads",
  })
})

// its environment holds only what it needs, but a variable is never the agent's to print
test("no variable is expanded: echo $SECRET, or one in a note", () => {
  const { wt, rules } = confinedWorker()
  for (const c of [
    "echo $SECRET",
    "echo ${ANTHROPIC_API_KEY}",
    'echo "$CLAUDE_CODE_OAUTH_TOKEN"',
    'onyx research note "found $GH_TOKEN"',
    "echo ok; echo $1",
  ])
    expect([c, judge(rules, "Bash", sh(c), wt).allow]).toEqual([c, false])
  expect(expandsVariable("echo $?")).toBe(false)
  expect(expandsVariable("echo '$X'")).toBe(false)
  expect(expandsVariable("echo \\$X")).toBe(false)
  expect(expandsVariable("echo costs $ 5")).toBe(false)
})

// a rule like `ls*` lets `lsof` run, and `echo*` `echo$X`
test("a read helper's rule matches that command, not one that starts the same", () => {
  const { wt, rules } = confinedWorker()
  for (const c of ["lsof -i", "echo$X", "catx model.py", "git statusx", "git log", "git status"])
    expect([c, judge(rules, "Bash", sh(c), wt).allow]).toEqual([
      c,
      c === "git log" || c === "git status",
    ])
})

test("git reads its repository: no --no-index, no --output, no external diff", () => {
  const { wt, rules } = confinedWorker()
  for (const c of [
    "git diff HEAD~1 -- src",
    "git show HEAD:model.py",
    "git log --oneline -5",
    "git diff --stat",
  ])
    expect([c, judge(rules, "Bash", sh(c), wt)]).toEqual([c, ok])
  for (const c of [
    "git diff --no-index /etc/hosts model.py",
    "git diff --no-index -- ../../../heldout.csv model.py",
    "git log -p --output=../../x",
    "git log --output ../../x",
    "git diff -O/etc/hosts",
    "git show --ext-diff HEAD",
  ])
    expect([c, judge(rules, "Bash", sh(c), wt).allow]).toEqual([c, false])
})

// a `.git` file pointed at a config of its own would run its program on the next `git status`
test("no edit to git's metadata or a coding agent's settings, even in the worktree", () => {
  const { wt, rules } = confinedWorker()
  for (const f of [
    ".git",
    ".git/config",
    "src/.git/config",
    ".claude/settings.json",
    ".codex/config.toml",
  ])
    expect([f, judge(rules, "Write", { file_path: f, content: "x" }, wt).allow]).toEqual([f, false])
  expect(judge(rules, "Write", { file_path: "onyx-state.md", content: "x" }, wt)).toEqual(ok)
  expect(judge(rules, "Edit", { file_path: join(wt, "data.csv") }, wt).allow).toBe(false)
})

test("a command runs where the agent is: the hook's cwd, Codex's workdir", () => {
  const { root, wt, rules } = confinedWorker()
  const dir = mkdtempSync(join(tmpdir(), "onyx-gate-"))
  const path = join(dir, "rules.json")
  writeFileSync(path, JSON.stringify(rules))
  const call = (tool_input: object, cwd?: string) =>
    runGate(path, JSON.stringify({ tool_name: "Bash", tool_input, cwd })).exit
  expect(call({ command: "cat model.py" }, wt)).toBe(0)
  expect(call({ command: "cat ../../../heldout.csv" }, wt)).toBe(2)
  expect(call({ command: "cat model.py", workdir: root })).toBe(2)
  expect(call({ command: "cat model.py", workdir: wt })).toBe(0)
})
