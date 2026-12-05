import { expect, it, vi } from "vitest"

const mock = vi.hoisted(() => ({
  started: undefined as ((event: unknown) => void) | undefined,
  ended: undefined as ((event: unknown) => void) | undefined,
  closed: undefined as ((terminal: unknown) => void) | undefined,
}))
vi.mock("vscode", () => {
  const subscribe = () => ({ dispose() {} })
  return {
    ThemeIcon: class { constructor(public id: string) {} },
    window: {
      onDidCloseTerminal: (callback: (terminal: unknown) => void) => { mock.closed = callback; return subscribe() },
      onDidStartTerminalShellExecution: (callback: (event: unknown) => void) => { mock.started = callback; return subscribe() },
      onDidEndTerminalShellExecution: (callback: (event: unknown) => void) => { mock.ended = callback; return subscribe() },
      createTerminal: (options: { cwd: string }) => ({ cwd: options.cwd, exitStatus: undefined, shellIntegration: undefined }),
    },
  }
})
import { PairTerminals } from "../src/terminal"

it("doesn't reuse a terminal in which the programmer started something", () => {
  const terminals = new PairTerminals()
  const acquire = (cwd: string) => (terminals as unknown as { acquire(cwd: string): { terminal: unknown } }).acquire(cwd).terminal
  const first = acquire("/work")
  expect(acquire("/work")).toBe(first)

  // The programmer runs a dev server in the agent's idle terminal, by hand.
  const execution = {}
  mock.started?.({ terminal: first, execution })
  const second = acquire("/work")
  expect(second).not.toBe(first)

  mock.ended?.({ terminal: first, execution, exitCode: 0 })
  expect(acquire("/work")).toBe(first)
  terminals.dispose()
})
