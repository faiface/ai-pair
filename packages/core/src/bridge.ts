// The editor side of the relay connection: a WebSocket server on localhost that forwards tool
// calls to the controller, and the discovery file that lets relays find it.

import { randomBytes } from "node:crypto"
import * as fs from "node:fs"
import * as net from "node:net"
import * as path from "node:path"
import { WebSocketServer, type WebSocket } from "ws"
import {
  BATCH_STATUSES,
  PROTOCOL_VERSION,
  ToolError,
  handshakeNonce,
  handshakeProof,
  isHandshakeNonce,
  processAlive,
  proofMatches,
  type Action,
  type Discovery,
  type EditorMessage,
  type RelayMessage,
  type ToolName,
} from "@ai-pair/protocol"
import type { Controller } from "./controller"
import { withinFolder } from "./paths"

export type BridgeOptions = {
  /** Where discovery files live; see `discoveryDir()`. */
  dir: string
  workspaceFolders: () => string[]
  /** The largest message a relay may send, in bytes. Defaults to `DEFAULT_MAX_PAYLOAD`. */
  maxPayload?: number
}

/** Generous for any report or batch of typing, yet bounded: frames arrive before authentication. */
export const DEFAULT_MAX_PAYLOAD = 16 * 1024 * 1024

/** A handshake message is tiny: a larger frame before authentication isn't even parsed. */
const MAX_HANDSHAKE_BYTES = 4096

/** Connections that haven't authenticated yet, at most: more are refused at the upgrade. */
const MAX_UNAUTHENTICATED = 8

/** How long a rejected relay gets to take its rejection and close before it's cut off. */
const CLOSING_MS = 1000

export class Bridge {
  private server?: WebSocketServer
  private readonly token = randomBytes(24).toString("hex")
  private port = 0
  private lastFocused = Date.now()
  private unauthenticated = 0
  /** The largest message an authenticated relay may send. */
  private maxPayload: number
  /**
   * The relay connection whose agent started a session, and which session: the current one, or the
   * last one, ended, whose final report it may still collect. A later session, started some other
   * way (the demo), isn't its.
   */
  private owner: { ws: WebSocket; session: number } | null = null

  constructor(
    private readonly controller: Controller,
    private readonly options: BridgeOptions,
  ) {
    this.maxPayload = options.maxPayload ?? DEFAULT_MAX_PAYLOAD
  }

  get file(): string {
    return path.join(this.options.dir, `${process.pid}.json`)
  }

