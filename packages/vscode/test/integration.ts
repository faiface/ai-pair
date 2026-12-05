// Runs inside a real VS Code (see scripts/integration.sh): plays the demo and checks the result,
// then that changes the programmer didn't make are reported as not theirs, interrupting only batches
// planned against the text before them, and that a programmer edit interrupts, with an exact report.

import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import * as vscode from "vscode"
import type { Api } from "../src/extension"

const EXPECTED_TODOS = `export interface Todo {
  id: number;
  title: string;
  done: boolean;
}

const todos: Todo[] = [];
let nextId = 1;

export function createTodo(title: string): Todo {
  const todo = { id: nextId++, title, done: false };
  todos.push(todo);
  return todo;
}

export function listTodos(): Todo[] {
  return todos;
}
`

const EXPECTED_SERVER = `import express from "express";
import { createTodo, listTodos } from "./todos";

const app = express();
app.use(express.json());

app.post("/todos", (req, res) => {
  const todo = createTodo(req.body.title);
  res.status(201).json(todo);
});

app.get("/todos", (req, res) => {
  res.json(listTodos());
});

app.listen(3000, () => console.log("Listening on http://localhost:3000"));
`

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Inserts text as the programmer would, while the agent may be typing into the same document. VS Code
 * rejects an extension's edit made against a version the document has moved past, which the agent's
 * next keystroke may do at any moment; the programmer typing would simply go through, so try again.
 */
