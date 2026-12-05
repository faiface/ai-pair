// Messages between the relay (pair-mcp) and the editor, over a local WebSocket.
// See "Discovery and connection" in ARCHITECTURE.md.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import * as os from "node:os"
import * as path from "node:path"
import type { Report, ToolErrorCode } from "./index"

export const PROTOCOL_VERSION = 4

/** Written by each editor window to `<discoveryDir>/<pid>.json`. */
export type Discovery = {
  pid: number
  workspaceFolders: string[]
  port: number
  token: string
  protocolVersion: number
  /** Epoch milliseconds. */
  lastFocused: number
}

export function aiPairHome(): string {
  return process.env.AI_PAIR_HOME ?? path.join(os.homedir(), ".ai-pair")
}

export function discoveryDir(): string {
  return path.join(aiPairHome(), "windows")
}

/** Whether a process is running. One we may not signal (EPERM) is someone else's, and running. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

export type ToolName = "start" | "step" | "listen" | "end" | "read"

// The handshake proves each side knows the window's token without either sending it, so a program
// that took over a stale window's port learns nothing: hello → challenge → auth → welcome. Each
// proof is an HMAC of both sides' fresh nonces, keyed with the token, and names its sender, so
// neither side's proof can be replayed or reflected as the other's.

export type HandshakeRole = "editor" | "relay"

/** A fresh handshake nonce: 32 random bytes, in hex. */
export function handshakeNonce(): string {
  return randomBytes(32).toString("hex")
}

export function isHandshakeNonce(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
}

/** What `role` sends to prove it knows `token`. */
export function handshakeProof(token: string, role: HandshakeRole, relayNonce: string, editorNonce: string): string {
  return createHmac("sha256", token).update(`ai-pair ${role} ${relayNonce} ${editorNonce}`).digest("hex")
}

/** Whether `proof` is `expected`, compared in constant time. */
export function proofMatches(expected: string, proof: unknown): boolean {
  if (typeof proof !== "string") return false
  const a = Buffer.from(expected)
  const b = Buffer.from(proof)
  return a.length === b.length && timingSafeEqual(a, b)
}

export type RelayMessage =
  /** First, with nothing secret, so an editor of another version can say so. */
  | { type: "hello"; protocolVersion: number; nonce: string }
  /** The relay's proof, once it has checked the editor's. */
  | { type: "auth"; proof: string }
  | { type: "call"; id: number; tool: ToolName; args: Record<string, unknown> }
  | { type: "cancel"; id: number }
  /** A report that arrived for a call the agent had already cancelled: deliver it again. */
  | { type: "return"; report: Report }

export type EditorMessage =
  /** The editor's nonce and proof, answering `hello`. */
  | { type: "challenge"; nonce: string; proof: string }
  | { type: "welcome" }
  | { type: "rejected"; reason: string }
  | { type: "result"; id: number; result: unknown }
  | { type: "error"; id: number; code: ToolErrorCode | "internal"; message: string }