  async start(): Promise<void> {
    const server = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      // Until a relay authenticates, ws refuses anything larger than a handshake message as it
      // arrives, without buffering it; `welcome` raises the limit.
      maxPayload: MAX_HANDSHAKE_BYTES,
      verifyClient: (info, done) => {
        // Relays send no Origin; browsers always do, so no web page gets to try the token.
        if (info.req.headers.origin !== undefined) return done(false, 403, "Forbidden")
        if (this.unauthenticated >= MAX_UNAUTHENTICATED) return done(false, 503, "Too many connections")
        done(true)
      },
    })
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve)
      server.once("error", reject)
    })
    const address = server.address()
    this.port = typeof address === "object" && address ? address.port : 0
    server.on("connection", (ws) => this.accept(ws))
    this.writeDiscovery()
    await this.prune()
  }

  /**
   * Changes the largest message a relay may send. It applies to relays that authenticate from now
   * on, without restarting the server or dropping a session; a relay already connected keeps the
   * limit it authenticated with.
   */
  setMaxPayload(bytes: number): void {
    this.maxPayload = bytes
  }

  /** Call when the window gains focus, so relays prefer it among windows with the same folder. */
  focused(): void {
    this.lastFocused = Date.now()
    this.writeDiscovery()
  }

  /** Call when the workspace folders change. */
  writeDiscovery(): void {
    if (!this.server) return
    const discovery: Discovery = {
      pid: process.pid,
      workspaceFolders: this.options.workspaceFolders(),
      port: this.port,
      token: this.token,
      protocolVersion: PROTOCOL_VERSION,
      lastFocused: this.lastFocused,
    }
    const dir = this.options.dir
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    try {
      // The mode above applies only to a directory it creates.
      fs.chmodSync(dir, 0o700)
    } catch {
      // Not ours to change; the file itself is still private.
    }
    // Written aside and renamed into place, so a relay never reads half a file. Not `.json`, so
    // relays don't read it at all.
    const temp = path.join(dir, `.${process.pid}-${randomBytes(6).toString("hex")}.tmp`)
    try {
      fs.writeFileSync(temp, JSON.stringify(discovery), { mode: 0o600, flag: "wx" })
      fs.renameSync(temp, this.file)
    } catch (e) {
      fs.rmSync(temp, { force: true })
      throw e
    }
  }

  /**
   * Removes the files of windows that are gone without removing theirs, as after a crash. A window
   * in another pid namespace (say, a sandboxed editor) looks gone by its pid, so a file is only
   * removed when nothing listens on its port either.
   */
  private async prune(): Promise<void> {
    const dir = this.options.dir
    let files: string[] = []
    try {
      files = fs.readdirSync(dir)
    } catch {
      return
    }
    await Promise.all(files.map(async (f) => {
      const json = /^(\d+)\.json$/.exec(f)
      const pid = Number(json?.[1] ?? /^\.(\d+)-[0-9a-f]+\.tmp$/.exec(f)?.[1] ?? NaN)
      if (!Number.isSafeInteger(pid) || pid === process.pid || processAlive(pid)) return
      const file = path.join(dir, f)
      if (json && (await listening(discoveredPort(file)))) return
      try {
        fs.unlinkSync(file)
      } catch {
        // Another window pruned it first.
      }
    }))
  }


  dispose(): void {
    try {
      fs.unlinkSync(this.file)
    } catch {
      // Already gone.
    }
    for (const client of this.server?.clients ?? []) client.terminate()
    this.server?.close()
    this.server = undefined
  }

  private accept(ws: WebSocket): void {
    // Upgrades are checked against the limit before they're counted, so a burst may pass it.
    if (this.unauthenticated >= MAX_UNAUTHENTICATED) {
      ws.terminate()
      return
    }
    this.unauthenticated++
    let authenticated = false
    /** Rejected: nothing it sends counts any more, while its connection closes. */
    let closing = false
    /** The handshake's nonces, once the relay has said hello. */
    let challenge: { relay: string; editor: string } | undefined
    const calls = new Map<number, AbortController>()
    const send = (m: EditorMessage) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m))
    }
    const reject = (reason: string) => {
      if (closing) return
      closing = true
      // Closed rather than cut off, so the relay gets the reason; cut off if it doesn't close.
      send({ type: "rejected", reason })
      ws.close()
      const timer = setTimeout(() => ws.terminate(), CLOSING_MS)
      ws.once("close", () => clearTimeout(timer))
    }
    const helloTimer = setTimeout(() => ws.terminate(), 5000)
    // Invalid frames and oversized payloads are emitted as socket errors by ws.
    ws.on("error", () => ws.terminate())

    ws.on("message", (data) => {
      if (closing) return
      if (!authenticated && size(data) > MAX_HANDSHAKE_BYTES) {
        closing = true
        ws.terminate()
        return
      }
      let value: unknown
      try {
        value = JSON.parse(String(data))
      } catch {
        value = undefined
      }
      if (!authenticated) {
        // Only cheap checks before the relay has proved it knows the token: deeper validation
        // would let any local process make us work.
        if (!challenge) {
          if (!object(value) || value.type !== "hello" || typeof value.protocolVersion !== "number") {
            reject("Invalid pairing message.")
          } else if (value.protocolVersion !== PROTOCOL_VERSION) {
            // Before anything else, so a relay of any version, old or new, learns why.
            reject(
              `Protocol version mismatch (editor ${PROTOCOL_VERSION}, relay ${value.protocolVersion}). The extension was updated: reload the VS Code window and restart the agent.`,
            )
          } else if (!isHandshakeNonce(value.nonce)) {
            reject("Invalid pairing message.")
          } else {
            challenge = { relay: value.nonce, editor: handshakeNonce() }
            const proof = handshakeProof(this.token, "editor", challenge.relay, challenge.editor)
            send({ type: "challenge", nonce: challenge.editor, proof })
          }
        } else if (!object(value) || value.type !== "auth") {
          reject("Invalid pairing message.")
        } else if (!proofMatches(handshakeProof(this.token, "relay", challenge.relay, challenge.editor), value.proof)) {
          reject("Authentication failed.")
        } else {
          authenticated = true
          this.unauthenticated--
          raiseMaxPayload(ws, this.maxPayload)
          clearTimeout(helloTimer)
          send({ type: "welcome" })
        }
        return
      }
      // An authenticated relay's malformed message ends neither its session nor its other calls:
      // a call gets an error, anything else is dropped.
      if (!relayMessage(value)) {
        if (object(value) && value.type === "call" && callId(value.id) && !calls.has(value.id)) {
          send({ type: "error", id: value.id, code: "invalid_arguments", message: "Invalid call." })
        }
        return
      }
      const m = value
      if (m.type === "cancel") {
        calls.get(m.id)?.abort()
      } else if (m.type === "return") {
        if (this.owns(ws)) this.controller.restore(m.report)
      } else if (m.type === "call") {
        if (calls.has(m.id)) {
          reject("A call with this ID is already pending.")
          return
        }
        const abort = new AbortController()
        calls.set(m.id, abort)
        this.dispatch(ws, m.tool, m.args ?? {}, abort.signal)
          .then(
            (result) => send({ type: "result", id: m.id, result }),
            (e: unknown) =>
              send({
                type: "error",
                id: m.id,
                code: e instanceof ToolError ? e.code : "internal",
                message: e instanceof Error ? e.message : String(e),
              }),
          )
          .finally(() => calls.delete(m.id))
      }
    })

    ws.on("close", () => {
      clearTimeout(helloTimer)
      if (!authenticated) this.unauthenticated--
      for (const abort of calls.values()) abort.abort()
      if (this.owner?.ws === ws) {
        const owned = this.owns(ws)
        this.owner = null
        if (owned) this.controller.disconnect()
      }
    })
  }

  /** Whether `ws` started the current session, or the last one if it has ended. */
  private owns(ws: WebSocket): boolean {
    return this.owner?.ws === ws && this.owner.session === this.controller.sessionId
  }

  /**
   * The relay's working directory, if it's inside a workspace folder. The session reports edits
   * under it, so one outside, like the home folder, would report the programmer's private files.
   * The relay matches folders by their real paths, so these are compared that way too.
   */
  private workingDirectory(cwd: unknown): string | undefined {
    if (typeof cwd !== "string") return undefined
    const real = realpath(cwd)
    return this.options.workspaceFolders().some((f) => withinFolder(realpath(f), real) !== undefined) ? cwd : undefined
  }

  private async dispatch(ws: WebSocket, tool: ToolName, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const c = this.controller
    if (tool === "start") {
      if (c.isActive && !this.owns(ws)) {
        throw new ToolError("session_active", "Another agent is already pairing in this editor window.")
      }
      const report = await c.start(optionalString(args.task), this.workingDirectory(args.cwd))
      // The relay left while the session started: no one would ever end it.
      if (ws.readyState !== ws.OPEN) {
        c.disconnect()
        throw new ToolError("no_session", "The connection closed while the session started.")
      }
      this.owner = { ws, session: c.sessionId }
      return report
    }
    if (!this.owns(ws)) {
      throw new ToolError("no_session", "No pairing session is active. Call `start` to begin one.")
    }
    switch (tool) {
      case "step":
        if (!Array.isArray(args.actions)) throw new ToolError("invalid_arguments", "`actions` must be an array.")
        return c.step(args.actions as Action[], signal)
      case "listen":
        return c.listen(signal)
      case "end":
        return c.end(optionalString(args.summary), signal)
      case "read":
        if (typeof args.file !== "string") throw new ToolError("invalid_arguments", "`file` must be a string.")
        return c.read(args.file, optionalNumber(args.from_line), optionalNumber(args.to_line))
      default:
        throw new ToolError("invalid_arguments", `Unknown tool: ${String(tool)}`)
    }
  }
}

