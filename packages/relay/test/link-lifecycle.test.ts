// The link's connection lifecycle: cancelled calls never connect, close and locate end what's in progress.

import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { WebSocketServer, type WebSocket } from "ws"
import { PROTOCOL_VERSION, handshakeNonce, handshakeProof } from "@ai-pair/protocol"
import { EditorLink, findWindows } from "../src/link"

let dir: string
const servers: WebSocketServer[] = []
const links: EditorLink[] = []
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-pair-link-")) })
afterEach(async () => {
  for (const link of links.splice(0)) link.close()
  for (const server of servers.splice(0)) {
    for (const ws of server.clients) ws.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

async function window(name: string, focused: number, connected: (ws: WebSocket) => void, maxPayload?: number): Promise<WebSocketServer> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload })
  servers.push(server)
  server.on("connection", connected)
  await new Promise<void>((resolve) => server.once("listening", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing server port")
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({
    pid: process.pid, workspaceFolders: ["/project"], port: address.port,
    token: "test", protocolVersion: PROTOCOL_VERSION, lastFocused: focused,
  }))
  return server
}

const challenges = new WeakMap<WebSocket, { relay: string; editor: string }>()

/**
 * Plays the editor's side of the handshake for a window with `token`: a challenge answering hello,
 * and a welcome, unless `welcome` is false, answering an auth with the right proof.
 */
function handshake(ws: WebSocket, message: any, welcome = true, token = "test"): void {
  if (message.type === "hello") {
    const nonces = { relay: message.nonce, editor: handshakeNonce() }
    challenges.set(ws, nonces)
    ws.send(JSON.stringify({ type: "challenge", nonce: nonces.editor, proof: handshakeProof(token, "editor", nonces.relay, nonces.editor) }))
  } else if (message.type === "auth") {
    const nonces = challenges.get(ws)!
    expect(message.proof).toBe(handshakeProof(token, "relay", nonces.relay, nonces.editor))
    if (welcome) ws.send(JSON.stringify({ type: "welcome" }))
  }
}

function link(): EditorLink {
  // A short handshake, so endpoints that never welcome fail fast.
  const value = new EditorLink("/project", dir, 200)
  links.push(value)
  return value
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

it("a pre-cancelled call opens no connection, even later", async () => {
  let connections = 0
  await window("editor", 1, () => { connections++ })
  const abort = new AbortController()
  abort.abort()
  await expect(link().call("start", {}, abort.signal)).rejects.toMatchObject({ code: "cancelled" })
  await sleep(100)
  expect(connections).toBe(0)
})

it("close() ends an in-progress handshake at once, not at its timeout", async () => {
  let receivedHello!: () => void
  const hello = new Promise<void>((resolve) => { receivedHello = resolve })
  let closedAt = 0
  await window("stale", 2, (ws) => {
    ws.on("message", () => receivedHello())
    ws.once("close", () => { closedAt = Date.now() })
  })
  const editor = new EditorLink("/project", dir, 5000)
  links.push(editor)
  const pending = editor.call("start", {}).catch(() => {})
  await hello
  const closing = Date.now()
  editor.close()
  await sleep(500)
  expect(closedAt).toBeGreaterThan(0)
  expect(closedAt - closing).toBeLessThan(400)
  await pending
})

it("a closed attempt settling late doesn't make the next calls connect twice", async () => {
  let receivedHello!: () => void
  const hello = new Promise<void>((resolve) => { receivedHello = resolve })
  await window("stale", 2, (ws) => { ws.on("message", () => receivedHello()) })
  let connections = 0
  await window("good", 1, (ws) => {
    connections++
    ws.on("message", (data) => {
      const message = JSON.parse(String(data))
      if (message.type === "hello") setTimeout(() => handshake(ws, message), 150)
      else handshake(ws, message)
      if (message.type === "call") ws.send(JSON.stringify({ type: "result", id: message.id, result: "ok" }))
    })
  })
  const editor = new EditorLink("/project", dir, 2000)
  links.push(editor)
  const first = editor.call("start", {}).catch(() => "closed")
  await hello
  editor.close()
  fs.unlinkSync(path.join(dir, "stale.json"))
  const second = editor.call("start", {})
  await first
  await sleep(30)
  const third = editor.call("start", {})
  await expect(second).resolves.toBe("ok")
  await expect(third).resolves.toBe("ok")
  expect(connections).toBe(1)
})

it("moving to another folder closes the old connection", async () => {
  let closed = false
  await window("editor", 1, (ws) => {
    ws.on("message", (data) => {
      const message = JSON.parse(String(data))
      handshake(ws, message)
      if (message.type === "call") ws.send(JSON.stringify({ type: "result", id: message.id, result: "ok" }))
    })
    ws.once("close", () => { closed = true })
  })
  const other = path.join(dir, "other.json")
  fs.writeFileSync(other, JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dir, "editor.json"), "utf8")), workspaceFolders: ["/other"] }))
  const editor = link()
  await expect(editor.call("start", {})).resolves.toBe("ok")
  expect(editor.locate(["/other"])).toBe("/other")
  await sleep(100)
  expect(closed).toBe(true)
})
