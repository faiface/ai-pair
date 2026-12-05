import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import WebSocket from "ws"
import { PROTOCOL_VERSION, handshakeNonce, handshakeProof } from "@ai-pair/protocol"
import { Bridge } from "../src/bridge"
import { Controller } from "../src/controller"
import { FakeEditor, FakePanel, testConfig } from "./fake"

let dir: string
let bridge: Bridge
let port: number
let token: string
let controller: Controller
let panel: FakePanel
const sockets: WebSocket[] = []
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pair-bridge-"))
  panel = new FakePanel()
  controller = new Controller(new FakeEditor(), panel, testConfig)
  bridge = new Bridge(controller, { dir, workspaceFolders: () => ["/project"] })
  await bridge.start()
  ;({ port, token } = JSON.parse(fs.readFileSync(bridge.file, "utf8")))
})
afterEach(() => {
  for (const ws of sockets.splice(0)) ws.terminate()
  bridge.dispose()
  fs.rmSync(dir, { recursive: true, force: true })
})
async function connect(): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  sockets.push(ws)
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject) })
  return ws
}
function message(ws: WebSocket): Promise<unknown> {
  return new Promise((resolve) => ws.once("message", (data) => resolve(JSON.parse(String(data)))))
}
/** Says hello as a relay, and returns the editor's challenge, checked, and the nonces. */
async function hello(ws: WebSocket): Promise<{ relay: string; editor: string }> {
  const relay = handshakeNonce()
  const reply = message(ws)
  ws.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION, nonce: relay }))
  const challenge = (await reply) as { type: string; nonce: string; proof: string }
  expect(challenge.type).toBe("challenge")
  expect(challenge.proof).toBe(handshakeProof(token, "editor", relay, challenge.nonce))
  return { relay, editor: challenge.nonce }
}
async function authenticate(ws: WebSocket): Promise<void> {
  const nonces = await hello(ws)
  const reply = message(ws)
  ws.send(JSON.stringify({ type: "auth", proof: handshakeProof(token, "relay", nonces.relay, nonces.editor) }))
  await expect(reply).resolves.toEqual({ type: "welcome" })
}

it.each(["null", "[]", "42", '"hello"', "{", '{"type":"hello"}']) (
  "rejects malformed unauthenticated input %s without disrupting the server", async (input) => {
    const ws = await connect()
    const reply = message(ws)
    const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()))
    ws.send(input)
    await expect(reply).resolves.toEqual({ type: "rejected", reason: "Invalid pairing message." })
    await closed
    await authenticate(await connect())
  },
)

it("rejects a relay that can't prove it knows the token", async () => {
  const ws = await connect()
  const nonces = await hello(ws)
  const reply = message(ws)
  ws.send(JSON.stringify({ type: "auth", proof: handshakeProof("wrong", "relay", nonces.relay, nonces.editor) }))
  await expect(reply).resolves.toEqual({ type: "rejected", reason: "Authentication failed." })
})

it("doesn't take its own proof back as the relay's", async () => {
  const ws = await connect()
  const nonces = await hello(ws)
  const reply = message(ws)
  ws.send(JSON.stringify({ type: "auth", proof: handshakeProof(token, "editor", nonces.relay, nonces.editor) }))
  await expect(reply).resolves.toEqual({ type: "rejected", reason: "Authentication failed." })
})

it("tells a relay of another version why, even an old one that sends the token", async () => {
  const ws = await connect()
  const reply = message(ws)
  ws.send(JSON.stringify({ type: "hello", token: "old", protocolVersion: 3 }))
  await expect(reply).resolves.toMatchObject({ type: "rejected", reason: expect.stringMatching(/^Protocol version mismatch \(editor \d+, relay 3\)/) })
})

it.each([
  { type: "hello", protocolVersion: PROTOCOL_VERSION, nonce: "short" },
  { type: "call", id: 1, tool: "start", args: {} },
])("rejects a handshake that skips a step %#", async (input) => {
  const ws = await connect()
  const reply = message(ws)
  ws.send(JSON.stringify(input))
  await expect(reply).resolves.toEqual({ type: "rejected", reason: "Invalid pairing message." })
})

it.each([
  { type: "call", id: 0, tool: "start", args: {} },
  { type: "cancel", id: "1" },
  { type: "hello", token: "again", protocolVersion: PROTOCOL_VERSION },
  { type: "return", report: null },
  { type: "return", report: { turn: "agent", batches: [null], events: [] } },
  { type: "return", report: { turn: "agent", batches: [], events: [null] } },
  { type: "return", report: { turn: "agent", batches: [{ id: 1, status: "completed", code: { file: "x", lines: [null] } }], events: [] } },
])("drops a malformed authenticated message without closing the connection %#", async (input) => {
  const ws = await connect()
  await authenticate(ws)
  ws.send(JSON.stringify(input))
  const reply = message(ws)
  ws.send(JSON.stringify({ type: "call", id: 7, tool: "listen", args: {} }))
  await expect(reply).resolves.toMatchObject({ type: "error", id: 7, code: "no_session" })
})

