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
}))
vi.mock("vscode", () => ({
  Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath }) },
  workspace: {
    textDocuments: [],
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

it("plays through, typing the todos API", async () => {
  const { editor, controller } = setup({ [SERVER]: INITIAL_SERVER })
  await controller.start()
  const current = {}
  for (const batch of SCRIPT) {
    const report = await until(stepScript(controller, batch, current))
    expect(report.batches.filter((b) => b.status !== "completed")).toEqual([])
  }
  const report = await until(controller.step([]))
  expect(report.batches.filter((b) => b.status !== "completed")).toEqual([])

  expect(editor.text(TODOS)).toBe(`export interface Todo {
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
`)
  expect(editor.text(SERVER)).toBe(`import express from "express";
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
`)
}, 60_000)

it("asks before replacing demo files the programmer has changed", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const root = "/work"
  const server = nodePath.join(root, SERVER)
  const todos = nodePath.join(root, TODOS)
  // The demo stops right away: only what it does to the files before it starts matters here.
  const controller = { isActive: false, start: vi.fn(async () => { throw new Error("stopped") }) }
  const play = () => playDemo(controller as unknown as Controller, root)
  mock.files.clear()
  mock.asked = []

  // Nothing there yet, or only the demo's own files: no question.
  await play()
  expect(mock.asked).toEqual([])
  expect(mock.files.get(server)).toBe(INITIAL_SERVER)
  mock.files.set(todos, "")
  await play()
  expect(mock.asked).toEqual([])
  expect(mock.files.has(todos)).toBe(false)

  // The programmer's own server.ts: kept unless they say otherwise.
  mock.files.set(server, "my server")
  mock.answer = undefined
  await play()
  expect(mock.asked).toHaveLength(1)
  expect(mock.files.get(server)).toBe("my server")
  expect(controller.start).toHaveBeenCalledTimes(2)

  mock.files.set(todos, "my todos")
  mock.answer = "Replace"
  await play()
  expect(mock.asked).toHaveLength(2)
  expect(mock.files.get(server)).toBe(INITIAL_SERVER)
  expect(mock.files.has(todos)).toBe(false)
  expect(controller.start).toHaveBeenCalledTimes(3)
})
