// The bridge's guards around authentication: rejection is final, places free up, malformed messages are dropped, leftovers are pruned.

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

it("a relay rejected after its challenge can't authenticate and start a session", async () => {
  const ws = await connect()
  const nonces = await hello(ws)
  ws.send("{")
  ws.send(JSON.stringify({ type: "auth", proof: handshakeProof(token, "relay", nonces.relay, nonces.editor) }))
  ws.send(JSON.stringify({ type: "call", id: 1, tool: "start", args: {} }))
  await new Promise((resolve) => ws.once("close", resolve))
  await tick()
  expect(controller.sessionId).toBe(0)
})

it("connections that closed before authenticating free their places", async () => {
  for (let round = 0; round < 2; round++) {
    const waiting = await Promise.all(Array.from({ length: 8 }, connect))
    await Promise.all(waiting.map((ws) => new Promise((resolve) => { ws.once("close", resolve); ws.close() })))
    await tick()
  }
  await authenticate(await connect())
})

it("malformed messages during the relay's own session are dropped", async () => {
  const ws = await connect()
  await authenticate(ws)
  await call(ws, 1, "start")
  const errors: unknown[] = []
  const onError = (e: unknown) => errors.push(e)
  process.on("uncaughtException", onError)
  try {
    for (const input of [
      { type: "return", report: null },
      { type: "return", report: { turn: "agent", batches: [null], events: [] } },
      { type: "return", report: { turn: "agent", batches: [], events: [null] } },
    ]) ws.send(JSON.stringify(input))
    expect(await call(ws, 2, "rewind")).toMatchObject({ type: "error" })
    await tick()
  } finally {
    process.off("uncaughtException", onError)
  }
  expect(errors).toEqual([])
  expect(ws.readyState).toBe(WebSocket.OPEN)
  expect(controller.isActive).toBe(true)
})

it("removes a dead window's leftover temp file", async () => {
  bridge.dispose()
  fs.writeFileSync(path.join(dir, ".999999999-abcdef.tmp"), "{")
  bridge = new Bridge(controller, { dir, workspaceFolders: () => ["/project"] })
  await bridge.start()
  expect(fs.readdirSync(dir)).toEqual([`${process.pid}.json`])
})