it.each([
  { type: "call", id: 3, tool: "start", args: [] },
  { type: "call", id: 3, tool: 42, args: {} },
])("answers a malformed call with an error for its ID %#", async (input) => {
  const ws = await connect()
  await authenticate(ws)
  const reply = message(ws)
  ws.send(JSON.stringify(input))
  await expect(reply).resolves.toEqual({ type: "error", id: 3, code: "invalid_arguments", message: "Invalid call." })
})

it("answers an unknown tool with an error and keeps the session", async () => {
  const ws = await connect()
  await authenticate(ws)
  let reply = message(ws)
  ws.send(JSON.stringify({ type: "call", id: 1, tool: "start", args: {} }))
  await expect(reply).resolves.toMatchObject({ type: "result", id: 1 })
  reply = message(ws)
  ws.send(JSON.stringify({ type: "call", id: 2, tool: "rewind", args: {} }))
  await expect(reply).resolves.toEqual({ type: "error", id: 2, code: "invalid_arguments", message: "Unknown tool: rewind" })
  expect(ws.readyState).toBe(WebSocket.OPEN)
})

/** A call bigger than `bytes`, once serialized. */
const big = (bytes: number) => JSON.stringify({ type: "call", id: 9, tool: "read", args: { file: "x".repeat(bytes) } })

it("closes a connection whose message exceeds the configured size", async () => {
  bridge.setMaxPayload(8192)
  const ws = await connect()
  await authenticate(ws)
  // Over the handshake's limit, yet within the configured one: answered.
  await expect(call(ws, 1, "listen")).resolves.toMatchObject({ code: "no_session" })
  const reply = message(ws)
  ws.send(big(6000))
  await expect(reply).resolves.toMatchObject({ id: 9, code: "no_session" })
  const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)))
  ws.send(big(10_000))
  await expect(closed).resolves.toBe(1009)
})

it("applies a changed size limit to relays that authenticate later, not to those already in", async () => {
  bridge.setMaxPayload(8192)
  const before = await connect()
  await authenticate(before)
  bridge.setMaxPayload(1_000_000)
  const after = await connect()
  await authenticate(after)
  const reply = message(after)
  after.send(big(100_000))
  await expect(reply).resolves.toMatchObject({ id: 9, code: "no_session" })
  const closed = new Promise<number>((resolve) => before.once("close", (code) => resolve(code)))
  before.send(big(100_000))
  await expect(closed).resolves.toBe(1009)
})

it("runs on the exact ws it was tested with, since it raises the limit through a private field", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../package.json"), "utf8"))
  const installed = JSON.parse(fs.readFileSync(require.resolve("ws/package.json"), "utf8")).version
  expect(manifest.dependencies.ws).toMatch(/^\d+\.\d+\.\d+$/)
  expect(manifest.dependencies.ws).toBe(installed)
})

function call(ws: WebSocket, id: number, tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const reply = new Promise((resolve) => {
    const on = (data: WebSocket.RawData) => {
      const m = JSON.parse(String(data))
      if (m.id !== id) return
      ws.off("message", on)
      resolve(m)
    }
    ws.on("message", on)
  })
  ws.send(JSON.stringify({ type: "call", id, tool, args }))
  return reply
}
const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

it("ignores whatever a rejected relay sends after its rejection", async () => {
  const ws = await connect()
  const replies: unknown[] = []
  ws.on("message", (data) => replies.push(JSON.parse(String(data))))
  // Sent together, so they arrive before the editor's close frame reaches the relay.
  ws.send("{")
  ws.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION, nonce: handshakeNonce() }))
  await new Promise((resolve) => ws.once("close", resolve))
  expect(replies).toEqual([{ type: "rejected", reason: "Invalid pairing message." }])
  expect(controller.sessionId).toBe(0)
  expect(panel.events.filter((e) => e.type === "session")).toEqual([])
})

it("ignores calls after rejecting a duplicate call ID", async () => {
  const ws = await connect()
  await authenticate(ws)
  // Sent together, so the first call is still pending when its ID comes again.
  ws.send(JSON.stringify({ type: "call", id: 1, tool: "listen", args: {} }))
  ws.send(JSON.stringify({ type: "call", id: 1, tool: "listen", args: {} }))
  ws.send(JSON.stringify({ type: "call", id: 2, tool: "start", args: {} }))
  await new Promise((resolve) => ws.once("close", resolve))
  await tick()
  expect(controller.sessionId).toBe(0)
})

