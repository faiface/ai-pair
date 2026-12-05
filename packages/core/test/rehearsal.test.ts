// Rehearsing applies typing's many edits together; it must leave the same text, and the same lines,
// as applying them one by one, as playback does.

import { describe, expect, it } from "vitest"
import type { Action } from "@ai-pair/protocol"
import { applyChange, applyChanges, LineIds } from "../src/lines"
import { Player, type Scene } from "../src/player"
import type { Change } from "../src/ports"
import { applyEdits, rehearse, type Rehearsal } from "../src/rehearsal"
import { instant } from "../src/timeline"
import { FakeEditor, FakePanel, testConfig } from "./fake"

/** A deterministic random number generator, so a failure can be replayed. */
function random(seed: number): () => number {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31
    return seed / 2 ** 31
  }
}

/** Ids as their place in `seed`, if they're from it, or else in the order they first appear: comparable across runs. */
function shape(ids: readonly number[], seed: readonly number[]): string[] {
  const fresh = new Map<number, number>()
  return ids.map((id) => {
    const i = seed.indexOf(id)
    if (i !== -1) return `old ${i}`
    if (!fresh.has(id)) fresh.set(id, fresh.size)
    return `new ${fresh.get(id)}`
  })
}

/** One by one, as playback applies them. */
const oneByOne = (text: string, ids: readonly number[], changes: readonly Change[]) =>
  changes.reduce((v, c) => applyChange(v, c), { text, ids })

const splice = (text: string, c: Change) => text.slice(0, c.offset) + c.text + text.slice(c.offset + c.deleteLength)

describe("applying many changes at once", () => {
  const pieces = ["a", "b", " ", "\n", "\r\n", "xy", "\n  ", ""]

  function changes(text: string, next: () => number, count: number): Change[] {
    const list: Change[] = []
    let cursor = Math.floor(next() * (text.length + 1))
    for (let i = 0; i < count; i++) {
      const r = next()
      let change: Change
      if (r < 0.6) {
        // Typing at the cursor, which moves on.
        change = { offset: cursor, deleteLength: 0, text: pieces[Math.floor(next() * pieces.length)]! }
      } else {
        // Anywhere: inserting, deleting across lines, replacing.
        const offset = Math.floor(next() * (text.length + 1))
        const deleteLength = Math.floor(next() * Math.min(12, text.length - offset + 1))
        change = { offset, deleteLength, text: r < 0.8 ? "" : pieces[Math.floor(next() * pieces.length)]! }
        cursor = offset
      }
      text = splice(text, change)
      cursor = change.offset + change.text.length
      list.push(change)
    }
    return list
  }

  it("gives each line the identity applying them one by one does, in any order and place", () => {
    for (let round = 0; round < 3000; round++) {
      const next = random(round + 1)
      const lines = Array.from({ length: Math.floor(next() * 8) }, () => "x".repeat(Math.floor(next() * 4)) + (next() < 0.3 ? "\r" : ""))
      const text = lines.join("\n") + (next() < 0.5 ? "\n" : "")
      const ids = Array.from({ length: text.split("\n").length }, (_, i) => -(i + 1))
      const list = changes(text, next, 1 + Math.floor(next() * 30))
      const expected = oneByOne(text, ids, list)
      const actual = applyChanges({ text, ids }, list)
      expect(actual.text, `round ${round}`).toBe(expected.text)
      expect(shape(actual.ids, ids), `round ${round}`).toEqual(shape(expected.ids, ids))
      expect(applyEdits(text, list), `round ${round}`).toBe(expected.text)
    }
  })

  it("does the same far apart in a long text, and typing long enough to move its window", () => {
    const text = "line\n".repeat(3000)
    const ids = Array.from({ length: 3001 }, (_, i) => -(i + 1))
    const next = random(7)
    const typed: Change[] = []
    let at = 7000
    for (let i = 0; i < 6000; i++) {
      const piece = next() < 0.1 ? "\n" : next() < 0.05 ? "\r\n" : "q"
      typed.push({ offset: at, deleteLength: 0, text: piece })
      at += piece.length
    }
    const list = [{ offset: 10, deleteLength: 3, text: "" }, ...typed, { offset: 3, deleteLength: 9000, text: "z\n" }, { offset: 20_000, deleteLength: 4, text: "\n" }]
    const expected = oneByOne(text, ids, list)
    const actual = applyChanges({ text, ids }, list)
    expect(actual.text).toBe(expected.text)
    expect(shape(actual.ids, ids)).toEqual(shape(expected.ids, ids))
    expect(applyEdits(text, list)).toBe(expected.text)
  })
})

const scene = (): Scene => ({ turn: "agent", cursor: null, selection: null, point: null, focus: "cursor", pointFar: false, allowedCommands: new Set() })

/**
 * Rehearses the batches, and plays them in an editor, where each keystroke is an edit of its own.
 * Returns the text and the line identities of `name` both ways, as shapes.
 */
