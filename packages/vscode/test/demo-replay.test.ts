// Replaying the demo over what it left itself needs no question.

// The scripted demo, played against the fake editor: every batch completes, and the code comes out right.

import * as nodePath from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Controller } from "@ai-pair/core"
import { setup, until } from "../../core/test/fake"
import { INITIAL_SERVER, playDemo, SCRIPT, SERVER, stepScript, TODOS } from "../src/demo"

const mock = vi.hoisted(() => ({
  files: new Map<string, string>(),
  answer: undefined as string | undefined,
  asked: [] as string[],
  documents: [] as { uri: { scheme: string; fsPath: string }; isDirty: boolean; getText: () => string }[],
}))
vi.mock("vscode", () => ({
  Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath }) },
  workspace: {
    get textDocuments() { return mock.documents },
    fs: {
      readFile: async (uri: { fsPath: string }) => {
        const text = mock.files.get(uri.fsPath)
        if (text === undefined) throw new Error("ENOENT")
        return new TextEncoder().encode(text)
      },
      writeFile: async (uri: { fsPath: string }, data: Uint8Array) => void mock.files.set(uri.fsPath, new TextDecoder().decode(data)),
      delete: async (uri: { fsPath: string }) => {
        if (!mock.files.delete(uri.fsPath)) throw new Error("ENOENT")
      },
      createDirectory: async () => {},
    },
  },
  window: {
    showWarningMessage: async (message: string) => {
      mock.asked.push(message)
      return mock.answer
    },
  },
}))

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it("playing again over what the demo itself left doesn't ask", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const root = "/work"
  const server = nodePath.join(root, SERVER)
  const todos = nodePath.join(root, TODOS)
  mock.files.clear()
  mock.asked = []
  mock.documents = []
  const controller = {
    isActive: false,
    start: vi.fn(async () => {
      mock.files.set(server, "server as the demo left it")
      mock.files.set(todos, "todos as the demo left them")
      throw new Error("stopped")
    }),
  }
  await playDemo(controller as unknown as Controller, root)
  await playDemo(controller as unknown as Controller, root)
  expect(mock.asked).toEqual([])
  expect(controller.start).toHaveBeenCalledTimes(2)
})