it("terminates a connection that sends a large frame before authenticating, without answering it", async () => {
  const ws = await connect()
  const replies: unknown[] = []
  ws.on("message", (data) => replies.push(String(data)))
  const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)))
  ws.send(JSON.stringify({ type: "hello", token: "x".repeat(8000), protocolVersion: PROTOCOL_VERSION }))
  // Refused by ws as it arrives (1009, too big), before any of it is buffered or parsed.
  expect(await closed).toBe(1009)
  expect(replies).toEqual([])
})

it("cuts off a connection that hasn't authenticated after 5 s, not one that has", async () => {
  const realTimeout = setTimeout
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const idle = await connect()
    const paired = await connect()
    await authenticate(paired)
    const closed = new Promise<number | string>((resolve) => {
      idle.once("close", (code) => resolve(code))
      realTimeout(() => resolve("still open"), 1000)
    })
    vi.advanceTimersByTime(4900)
    await new Promise((resolve) => setImmediate(resolve))
    expect(idle.readyState).toBe(WebSocket.OPEN)
    vi.advanceTimersByTime(100)
    // Terminated, without a close frame.
    expect(await closed).toBe(1006)
    expect(paired.readyState).toBe(WebSocket.OPEN)
  } finally {
    vi.useRealTimers()
  }
})

/** A relay that speaks WebSocket by hand, so it can leave the editor's close frame unanswered. */
async function rawConnect(): Promise<net.Socket> {
  const socket = net.connect(port, "127.0.0.1")
  sockets.push({ terminate: () => socket.destroy() } as unknown as WebSocket)
  await new Promise((resolve) => socket.once("connect", resolve))
  socket.write(
    "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  )
  const response = await new Promise<string>((resolve) => socket.once("data", (data) => resolve(String(data))))
  expect(response).toMatch(/^HTTP\/1\.1 101/)
  return socket
}
/** A short text frame, masked with zeros as a client's must be masked. */
const textFrame = (text: string) => Buffer.concat([Buffer.from([0x81, 0x80 | Buffer.byteLength(text), 0, 0, 0, 0]), Buffer.from(text)])

it("cuts off a rejected relay that doesn't close its side, after about a second", async () => {
  const socket = await rawConnect()
  let received = ""
  socket.on("data", (data) => (received += data.toString("latin1")))
  const started = Date.now()
  socket.write(textFrame("{"))
  const outcome = await Promise.race([
    new Promise((resolve) => socket.once("close", () => resolve("closed"))),
    new Promise((resolve) => setTimeout(() => resolve("still open"), 3000)),
  ])
  expect(outcome).toBe("closed")
  expect(Date.now() - started).toBeGreaterThanOrEqual(900)
  // It got the reason, and the close frame it never answered.
  expect(received).toContain('"type":"rejected"')
  expect(received).toContain("\x88")
})

it("refuses connections from web pages", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "https://example.com" })
  sockets.push(ws)
  ws.on("error", () => {})
  const outcome = await new Promise((resolve) => {
    ws.once("open", () => resolve("open"))
    ws.once("unexpected-response", (_req, res) => resolve(res.statusCode))
  })
  expect(outcome).toBe(403)
})

it("limits how many relays may be connected without authenticating", async () => {
  const waiting = await Promise.all(Array.from({ length: 8 }, connect))
  const extra = new WebSocket(`ws://127.0.0.1:${port}`)
  sockets.push(extra)
  extra.on("error", () => {})
  const outcome = await new Promise((resolve) => {
    extra.once("open", () => resolve("open"))
    extra.once("unexpected-response", (_req, res) => resolve(res.statusCode))
  })
  expect(outcome).toBe(503)
  // An authenticated relay frees its place.
  await authenticate(waiting[0]!)
  await authenticate(await connect())
})

it("gives a relay no say in a session it didn't start", async () => {
  const ws = await connect()
  await authenticate(ws)
  await call(ws, 1, "start")
  await call(ws, 2, "end")
  // A session started some other way, like the demo, isn't the relay's.
  await controller.start("demo")
  expect(await call(ws, 4, "listen")).toMatchObject({ type: "error", code: "no_session" })
  expect(await call(ws, 5, "start")).toMatchObject({ type: "error", code: "session_active" })
  ws.close()
  await tick()
  expect(controller.isActive).toBe(true)
})

it("takes back a report from its session's relay, even after it ended, but not into a later session", async () => {
  const restore = vi.spyOn(controller, "restore").mockImplementation(() => {})
  const report = { turn: "agent", batches: [], events: [] }
  const ws = await connect()
  await authenticate(ws)
  await call(ws, 1, "start")
  await call(ws, 2, "end")
  ws.send(JSON.stringify({ type: "return", report }))
  // Messages are handled in order: once this is answered, the return has been.
  await call(ws, 3, "rewind")
  expect(restore).toHaveBeenCalledTimes(1)
  await controller.start("demo")
  ws.send(JSON.stringify({ type: "return", report }))
  await call(ws, 4, "rewind")
  expect(restore).toHaveBeenCalledTimes(1)
})