async function insertAsProgrammer(uri: vscode.Uri, position: vscode.Position, text: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const edit = new vscode.WorkspaceEdit()
    edit.insert(uri, position, text)
    if (await vscode.workspace.applyEdit(edit)) return
    await sleep(5)
  }
  assert.fail("VS Code kept rejecting the programmer's edit")
}

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension("michalstrba.ai-pair")
  assert.ok(ext, "extension not found")
  const api = (await ext.activate()) as Api
  const root = vscode.workspace.workspaceFolders![0]!.uri.fsPath
  const file = (name: string) => path.join(root, name)
  const buffer = async (name: string) => (await vscode.workspace.openTextDocument(file(name))).getText()
  const disk = async (name: string) =>
    new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.file(file(name))))

  // The demo, sped up. If our own edits were mistaken for the programmer's, it would stop early.
  api.controller.setSpeed(20)
  const started = Date.now()
  await api.playDemo()
  console.log(`demo played in ${Date.now() - started} ms`)
  assert.equal(await buffer("ai-pair-demo/src/todos.ts"), EXPECTED_TODOS)
  assert.equal(await buffer("ai-pair-demo/src/server.ts"), EXPECTED_SERVER)
  assert.equal(await disk("ai-pair-demo/src/server.ts"), EXPECTED_SERVER, "saved after each batch")

  // Changes the programmer didn't make are reported, without interrupting: a tool writing to another file...
  const c = api.controller
  c.setSpeed(1)
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 100 && !done(); i++) await sleep(50)
    assert.ok(done(), "timed out")
  }
  // The save participant below trims trailing whitespace. The setting reaches it some time after
  // `update` resolves, so set it now, outside a session, and wait until a save does trim. Nothing the
  // agent types before that part has trailing whitespace.
  await vscode.workspace.getConfiguration("files").update("trimTrailingWhitespace", true, vscode.ConfigurationTarget.Global)
  fs.writeFileSync(file("trim-probe.txt"), "")
  const probe = await vscode.workspace.openTextDocument(file("trim-probe.txt"))
  for (let i = 0; ; i++) {
    const edit = new vscode.WorkspaceEdit()
    edit.replace(probe.uri, new vscode.Range(0, 0, probe.lineCount, 0), "x   ")
    await vscode.workspace.applyEdit(edit)
    await probe.save()
    if (probe.getText() === "x") break
    assert.ok(i < 100, "trimming on save never took effect")
    await sleep(50)
  }
  fs.writeFileSync(file("other.txt"), "before\n")
  const other = await vscode.workspace.openTextDocument(file("other.txt"))
  await c.start("other edits")
  await c.step([{ move: { file: "tool.txt", line: 1, to: "line_end" } }, { type_fast: `${"x".repeat(200)}▌` }])
  const queued = c.step([{ type: "abc▌" }])
  await sleep(1500)
  fs.writeFileSync(file("other.txt"), "after\n")
  await until(() => other.getText() === "after\n")
  const first = await queued
  assert.deepEqual(first.batches.map((b) => b.status), ["completed"])
  assert.deepEqual(first.events, [{ kind: "edit", file: "other.txt", diff: "@@ -1,1 +1,1 @@\n-before\n+after", by: "other" }])
  const toolDone = await c.step([])
  assert.deepEqual(toolDone.batches.map((b) => b.status), ["completed"])

  // ...and a save participant, trimming what the agent typed when its batch is saved: its change isn't
  // the programmer's, and the batch queued behind it, planned against the untrimmed text, is discarded.
  await c.step([{ type: "\nend   ▌" }])
  const trimmed = await c.step([{ type: "!▌" }])
  const trimDone = await c.step([])
  await vscode.workspace.getConfiguration("files").update("trimTrailingWhitespace", undefined, vscode.ConfigurationTarget.Global)
  assert.deepEqual([...trimmed.batches, ...trimDone.batches].map((b) => b.status), ["completed", "discarded"])
  assert.deepEqual([...trimmed.events, ...trimDone.events].map((e) => e.kind === "edit" && `${e.file} ${e.by}`), ["tool.txt other"])
  assert.ok((await buffer("tool.txt")).endsWith("abc\nend"))
  await c.end()
  console.log("changes by others are reported as theirs")

  // A programmer edit mid-typing interrupts, and the report shows exactly what was typed.
  const alphabet = "abcdefghijklmnopqrstuvwxyz"
  await c.start("interrupt test")
  await c.step([{ move: { file: "scratch.ts", line: 1, to: "line_end" } }, { type: `${alphabet}▌` }])
  const pending = c.step([{ type: "!▌" }])
  // Past the pauses around moving into a new file (~1 s), and into the typing.
  await sleep(1500)
  const doc = await vscode.workspace.openTextDocument(file("scratch.ts"))
  await insertAsProgrammer(doc.uri, new vscode.Position(0, 0), "// mine\n")

  const report = await pending
  const [typing, next] = report.batches
  assert.equal(typing?.status, "interrupted")
  // What's left of the cut `type` comes back first, ready to resubmit.
  const rest = typing.unplayed?.[0]
  const left = rest && "type" in rest ? rest.type.replace("▌", "") : ""
  const typed = alphabet.slice(0, alphabet.length - left.length)
  assert.ok(typed.length > 0 && left.length > 0 && alphabet.endsWith(left), `left: ${JSON.stringify(left)}`)
  assert.equal(next?.status, "discarded")
  assert.equal(report.events[0]?.kind, "edit")
  assert.equal(doc.getText(), "// mine\n" + typed)
  assert.deepEqual(typing.code, {
    file: "scratch.ts",
    lines: [
      { number: 1, text: "// mine" },
      { number: 2, text: typed + "▌" },
    ],
    end: { final_newline: false },
  })
  await c.end()
  console.log(`interrupted after typing ${JSON.stringify(typed)}`)

  // A second workspace folder must report edits just like the first one does.
  const secondRoot = fs.mkdtempSync(path.join(path.dirname(root), "second-"))
  assert.ok(vscode.workspace.updateWorkspaceFolders(vscode.workspace.workspaceFolders!.length, 0, {
    uri: vscode.Uri.file(secondRoot), name: "Second root",
  }))
  await until(() => vscode.workspace.workspaceFolders!.some((folder) => folder.uri.fsPath === secondRoot))
  const secondFile = path.join(secondRoot, "scratch.ts")
  await c.start("multi-root interrupt test", secondRoot)
  await c.step([{ move: { file: "scratch.ts", line: 1, to: "line_end" } }, { type: `${alphabet}▌` }])
  const secondPending = c.step([{ type: "!▌" }])
  await sleep(1500)
  const secondDoc = await vscode.workspace.openTextDocument(secondFile)
  await insertAsProgrammer(secondDoc.uri, new vscode.Position(0, 0), "// mine\n")
  const secondReport = await secondPending
  assert.equal(secondReport.batches[0]?.status, "interrupted")
  assert.equal(secondReport.batches[1]?.status, "discarded")
  assert.equal(secondReport.events[0]?.kind, "edit")
  const secondRest = secondReport.batches[0]?.unplayed?.[0]
  const secondLeft = secondRest && "type" in secondRest ? secondRest.type.replace("▌", "") : ""
  const secondTyped = alphabet.slice(0, alphabet.length - secondLeft.length)
  assert.ok(secondTyped.length > 0 && secondLeft.length > 0 && alphabet.endsWith(secondLeft))
  assert.equal(secondDoc.getText(), "// mine\n" + secondTyped)
  await c.end()
  console.log("multi-root programmer edits interrupt playback")

  // Edits to a file outside the workspace stay private, unless the session works with that file.
  const outsideDir = fs.mkdtempSync(path.join(path.dirname(root), "outside-"))
  const outsideFile = path.join(outsideDir, "notes.txt")
  fs.writeFileSync(outsideFile, "private\n")
  const outsideDoc = await vscode.workspace.openTextDocument(outsideFile)
  await c.start("outside edits")
  const privateStep = await c.step([{ move: { file: "private.ts", line: 1, to: "line_end" } }, { type: `${alphabet}▌` }])
  assert.equal(privateStep.rejected, undefined)
  // Still typing when the programmer edits the private file: the batch must complete regardless.
  const privatePending = c.step([])
  await sleep(1500)
  await insertAsProgrammer(outsideDoc.uri, new vscode.Position(0, 0), "secret ")
  const privateReport = await privatePending
  assert.deepEqual(privateReport.batches.map((b) => b.status), ["completed"])
  assert.deepEqual(privateReport.events, [])
  await c.read(outsideFile)
  await insertAsProgrammer(outsideDoc.uri, new vscode.Position(0, 0), "shared ")
  const sharedReport = await c.step([])
  assert.deepEqual(sharedReport.events.map((e) => e.kind === "edit" && `${e.file} ${e.by}`), [`${outsideFile} programmer`])
  await c.end()
  console.log("edits outside the workspace are reported only for files the session works with")

  // A document of another scheme with a file's path, like a diff's git side: the agent reads and edits
  // the file's own document, never that one, though it was opened first, and is the one in view.
  const samePath = file("same.ts")
  fs.writeFileSync(samePath, "the file\n")
  const provider = vscode.workspace.registerTextDocumentContentProvider("aipair-test", { provideTextDocumentContent: () => "not the file\n" })
  const decoyUri = vscode.Uri.file(samePath).with({ scheme: "aipair-test" })
  assert.equal(decoyUri.fsPath, vscode.Uri.file(samePath).fsPath)
  const decoy = await vscode.workspace.openTextDocument(decoyUri)
  await vscode.workspace.openTextDocument(samePath)
  await vscode.window.showTextDocument(decoy)
  c.setSpeed(5)
  await c.start("same path")
  assert.deepEqual((await c.read("same.ts")).lines.map((l) => l.text), ["the file"])
  const sameStep = await c.step([{ move: { file: "same.ts", line: 1, to: "line_end" } }, { type: " edited▌" }])
  assert.equal(sameStep.rejected, undefined)
  const sameDone = await c.step([])
  assert.deepEqual([...sameStep.batches, ...sameDone.batches].map((b) => b.status), ["completed"])
  assert.equal(await buffer("same.ts"), "the file edited\n")
  assert.equal(decoy.getText(), "not the file\n")
  await c.end()
  provider.dispose()
  console.log("a document of another scheme with a file's path is left alone")

  // Commands run in a terminal of the agent's own, again once it's idle, but not one where the
  // programmer has started something since.
  await vscode.workspace.getConfiguration("aiPair").update("confirmCommands", false, vscode.ConfigurationTarget.Global)
  // The shell starts without the developer's startup files, which may get in the way of shell
  // integration (ble.sh does): it's VS Code's own integration being tested, not theirs.
  const shellHome = fs.mkdtempSync(path.join(path.dirname(root), "shell-home-"))
  const terminalConfig = vscode.workspace.getConfiguration("terminal.integrated")
  for (const os of ["linux", "osx"]) await terminalConfig.update(`env.${os}`, { HOME: shellHome, ZDOTDIR: shellHome }, vscode.ConfigurationTarget.Global)
  const pairTerminals = () => vscode.window.terminals.filter((t) => t.name === "AI Pair")
  const runIn = async (command: string) => {
    const submitted = await c.step([{ run: command, wait: 10 }])
    const done = await c.step([])
    const runs = [...submitted.batches, ...done.batches].flatMap((b) => b.runs ?? [])
    assert.equal(runs.length, 1, JSON.stringify([submitted, done]))
    return runs[0]!
  }
  await c.start("terminals")
  const firstRun = await runIn("echo first-$((1+1))")
  if (firstRun.output.includes("output not captured")) {
    // Without shell integration nothing tells what runs in a terminal, so there's nothing to check.
    console.log("SKIPPED terminal reuse: this VS Code's terminal has no shell integration")
  } else {
    assert.match(firstRun.output, /first-2/)
    assert.equal(pairTerminals().length, 1)
    assert.match((await runIn("echo second")).output, /second/)
    assert.equal(pairTerminals().length, 1, "an idle terminal of the agent's is used again")
    const [busy] = pairTerminals()
    const started = new Promise<void>((resolve) => {
      const listener = vscode.window.onDidStartTerminalShellExecution((e) => {
        if (e.terminal !== busy) return
        listener.dispose()
        resolve()
      })
    })
    // The programmer starts something long in it, by hand.
    busy!.sendText("sleep 60")
    await started
    // In a new terminal, whose shell integration may come later than the run waits for it.
    assert.match((await runIn("echo third")).output, /third|output not captured/)
    assert.equal(pairTerminals().length, 2, "a terminal the programmer started something in isn't used")
    console.log("a terminal the programmer is using isn't reused")
  }
  await c.end()
  for (const t of pairTerminals()) t.dispose()
  await vscode.workspace.getConfiguration("aiPair").update("confirmCommands", undefined, vscode.ConfigurationTarget.Global)
  for (const os of ["linux", "osx"]) await terminalConfig.update(`env.${os}`, undefined, vscode.ConfigurationTarget.Global)

  // An agent connecting the way a harness does: the launcher, over stdio, from the project folder.
  await api.ready
  const transport = new StdioClientTransport({
    command: api.launcher,
    cwd: root,
    env: process.env as Record<string, string>,
  })
  const agent = new Client({ name: "integration", version: "0" })
  await agent.connect(transport)
  const tools = await agent.listTools()
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), ["end", "listen", "read", "start", "step"])
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await agent.callTool({ name, arguments: args })
    const content = result.content as { type: string; text: string }[]
    assert.ok(!result.isError, content[0]?.text ?? "tool error")
    return content[0]!.text
  }
  c.setSpeed(20)
  await tool("start", { task: "relay test" })
  await tool("step", { actions: [{ say: "Hello from the relay." }, { move: { file: "relay.txt", line: 1, to: "line_end" } }, { type: "typed via the relay▌" }] })
  const last = await tool("step", { actions: [] })
  assert.match(last, /Batch \d+ completed/)
  assert.equal(await buffer("relay.txt"), "typed via the relay")
  // A message larger than a handshake's limit, 4 KB: the editor raised it once the relay authenticated.
  const long = "word ".repeat(2000)
  await tool("step", { actions: [{ say: long }] })
  assert.match(await tool("step", { actions: [] }), /Batch \d+ completed/)
  await tool("end", { summary: "Bye." })
  await agent.close()
  console.log("relay session OK")
}
