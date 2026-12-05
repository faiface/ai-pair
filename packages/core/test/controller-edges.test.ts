// Edges of line tracking and long lines: changes by others seen by queued batches, and quotes cut to size.

import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { advance, setup, until } from "./fake"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const minified = "var a=1;".repeat(50_000) + "foo();"

it("a queued batch that looked at a file knows the lines a change by others makes there", async () => {
  const { editor, controller } = setup({ "a.ts": "", "b.ts": "one\ntwo\n" })
  await controller.start()
  await controller.read("b.ts")
  await until(controller.step([{ move: { file: "b.ts", line: 1, to: "line_end" } }, { move: { file: "a.ts", line: 1, to: "line_end" } }, { type: "abcdefghij▌" }]))
  await advance(400)
  editor.otherEdit("b.ts", 4, 0, "inserted\n")
  const content = await controller.read("b.ts")
  expect(content.lines[1]).toEqual({ number: 2, text: "inserted" })
  const report = await until(controller.step([{ move: { file: "b.ts", line: 2, at: "ins▌erted" } }]))
  expect(report.rejected).toBeUndefined()
})

it("quotes a long unseen line cut", async () => {
  const { controller } = setup({ "m.js": "short\n" + minified + "\n" })
  await controller.start()
  await controller.read("m.js", 1, 1)
  const report = await until(controller.step([{ move: { file: "m.js", line: 2, to: "line_end" } }]))
  expect(report.rejected).toBeDefined()
  expect(JSON.stringify(report).length).toBeLessThan(5000)
})

it("cuts a long line of a report's code that the cursor isn't on", async () => {
  const { controller } = setup({ "m.js": minified + "\nx\n" })
  await controller.start()
  await controller.read("m.js")
  await until(controller.step([{ move: { file: "m.js", line: 2, to: "line_end" } }]))
  const report = await until(controller.step([]))
  expect(JSON.stringify(report).length).toBeLessThan(5000)
})
