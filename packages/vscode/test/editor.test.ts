import { beforeEach, expect, it, vi } from "vitest"
import type { Controller } from "@ai-pair/core"

const mock = vi.hoisted(() => ({
  folders: [] as { uri: { fsPath: string } }[],
  documents: [] as unknown[],
  visible: [] as unknown[],
  active: undefined as unknown,
  changed: undefined as ((event: unknown) => void) | undefined,
  activated: undefined as ((editor: unknown) => void) | undefined,
}))
vi.mock("vscode", () => {
  const subscribe = () => ({ dispose() {} })
  return {
    ThemeColor: class { constructor(public id: string) {} },
    Range: class { constructor(public start: unknown, public end: unknown) {} },
    DecorationRangeBehavior: { ClosedClosed: 1 },
    workspace: {
      get workspaceFolders() { return mock.folders },
      get textDocuments() { return mock.documents },
      onDidOpenTextDocument: subscribe,
      onDidCloseTextDocument: subscribe,
      onDidChangeTextDocument: (callback: (event: unknown) => void) => { mock.changed = callback; return subscribe() },
    },
    window: {
      get visibleTextEditors() { return mock.visible },
      get activeTextEditor() { return mock.active },
      createTextEditorDecorationType: subscribe,
      onDidCloseTerminal: subscribe,
      onDidStartTerminalShellExecution: subscribe,
      onDidEndTerminalShellExecution: subscribe,
      onDidChangeActiveTextEditor: (callback: (editor: unknown) => void) => { mock.activated = callback; return subscribe() },
      onDidChangeTextEditorVisibleRanges: subscribe,
      onDidChangeVisibleTextEditors: subscribe,
      onDidChangeTextEditorSelection: subscribe,
    },
  }
})
import { VsCodeEditor } from "../src/editor"

beforeEach(() => {
  mock.folders = [{ uri: { fsPath: "/work/A" } }, { uri: { fsPath: "/work/B" } }]
  mock.documents = []
  mock.visible = []
  mock.active = undefined
  mock.changed = undefined
  mock.activated = undefined
})

function edited(file: string, involves: (file: string) => boolean) {
  let text = "hello"
  const doc = { uri: { scheme: "file", fsPath: file }, isDirty: true, getText: () => text }
  mock.documents = [doc]
  const editor = new VsCodeEditor("/work/A", "Agent")
  const userEdit = vi.fn()
  editor.controller = { userEdit, involves, isActive: true } as unknown as Controller
  editor.snapshot()
  text = "// mine\nhello"
  mock.changed!({ document: doc, contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: "// mine\n" }] })
  editor.dispose()
  return { userEdit, text }
}

it.each(["/work/A/x.txt", "/work/B/x.txt"])("reports programmer edits in workspace file %s", (file) => {
  const { userEdit, text } = edited(file, () => false)
  expect(userEdit).toHaveBeenCalledWith(file, "hello", text, [{ offset: 0, deleteLength: 0, text: "// mine\n" }])
})

it("reports edits outside the workspace only in files the session works with", () => {
  expect(edited("/outside/x.txt", () => false).userEdit).not.toHaveBeenCalled()
  expect(edited("/outside/x.txt", (file) => file === "/outside/x.txt").userEdit).toHaveBeenCalled()
})

it("names files relative to the first folder only", () => {
  const editor = new VsCodeEditor("/work/A", "Agent")
  expect(editor.displayPath("/work/A/src/x.ts")).toBe("src/x.ts")
  expect(editor.displayPath("/work/B/x.ts")).toBe("/work/B/x.ts")
  expect(editor.displayPath("/outside/x.ts")).toBe("/outside/x.ts")
  editor.dispose()
})