function discoveredPort(file: string): number | undefined {
  try {
    const port: unknown = JSON.parse(fs.readFileSync(file, "utf8")).port
    return typeof port === "number" ? port : undefined
  } catch {
    return undefined
  }
}

/** Whether something accepts connections on the local port. */
function listening(port: number | undefined): Promise<boolean> {
  if (port === undefined || !Number.isInteger(port) || port <= 0 || port > 65535) return Promise.resolve(false)
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port })
    const done = (alive: boolean) => {
      socket.destroy()
      resolve(alive)
    }
    socket.setTimeout(1000, () => done(true))
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })
}

/**
 * ws takes its limit once, for the whole connection; its receiver checks this field on each frame.
 * Not public API, so a ws without it keeps the handshake limit, and the tests catch that.
 */
function raiseMaxPayload(ws: WebSocket, bytes: number): void {
  const receiver = (ws as unknown as { _receiver?: { _maxPayload?: number } })._receiver
  if (receiver && typeof receiver._maxPayload === "number") receiver._maxPayload = bytes
}

function size(data: WebSocket.RawData): number {
  return Array.isArray(data) ? data.reduce((n, b) => n + b.length, 0) : data.byteLength
}

function realpath(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function callId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
}

/** An authenticated relay's message. A call's tool isn't checked here: `dispatch` answers unknown ones. */
function relayMessage(value: unknown): value is RelayMessage {
  if (!object(value)) return false
  switch (value.type) {
    case "cancel":
      return callId(value.id)
    case "call":
      return callId(value.id) && typeof value.tool === "string" && (value.args === undefined || object(value.args))
    case "return":
      return returnedReport(value.report)
    default:
      return false
  }
}