async function bothWays(files: Record<string, string>, name: string, batches: Action[][], crlf = false) {
  const editor = new FakeEditor()
  for (const [n, text] of Object.entries(files)) editor.files.set(editor.resolvePath(n), text)
  const file = editor.resolvePath(name)
  if (crlf) editor.crlf.add(file)
  const lines = LineIds.editor()
  const seed = lines.of(file, editor.files.get(file)!)

  let from: Rehearsal = { scene: scene(), texts: new Map(), lines, edits: new Set() }
  for (const actions of batches) {
    const r = await rehearse(editor, testConfig, from, actions, () => true)
    expect(r.result.status).toBe("completed")
    from = r.after
  }
  const rehearsed = from.texts.get(file)!

  const player = new Player(scene(), {
    editor,
    panel: new FakePanel(),
    pacing: instant,
    config: () => testConfig,
    speed: () => 1,
    render: () => {},
    confirm: () => Promise.resolve(true),
    lines: LineIds.editor(),
  })
  const original = editor.files.get(file)!
  for (const actions of batches) expect((await player.play(0, actions)).result.status).toBe("completed")
  const played = oneByOne(original, seed, editor.edits.filter((e) => e.file === file))
  expect(editor.edits.length).toBeGreaterThan(1)
  expect(rehearsed).toBe(played.text)
  expect(rehearsed).toBe(editor.files.get(file))
  return { rehearsed: shape(from.lines.of(file, rehearsed), seed), played: shape(played.ids, seed) }
}

describe("rehearsing typing", () => {
  it.each<[string, Record<string, string>, Action[][], boolean?]>([
    ["line breaks mid-line", { "a.ts": "one\ntwo\nthree\n" }, [[{ move: { file: "a.ts", line: 2, at: "t▌wo" } }, { type: "x\n  y\nz▌" }]]],
    ["at a line's start, with indentation", { "a.ts": "one\ntwo\n" }, [[{ move: { file: "a.ts", line: 2, at: "▌two" } }, { type: "  a\n  b\n▌" }]]],
    ["at the end, no final newline", { "a.ts": "one\ntwo" }, [[{ move: { file: "a.ts", line: 2, to: "line_end" } }, { type: "\nthree\n▌" }]]],
    ["into an empty file", { "a.ts": "" }, [[{ move: { file: "a.ts", line: 1, to: "line_end" } }, { type: "a\n\nb▌" }]]],
    ["with CRLF", { "a.ts": "one\r\ntwo\r\n" }, [[{ move: { file: "a.ts", line: 1, to: "line_end" } }, { type: "\nx(▌)\n" }]], true],
    ["over a selection, and deleting one", { "a.ts": "one\ntwo\nthree\nfour\n" }, [[
      { select: { file: "a.ts", line: 2, text: "two\nthr" } },
      { type: "2\n2b▌" },
      { select: { line: 4, text: "four" } },
      { delete: true },
      { type: "4\n▌" },
    ]]],
    ["in two places, over two batches", { "a.ts": "a\nb\nc\nd\n" }, [
      [{ move: { file: "a.ts", line: 3, to: "line_end" } }, { type: "\nc2▌" }],
      [{ move: { file: "a.ts", line: 1, at: "▌a" } }, { type: "top\n▌" }, { move: { line: 6, to: "line_end" } }, { type: "!\n▌" }],
    ]],
  ])("leaves the lines playing it one keystroke at a time does: %s", async (_, files, batches, crlf) => {
    const { rehearsed, played } = await bothWays(files, "a.ts", batches, crlf)
    expect(rehearsed).toEqual(played)
  })

  it("costs what the typing does, not that times the file's size", async () => {
    const line = "  const value = compute(alpha, beta, gamma) // and some more text\n"
    const text = line.repeat(Math.ceil(1_000_000 / line.length))
    const typed = Array.from({ length: 60 }, (_, i) => `    let x${i} = f(${i}, "a b c");`).join("\n").slice(0, 2000)
    const editor = new FakeEditor()
    const file = editor.resolvePath("big.ts")
    editor.files.set(file, text)
    const actions: Action[] = [{ move: { file: "big.ts", line: 8000, to: "line_end" } }, { type: `${typed}▌` }]

    const started = performance.now()
    const r = await rehearse(editor, testConfig, { scene: scene(), texts: new Map(), lines: LineIds.editor(), edits: new Set() }, actions, () => true)
    const rehearsing = performance.now() - started
    expect(r.result.status).toBe("completed")

    // What each keystroke cost before: applied to the whole text, and to its lines.
    const offset = text.indexOf("\n", line.length * 7999)
    let at = offset
    const keystrokes: Change[] = [...typed].map((ch) => ({ offset: (at += ch.length) - ch.length, deleteLength: 0, text: ch }))
    const before = performance.now()
    let v = { text, ids: LineIds.editor().of(file, text) }
    let copy = text
    for (const c of keystrokes) {
      v = applyChange(v, c)
      copy = splice(copy, c)
      // Each keystroke's edit read the text the last one left.
      copy.charCodeAt(0)
    }
    const perKeystroke = performance.now() - before
    expect(r.after.texts.get(file)).toBe(copy)
    expect(rehearsing * 3).toBeLessThan(perKeystroke)
  }, 30_000)
})
