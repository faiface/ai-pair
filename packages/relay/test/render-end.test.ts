import { expect, it } from "vitest"
import { renderReport } from "../src/render"

it("tells the agent to call `end` again when it timed out, instead of saying the session ended", () => {
  const waiting = renderReport({ batches: [], events: [], turn: "agent", waiting: true }, "end")
  expect(waiting).toMatch(/Call `end` again/)
  expect(waiting).not.toMatch(/has ended/)
  expect(renderReport({ batches: [], events: [], turn: "agent" }, "end")).toMatch(/The session has ended/)
})