it("takes back a report's rejection and cursor only when they're well formed", async () => {
  const restore = vi.spyOn(controller, "restore").mockImplementation(() => {})
  const ws = await connect()
  await authenticate(ws)
  await call(ws, 1, "start")
  const code = { file: "a.ts", lines: [{ number: 1, text: "x" }] }
  const rejected = { index: 1, action: { say: "hi" }, error: { kind: "no_line", message: "No line" } }
  for (const report of [
    { turn: "agent", batches: [], events: [], rejected: { index: 1 } },
    { turn: "agent", batches: [], events: [], cursor: { file: "a.ts" } },
    { turn: "agent", batches: [], events: [], rejected, cursor: code },
  ]) ws.send(JSON.stringify({ type: "return", report }))
  await call(ws, 2, "rewind")
  expect(restore).toHaveBeenCalledTimes(1)
  expect(restore.mock.calls[0]![0]).toMatchObject({ rejected, cursor: code })
})

it("ends a session whose relay left while it started", async () => {
  const start = controller.start.bind(controller)
  let started!: () => void
  const closedFirst = new Promise<void>((resolve) => { started = resolve })
  vi.spyOn(controller, "start").mockImplementation(async (...args) => {
    await closedFirst
    return start(...args)
  })
  const ws = await connect()
  await authenticate(ws)
  ws.send(JSON.stringify({ type: "call", id: 1, tool: "start", args: {} }))
  await tick()
  ws.terminate()
  await tick()
  started()
  await tick()
  expect(controller.isActive).toBe(false)
})

it("ignores a working directory outside the workspace", async () => {
  const ws = await connect()
  await authenticate(ws)
  await call(ws, 1, "start", { cwd: "/" })
  expect(controller.involves("/home/me/.env")).toBe(false)
  await call(ws, 2, "end")
  await call(ws, 3, "start", { cwd: "/project/src" })
  expect(controller.involves("/project/src/a.ts")).toBe(true)
})

it("writes its discovery file privately, and prunes those of windows that are gone", async () => {
  bridge.dispose()
  fs.chmodSync(dir, 0o755)
  fs.writeFileSync(path.join(dir, "999999999.json"), JSON.stringify({ pid: 999_999_999 }))
  // Alive, or at least not provably gone: pid 1 can't be signalled by us, which counts as alive.
  fs.writeFileSync(path.join(dir, "1.json"), JSON.stringify({ pid: 1 }))
  // Its pid looks gone, but something answers on its port: a window in another pid namespace.
  const other = net.createServer().listen(0, "127.0.0.1")
  await new Promise((resolve) => other.once("listening", resolve))
  const otherPort = (other.address() as net.AddressInfo).port
  fs.writeFileSync(path.join(dir, "999999998.json"), JSON.stringify({ pid: 999_999_998, port: otherPort }))
  bridge = new Bridge(controller, { dir, workspaceFolders: () => ["/project"] })
  await bridge.start()
  other.close()
  expect(fs.readdirSync(dir).sort()).toEqual(["1.json", "999999998.json", `${process.pid}.json`].sort())
  if (process.platform !== "win32") {
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(bridge.file).mode & 0o777).toBe(0o600)
  }
  bridge.focused()
  expect(fs.readdirSync(dir).filter((f) => !f.endsWith(".json"))).toEqual([])
})

it.skipIf(process.platform === "win32")("replaces its discovery file whole, by renaming a new one over it", () => {
  // A relay that opened the file before the rewrite reads all of the old one, never part of a new one.
  const before = fs.readFileSync(bridge.file, "utf8")
  const { ino } = fs.statSync(bridge.file)
  const fd = fs.openSync(bridge.file, "r")
  try {
    bridge.focused()
    expect(fs.statSync(bridge.file).ino).not.toBe(ino)
    const buffer = Buffer.alloc(before.length + 100)
    expect(buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, buffer.length, 0))).toBe(before)
  } finally {
    fs.closeSync(fd)
  }
  expect(JSON.parse(fs.readFileSync(bridge.file, "utf8")).lastFocused).toBeGreaterThanOrEqual(JSON.parse(before).lastFocused)
})

it.skipIf(process.platform === "win32")("replaces a link at its discovery file's path instead of writing through it", () => {
  const victim = path.join(dir, "victim.txt")
  fs.writeFileSync(victim, "untouched")
  fs.rmSync(bridge.file)
  fs.symlinkSync(victim, bridge.file)
  bridge.focused()
  expect(fs.readFileSync(victim, "utf8")).toBe("untouched")
  expect(fs.lstatSync(bridge.file).isSymbolicLink()).toBe(false)
  expect(JSON.parse(fs.readFileSync(bridge.file, "utf8")).token).toBe(token)
})
