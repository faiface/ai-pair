// Line identities: which lines of a file stay the same lines through edits. A line number the agent
// was shown stays good only while its line keeps that number; see "Only numbers the agent has been
// shown" in PROTOCOL.md.

import type { Change } from "./ports"

/** A file's text, and the identity of each of its lines. */
type Version = { text: string; ids: readonly number[] }

/** Lines shown to the agent: their numbers in `file` (absolute) when it read `text`. */
export type Sighting = { file: string; text: string; lines: number[] }

/** Shared by all trackers, so an identity never means two lines. */
let nextId = 1

function fresh(): number {
  return nextId++
}

function newlines(text: string, from = 0, to = text.length): number {
  let n = 0
  for (let i = text.indexOf("\n", from); i !== -1 && i < to; i = text.indexOf("\n", i + 1)) n++
  return n
}

/**
 * The version after `change`. A line keeps its identity wherever its text goes: typing a line
 * break after it leaves it in place, one before it moves it down. A line whose text is all
 * replaced keeps its place; lines the change makes are new.
 */
export function applyChange(v: Version, change: Change): Version {
  const { text } = v
  const start = change.offset
  const end = change.offset + change.deleteLength
  const after = text.slice(0, start) + change.text + text.slice(end)
  const a = newlines(text, 0, start)
  const b = a + newlines(text, start, end)
  const k = newlines(change.text)
  // Within one line: every line keeps its place.
  if (a === b && k === 0) return { text: after, ids: v.ids }

  const lineStart = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1
  let lineEnd = text.indexOf("\n", end)
  if (lineEnd === -1) lineEnd = text.length
  if (lineEnd > end && text[lineEnd - 1] === "\r") lineEnd--
  // What's left of the first line before the change, and of the last one after it.
  const prefix = start > lineStart
  const suffix = end < lineEnd

  const ids = Array.from({ length: k + 1 }, fresh)
  if (prefix) ids[0] = v.ids[a]!
  else if (a === b) ids[suffix ? k : 0] = v.ids[a]!
  if (b > a && suffix && (k > 0 || !prefix)) ids[k] = v.ids[b]!
  return { text: after, ids: [...v.ids.slice(0, a), ...ids, ...v.ids.slice(b + 1)] }
}

/**
 * The version after `changes`, one after another: the same as `applyChange` for each. Changes near
 * each other, like the keystrokes of typing, are applied to a window of the whole lines around
 * them, so each costs what those lines do, not what the file does.
 */
export function applyChanges(v: Version, changes: readonly Change[]): Version {
  if (changes.length === 1) return applyChange(v, changes[0]!)
  let w: Window | undefined
  for (const change of changes) {
    if (w && !fits(w, change)) {
      v = close(w)
      w = undefined
    }
    w ??= open(v, change)
    slide(w, change.offset - w.from)
    w.v = applyChange(w.v, { ...change, offset: change.offset - w.from })
  }
  return w ? close(w) : v
}

/**
 * Whole lines of `src`, from `from`, as edited: `v`. Before them, `head`; after them, `src` from
 * `to`. Unless that's its end, `v` ends in a line break, and its last line, with no text, stands
 * for the line at `to`.
 */
type Window = {
  head: string[]
  headIds: (readonly number[])[]
  from: number
  v: Version
  src: Version
  to: number
  /** The line of `src` at `to`. */
  toLine: number
}

/** Farther than this from the window, a change gets a window of its own. */
const NEAR = 4096

function open(v: Version, change: Change): Window {
  const { text } = v
  const end = change.offset + change.deleteLength
  const from = change.offset === 0 ? 0 : text.lastIndexOf("\n", change.offset - 1) + 1
  const lineEnd = text.indexOf("\n", end)
  const to = lineEnd === -1 ? text.length : lineEnd + 1
  const fromLine = newlines(text, 0, from)
  const toLine = fromLine + newlines(text, from, to)
  return {
    head: [text.slice(0, from)],
    headIds: [v.ids.slice(0, fromLine)],
    from,
    v: { text: text.slice(from, to), ids: v.ids.slice(fromLine, toLine + 1) },
    src: v,
    to,
    toLine,
  }
}

/** Whether the window holds the lines `change` is in, whole, once it takes in a few more. */
function fits(w: Window, change: Change): boolean {
  const start = change.offset - w.from
  const end = start + change.deleteLength
  if (start < 0 || end > w.v.text.length + NEAR) return false
  while (end >= w.v.text.length && w.to < w.src.text.length) grow(w)
  return end <= w.v.text.length
}

/** Takes the next line after the window into it. */
function grow(w: Window): void {
  const lineEnd = w.src.text.indexOf("\n", w.to)
  const to = lineEnd === -1 ? w.src.text.length : lineEnd + 1
  const toLine = w.toLine + (lineEnd === -1 ? 0 : 1)
  w.v = { text: w.v.text + w.src.text.slice(w.to, to), ids: [...w.v.ids, ...w.src.ids.slice(w.toLine + 1, toLine + 1)] }
  w.to = to
  w.toLine = toLine
}

