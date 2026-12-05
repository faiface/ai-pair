// Finding the right editor window and talking to it. See "Discovery and connection" in ARCHITECTURE.md.

import * as fs from "node:fs"
import * as path from "node:path"
import WebSocket from "ws"
import {
  PROTOCOL_VERSION,
  handshakeNonce,
  handshakeProof,
  isHandshakeNonce,
  processAlive,
  proofMatches,
  type Discovery,
  type EditorMessage,
  type ToolName,
} from "@ai-pair/protocol"

export class RelayError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

function realpath(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

function contains(folder: string, file: string): boolean {
  const rel = path.relative(folder, file)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/** A window's discovery file, if `value` is one; anything else in the folder is skipped. */
function discovery(value: unknown): value is Discovery {
  if (!value || typeof value !== "object") return false
  const d = value as Record<string, unknown>
  return (
    Number.isSafeInteger(d.pid) &&
    Number.isSafeInteger(d.port) &&
    Array.isArray(d.workspaceFolders) &&
    d.workspaceFolders.every((f) => typeof f === "string") &&
    typeof d.token === "string" &&
    typeof d.protocolVersion === "number" &&
    typeof d.lastFocused === "number"
  )
}

/** ws closes with this when a message is larger than the receiver accepts. */
const MESSAGE_TOO_BIG = 1009

/**
 * The first of `folders` inside a live window's workspace folder, and the windows it's in, best
 * first: the most closely containing workspace folder, then the most recently focused window.
 */
export function findWindows(folders: string[], dir: string): { folder: string; windows: Discovery[] } {
  const windows: Discovery[] = []
  let files: string[] = []
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"))
  } catch {
    // No windows have registered yet.
  }
  for (const f of files) {
    try {
      const d: unknown = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"))
      if (discovery(d) && processAlive(d.pid)) windows.push(d)
    } catch {
      // Being written, or garbage.
    }
  }

  for (const folder of folders) {
    const here = realpath(folder)
    const matches: { window: Discovery; length: number }[] = []
    for (const window of windows) {
      const lengths = window.workspaceFolders.map(realpath).filter((f) => contains(f, here)).map((f) => f.length)
      if (lengths.length > 0) matches.push({ window, length: Math.max(...lengths) })
    }
    if (matches.length === 0) continue
    matches.sort((a, b) => b.length - a.length || b.window.lastFocused - a.window.lastFocused)
    return { folder, windows: matches.map((m) => m.window) }
  }
  throw new RelayError(
    "no_editor",
    windows.length === 0
      ? `No VS Code window with the AI Pair extension is running. Ask the programmer to open ${folders[0]} in VS Code.`
      : `No VS Code window has ${folders[0]} open. Ask the programmer to open it in VS Code (with the AI Pair extension).`,
  )
}

type Pending = {
  ws: WebSocket
  tool: ToolName
  cancelled: boolean
  cleanup: () => void
  resolve: (result: unknown) => void
  reject: (error: RelayError) => void
}

/** A port a stale window file points at may now belong to something that never answers. */
const HANDSHAKE_MS = 5000

/** Tools whose results are reports, which must be delivered exactly once. */
const REPORTING: ReadonlySet<ToolName> = new Set(["step", "listen", "end"])

/** A lazily (re)connected link to the editor window for the agent's folder, `cwd` until `locate` says otherwise. */
export class EditorLink {
  private ws: WebSocket | null = null
  private connecting: Promise<WebSocket> | null = null
  private readonly sockets = new Set<WebSocket>()
  private generation = 0
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private folder: string

  constructor(
    cwd: string,
    private readonly dir: string,
    /** How long an editor gets to accept the connection and welcome it. */
    private readonly handshakeMs = HANDSHAKE_MS,
  ) {
    this.folder = cwd
  }

  /** Links to the window for the first of `folders` that one has open, and returns that folder. */
  locate(folders: string[]): string {
    const { folder } = findWindows(folders, this.dir)
    if (folder !== this.folder) {
      this.close()
      this.folder = folder
    }
    return folder
  }

  async call(tool: ToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) throw new RelayError("cancelled", "The call was cancelled.")
    const ws = await waitForConnection(this.connect(), signal)
    if (signal?.aborted) throw new RelayError("cancelled", "The call was cancelled.")
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const abort = () => {
        pending.cancelled = true
        if (this.pending.has(id) && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "cancel", id }))
      }
      const pending: Pending = {
        ws, tool, cancelled: false, resolve, reject,
        cleanup: () => signal?.removeEventListener("abort", abort),
      }
      this.pending.set(id, pending)
      signal?.addEventListener("abort", abort, { once: true })
      try {
        ws.send(JSON.stringify({ type: "call", id, tool, args }))
      } catch (e) {
        this.pending.delete(id)
        pending.cleanup()
        reject(e)
      }
    })
  }

  close(): void {
    this.generation++
    this.ws = null
    this.connecting = null
    for (const ws of this.sockets) ws.terminate()
  }

  private connect(): Promise<WebSocket> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve(this.ws)
    if (!this.connecting) {
      const connecting = this.open(this.generation).finally(() => {
        if (this.connecting === connecting) this.connecting = null
      })
      this.connecting = connecting
    }
    return this.connecting
  }

  /**
   * Tries the matching windows best first. A window's file can outlive it when VS Code didn't shut
   * down cleanly, and its pid can then belong to another process, so an unreachable one is skipped.
   */
  private async open(generation: number): Promise<WebSocket> {
    let first: unknown
    for (const window of findWindows([this.folder], this.dir).windows) {
      if (generation !== this.generation) throw new RelayError("no_editor", "The connection was closed.")
      try {
        return await this.openWindow(window, generation)
      } catch (e) {
        first ??= e
      }
    }
    throw first
  }

  private openWindow(window: Discovery, generation: number): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      if (window.protocolVersion !== PROTOCOL_VERSION) {
        // Said before connecting: an editor of an older version would only call our hello invalid.
        reject(new RelayError("no_editor", `Protocol version mismatch (editor ${window.protocolVersion}, relay ${PROTOCOL_VERSION}). The extension was updated: reload the VS Code window and restart the agent.`))
        return
      }
      const ws = new WebSocket(`ws://127.0.0.1:${window.port}`, { handshakeTimeout: this.handshakeMs })
      this.sockets.add(ws)
      const relayNonce = handshakeNonce()
      /** We've checked the editor's proof and sent ours: only now may it welcome us. */
      let authenticated = false
      let welcomed = false
      let failed = false
      /** Why the editor ended the connection after welcoming it, if it said. */
      let rejection: string | undefined
      const fail = (message: string) => {
        if (welcomed || failed) return
        failed = true
        clearTimeout(timer)
        reject(new RelayError("no_editor", message))
        ws.terminate()
      }
      // ws.handshakeTimeout ends at HTTP upgrade. Also bound hello/welcome.
      const timer = setTimeout(() => fail("The editor did not complete the pairing handshake."), this.handshakeMs)
      const settle = (id: number) => {
        const p = this.pending.get(id)
        if (p?.ws !== ws) return undefined
        this.pending.delete(id)
        p.cleanup()
        return p
      }
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION, nonce: relayNonce }))
      })
      ws.on("message", (data) => {
        if (failed) return
        let m: EditorMessage
        try {
          const value: unknown = JSON.parse(String(data))
          if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid message")
          m = value as EditorMessage
        } catch {
          fail("The editor sent an invalid message.")
          return
        }
        if (m.type === "challenge") {
          // Whatever answers on a window's port must prove it knows the window's token before it
          // gets our proof, or any call: the port may have been taken over since the window left.
          if (authenticated || !isHandshakeNonce(m.nonce)) return fail("The editor sent an invalid message.")
          if (!proofMatches(handshakeProof(window.token, "editor", relayNonce, m.nonce), m.proof)) {
            return fail("Whatever answered on the editor's port couldn't prove it's the editor.")
          }
          authenticated = true
          ws.send(JSON.stringify({ type: "auth", proof: handshakeProof(window.token, "relay", relayNonce, m.nonce) }))
        } else if (m.type === "welcome") {
          if (welcomed) return
          if (!authenticated) return fail("The editor didn't prove it's the editor.")
          if (generation !== this.generation) return fail("The connection was closed.")
          welcomed = true
          clearTimeout(timer)
          this.ws = ws
          resolve(ws)
        } else if (m.type === "rejected") {
          if (welcomed) rejection = m.reason
          else fail(m.reason)
        } else if (welcomed && m.type === "result") {
          const p = settle(m.id)
          // The call returned before our cancellation reached the editor, so the agent will never
          // see this report. Hand it back to be delivered with the next one.
          if (p?.cancelled && REPORTING.has(p.tool)) ws.send(JSON.stringify({ type: "return", report: m.result }))
          p?.resolve(m.result)
        } else if (welcomed && m.type === "error") {
          settle(m.id)?.reject(new RelayError(m.code, m.message))
        }
      })
      ws.on("error", (e) => {
        if (!welcomed) fail(`Couldn't connect to the editor: ${e.message}`)
      })
      ws.on("close", (code) => {
        clearTimeout(timer)
        this.sockets.delete(ws)
        if (this.ws === ws) this.ws = null
        if (!welcomed) fail("The editor closed the connection.")
        const reason = rejection
          ? `The editor ended the connection: ${rejection}`
          : code === MESSAGE_TOO_BIG
            ? "The editor refused a message as too large, and disconnected, which ended the session. The limit is the aiPair.maxMessageMB setting in VS Code: ask the programmer to raise it, or send less at once, and start a new session."
            : "The editor disconnected. If its window was reloaded, start a new session."
        for (const [id, p] of this.pending) {
          if (p.ws !== ws) continue
          this.pending.delete(id)
          p.cleanup()
          p.reject(new RelayError("no_editor", reason))
        }
      })
    })
  }
}

/** A caller's cancellation must not abort other callers' shared connection attempt. */
function waitForConnection(connection: Promise<WebSocket>, signal?: AbortSignal): Promise<WebSocket> {
  if (!signal) return connection
  return new Promise((resolve, reject) => {
    const abort = () => reject(new RelayError("cancelled", "The call was cancelled."))
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) abort()
    void connection.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}
