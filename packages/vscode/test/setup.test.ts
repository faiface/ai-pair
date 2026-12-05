// The launcher: runs the relay whatever its path holds, and is rewritten only when it changes.

import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

vi.mock("vscode", () => ({}))
import { launcherScript, writeLauncher } from "../src/setup"

let home: string
const saved = process.env.AI_PAIR_HOME
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pair-setup-"))
  process.env.AI_PAIR_HOME = path.join(home, "ai-pair")
})
afterEach(() => {
  if (saved === undefined) delete process.env.AI_PAIR_HOME
  else process.env.AI_PAIR_HOME = saved
  fs.rmSync(home, { recursive: true, force: true })
})

/** An extension folder at `name`, whose relay prints its arguments. */
function extension(name: string): string {
  const dir = path.join(home, name)
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true })
  fs.writeFileSync(path.join(dir, "dist", "relay.js"), "console.log(JSON.stringify(process.argv.slice(2)))\n")
  return dir
}

it.skipIf(process.platform === "win32")("runs the relay from a path the shell would otherwise expand", () => {
  const launcher = writeLauncher(extension(`it's $HOME "quoted" \`date\` \\ here`))
  const out = execFileSync(launcher, ["a b", "$HOME"], { encoding: "utf8" })
  expect(JSON.parse(out)).toEqual(["a b", "$HOME"])
})

it("rewrites the launcher only when it changes", () => {
  const first = extension("one")
  const launcher = writeLauncher(first)
  const written = fs.statSync(launcher)
  writeLauncher(first)
  expect(fs.statSync(launcher).ino).toBe(written.ino)
  expect(fs.statSync(launcher).mtimeMs).toBe(written.mtimeMs)
  writeLauncher(extension("two"))
  expect(fs.readFileSync(launcher, "utf8")).toContain(path.join(home, "two"))
  expect(fs.readdirSync(path.dirname(launcher))).toEqual([path.basename(launcher)])
  if (process.platform !== "win32") expect(fs.statSync(launcher).mode & 0o777).toBe(0o755)
})

it("escapes percent signs for cmd", () => {
  expect(launcherScript("win32", "C:\\VS Code\\Code.exe", "C:\\100% sure\\dist\\relay.js")).toBe(
    `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"C:\\VS Code\\Code.exe" "C:\\100%% sure\\dist\\relay.js" %*\r\n`,
  )
})
