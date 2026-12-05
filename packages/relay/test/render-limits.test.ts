import { expect, it } from "vitest"
import { renderFile, renderReport } from "../src/render"

it("tells the agent to call `end` again when it timed out, instead of saying the session ended", () => {
  const waiting = renderReport({ batches: [], events: [], turn: "agent", waiting: true }, "end")
  expect(waiting).toMatch(/Call `end` again/)
  expect(waiting).not.toMatch(/has ended/)
  expect(renderReport({ batches: [], events: [], turn: "agent" }, "end")).toMatch(/The session has ended/)
})

it("says where a read was cut off, and where to read on from", () => {
  const text = renderFile({ file: "a.ts", dirty: false, lines: [{ number: 1, text: "a" }], next_line: 2 })
  expect(text).toMatch(/1  a\n   \(cut off here; `read` from line 2 for more\)$/)
})
