// A diff's git side shares the file's path, but isn't the file; and outside a session, nothing is copied.

import { beforeEach, expect, it, vi } from "vitest"
import type { Controller } from "@ai-pair/core"

const mock = vi.hoisted(() => ({
  folders: [] as { uri: { fsPath: string } }[],
  documents: [] as unknown[],
  visible: [] as unknown[],
  active: undefined as unknown,
  handlers: {} as Record<string, (event: any) => void>,
}))
vi.mock("vscode", () => {
  const on = (name: string) => (callback: (event: unknown) => void) => { mock.handlers[name] = callback; return { dispose() {} } }
  const subscribe = () => ({ dispose() {} })
  return {
    ThemeColor: class { constructor(public id: string) {} },
    Range: class { constructor(public start: unknown, public end: unknown) {} },
    DecorationRangeBehavior: { ClosedClosed: 1 },
    workspace: {
      get workspaceFolders() { return mock.folders },
      get textDocuments() { return mock.documents },
      onDidOpenTextDocument: on("open"),
      onDidCloseTextDocument: subscribe,
      onDidChangeTextDocument: on("change"),
    },
    window: {
      get visibleTextEditors() { return mock.visible },
      get activeTextEditor() { return mock.active },
      createTextEditorDecorationType: subscribe,
      onDidCloseTerminal: subscribe,
      onDidStartTerminalShellExecution: subscribe,
      onDidEndTerminalShellExecution: subscribe,
      onDidChangeActiveTextEditor: on("active"),
      onDidChangeTextEditorVisibleRanges: on("scroll"),
      onDidChangeVisibleTextEditors: subscribe,
      onDidChangeTextEditorSelection: subscribe,
    },
  }
})
import { VsCodeEditor } from "../src/editor"

beforeEach(() => {
  mock.folders = [{ uri: { fsPath: "/work/A" } }]
  mock.documents = []
  mock.visible = []
  mock.handlers = {}
})

const file = "/work/A/x.ts"
const position = () => ({ line: 50 })
const git = { uri: { scheme: "git", fsPath: file }, isDirty: false, getText: () => "old", positionAt: position }
const real = { uri: { scheme: "file", fsPath: file }, isDirty: false, getText: () => "new", positionAt: position }

function following() {
  const editor = new VsCodeEditor("/work/A", "Agent")
  const pause = vi.fn()
  editor.controller = { pause, isActive: true, involves: () => false } as unknown as Controller
  editor.renderCursor({ file, offset: 0, selection: null } as never, "typing", "cursor")
  return { editor, pause }
}

it("switching to a diff's git side of the followed file pauses as away", () => {
  const { editor, pause } = following()
  mock.handlers.active!({ document: git, selection: { isEmpty: true }, visibleRanges: [] })
  expect(pause).toHaveBeenCalledWith("away")
  editor.dispose()
})

it("scrolling a diff's git side doesn't pause as away", () => {
  const { editor, pause } = following()
  const range = { start: { line: 0 }, end: { line: 10 } }
  mock.handlers.scroll!({ textEditor: { document: git, visibleRanges: [range] }, visibleRanges: [range] })
  expect(pause).not.toHaveBeenCalled()
  editor.dispose()
})

it("opening a document outside a session keeps no copy", () => {
  const editor = new VsCodeEditor("/work/A", "Agent")
  editor.controller = { isActive: false } as unknown as Controller
  const getText = vi.fn(() => "x")
  mock.handlers.open!({ uri: { scheme: "file", fsPath: file }, getText })
  expect(getText).not.toHaveBeenCalled()
  editor.dispose()
})