/** Moves the lines well before `at` out of the window, so it stays small however long the typing. */
function slide(w: Window, at: number): void {
  if (at < NEAR) return
  const cut = w.v.text.lastIndexOf("\n", at - 1) + 1
  if (cut === 0) return
  const lines = newlines(w.v.text, 0, cut)
  w.head.push(w.v.text.slice(0, cut))
  w.headIds.push(w.v.ids.slice(0, lines))
  w.from += cut
  w.v = { text: w.v.text.slice(cut), ids: w.v.ids.slice(lines) }
}

function close(w: Window): Version {
  return {
    text: w.head.join("") + w.v.text + w.src.text.slice(w.to),
    ids: [...w.headIds.flat(), ...w.v.ids, ...w.src.ids.slice(w.toLine + 1)],
  }
}

/** A version with changes not yet applied: they are when it's asked for, all at once. */
type Pending = { prev?: Entry; change?: Change; applied?: Version }
type Entry = Version | Pending

function resolve(entry: Entry): Version
function resolve(entry: Entry | undefined): Version | undefined
function resolve(entry: Entry | undefined): Version | undefined {
  if (!entry || "ids" in entry) return entry
  if (entry.applied) return entry.applied
  const changes: Change[] = []
  let e: Entry = entry
  while (!("ids" in e) && !e.applied) {
    changes.push(e.change!)
    e = e.prev!
  }
  // Shared by copies, so applied once, with the same new identities for all of them.
  entry.applied = applyChanges("ids" in e ? e : e.applied!, changes.reverse())
  entry.prev = entry.change = undefined
  return entry.applied
}

/** The identities of the lines of files, as they're edited. */
export class LineIds {
  private constructor(
    /** What a copy hasn't tracked itself comes from here: the editor's. */
    private readonly base: LineIds | undefined,
    private readonly versions: Map<string, Entry>,
  ) {}

  /** For the files in the editor. */
  static editor(): LineIds {
    return new LineIds(undefined, new Map())
  }

  /**
   * The identities of the lines of `text`, the file's text now. A text it doesn't know, say
   * after a change it didn't hear about, gets new ones: nothing is known about its lines.
   */
  of(file: string, text: string): readonly number[] {
    return this.version(file, text).ids
  }

  /** Whether it, or the editor's it copies, tracks the file. */
  has(file: string): boolean {
    return this.versions.has(file) || (this.base?.has(file) ?? false)
  }

  /**
   * Follows a change to a file, if it tracks the file. Call `of` with the text before it first.
   * Applied once the file's lines are asked for, with the changes after it: typing makes many.
   */
  apply(file: string, change: Change): void {
    const prev = this.versions.get(file)
    if (prev) this.versions.set(file, { prev, change })
  }

  /**
   * A copy forgets what it holds of a file it doesn't edit, after a change to it there: it takes
   * the editor's identities again, the same ones, instead of making its own for the change.
   */
  forget(file: string): void {
    if (this.base) this.versions.delete(file)
  }

  /** A copy to play batches in memory: its changes don't affect this one. */
  fork(): LineIds {
    return this.base ? new LineIds(this.base, new Map(this.versions)) : new LineIds(this, new Map())
  }

  /**
   * Takes the identities from a copy where batches played in memory, for the files that now read
   * as they did there: so the lines those batches typed are the same lines in both.
   */
  adopt(played: LineIds): void {
    for (const [file, entry] of played.versions) {
      const v = resolve(entry)
      if (resolve(this.versions.get(file))?.text === v.text) this.versions.set(file, v)
    }
  }

  private version(file: string, text: string): Version {
    const known = resolve(this.versions.get(file))
    if (known?.text === text) return known
    const lent = this.lent.get(file)
    const v = this.base?.lend(file, text) ?? (lent?.text === text ? lent : { text, ids: Array.from({ length: newlines(text) + 1 }, fresh) })
    this.versions.set(file, v)
    return v
  }

  /** Lines a copy was given for a text of a file other than the one the editor holds. */
  private readonly lent = new Map<string, Version>()

  /**
   * The editor's lines for a copy. For a text other than the one it holds, the editor may be yet
   * to hear of a change, or have heard of one since the copy read the file: either way, the copy
   * gets lines of their own, the same for every copy and for the editor if it comes to that text,
   * without replacing those the editor holds.
   */
  private lend(file: string, text: string): Version {
    const known = resolve(this.versions.get(file))
    if (!known || known.text === text) return this.version(file, text)
    const lent = this.lent.get(file)
    if (lent?.text === text) return lent
    const v = { text, ids: Array.from({ length: newlines(text) + 1 }, fresh) }
    this.lent.set(file, v)
    return v
  }
}