/** Returned reports are inserted into controller state, so validate their consumed fields too. */
function returnedReport(value: unknown): boolean {
  if (!object(value) || (value.turn !== "agent" && value.turn !== "user")) return false
  if (value.cursor !== undefined && !code(value.cursor)) return false
  if (value.rejected !== undefined && !rejection(value.rejected)) return false
  return Array.isArray(value.batches) && value.batches.every((batch: unknown) => {
    if (!object(batch) || !callId(batch.id) || !(BATCH_STATUSES as readonly unknown[]).includes(batch.status)) return false
    if (batch.code !== undefined && !code(batch.code)) return false
    return true
  }) && Array.isArray(value.events) && value.events.every((event: unknown) => {
    if (!object(event)) return false
    switch (event.kind) {
      case "message": return typeof event.text === "string"
      case "edit": return typeof event.file === "string" && typeof event.diff === "string" && (event.by === "programmer" || event.by === "other")
      case "turn": return (event.to === "agent" || event.to === "user") && (event.message === undefined || typeof event.message === "string")
      case "interrupt":
      case "end": return true
      default: return false
    }
  })
}

function rejection(value: unknown): boolean {
  return object(value) && callId(value.index) && object(value.action) &&
    object(value.error) && typeof value.error.kind === "string" && typeof value.error.message === "string" &&
    (value.code === undefined || code(value.code))
}

function code(value: unknown): boolean {
  return object(value) && typeof value.file === "string" && Array.isArray(value.lines) &&
    value.lines.every((line: unknown) => object(line) && callId(line.number) && typeof line.text === "string")
}

function optionalString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined
}

function optionalNumber(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined
}