it("shares selections from every current workspace root, including folders added later", () => {
  mock.folders = [{ uri: { fsPath: "/work/A" } }]
  const document = { uri: { scheme: "file", fsPath: "/work/B/x.txt" }, getText: () => "hello" }
  const selected = { document, setDecorations() {}, selection: { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }
  mock.active = selected
  mock.visible = [selected]
  const editor = new VsCodeEditor("/work/A", "Agent")
  expect(editor.programmerSelection()).toBeUndefined()
  mock.folders.push({ uri: { fsPath: "/work/B" } })
  expect(editor.programmerSelection()?.file).toBe("/work/B/x.txt")
  mock.folders.pop()
  expect(editor.programmerSelection()).toBeUndefined()
  editor.dispose()
})

// A diff view of a file, against git's version, opens a document with the file's path but the
// `git` scheme: the agent must never read, edit or draw in that one.
it("works with the file, not a diff's other side with the same path", async () => {
  const file = "/work/A/x.ts"
  const position = (offset: number) => ({ offset })
  const git = { uri: { scheme: "git", fsPath: file }, isDirty: true, getText: () => "old", positionAt: position }
  const real = { uri: { scheme: "file", fsPath: file }, isDirty: false, getText: () => "new", positionAt: position }
  mock.documents = [git, real]
  const drawn = (document: unknown) => {
    const marks: unknown[][] = []
    return { document, marks, setDecorations: (_: unknown, ranges: unknown[]) => marks.push(ranges) }
  }
  const gitView = drawn(git)
  const realView = drawn(real)
  mock.visible = [gitView, realView]
  const editor = new VsCodeEditor("/work/A", "Agent")
  expect(await editor.isDirty(file)).toBe(false)
  expect(await editor.getText(file)).toBe("new")
  editor.renderCursor({ file, offset: 0, selection: null } as never, "typing", "cursor")
  expect(gitView.marks.some((ranges) => ranges.length > 0)).toBe(false)
  expect(realView.marks.some((ranges) => ranges.length > 0)).toBe(true)
  editor.dispose()
})

it("pauses as away when the programmer switches to a diff's other side of the file the view follows", () => {
  const file = "/work/A/x.ts"
  const position = (offset: number) => ({ offset })
  const real = { uri: { scheme: "file", fsPath: file }, getText: () => "new", positionAt: position }
  const git = { uri: { scheme: "git", fsPath: file }, getText: () => "old", positionAt: position }
  const view = (document: unknown) => ({ document, setDecorations() {}, selection: { isEmpty: true }, visibleRanges: [] })
  mock.documents = [git, real]
  const editor = new VsCodeEditor("/work/A", "Agent")
  const pause = vi.fn()
  editor.controller = { pause, isActive: true } as unknown as Controller
  editor.renderCursor({ file, offset: 0, selection: null } as never, "typing", "cursor")
  // The file itself: the view still follows it.
  mock.activated!(view(real))
  expect(pause).not.toHaveBeenCalled()
  mock.activated!(view(git))
  expect(pause).toHaveBeenCalledWith("away")
  editor.dispose()
})

it("keeps no copy of documents, and reads none, outside a session", () => {
  const getText = vi.fn(() => "hello")
  const doc = { uri: { scheme: "file", fsPath: "/work/A/x.txt" }, isDirty: true, getText }
  mock.documents = [doc]
  const editor = new VsCodeEditor("/work/A", "Agent")
  const controller = { isActive: false, userEdit: vi.fn(), otherEdit: vi.fn(), involves: () => false }
  editor.controller = controller as unknown as Controller
  mock.changed!({ document: doc, contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: "x" }] })
  expect(getText).not.toHaveBeenCalled()
  expect(controller.userEdit).not.toHaveBeenCalled()

  // A session starts: from now on, documents are mirrored and edits reported.
  controller.isActive = true
  editor.snapshot()
  expect(getText).toHaveBeenCalledTimes(1)
  getText.mockReturnValue("xhello")
  mock.changed!({ document: doc, contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: "x" }] })
  expect(controller.userEdit).toHaveBeenCalledWith("/work/A/x.txt", "hello", "xhello", [{ offset: 0, deleteLength: 0, text: "x" }])

  // It ends: the copies go with the first change after it.
  controller.isActive = false
  mock.changed!({ document: doc, contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: "y" }] })
  expect(getText).toHaveBeenCalledTimes(2)
  expect((editor as unknown as { mirror: Map<string, string> }).mirror.size).toBe(0)
  editor.dispose()
})
