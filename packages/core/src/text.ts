// Offset <-> line/column conversions. Lines and columns are 1-based.

export type Position = { line: number; column: number }

export function position(text: string, offset: number): Position {
  let line = 1
  let lineStart = 0
  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) {
    line++
    lineStart = i + 1
  }
  return { line, column: offset - lineStart + 1 }
}

/** Where `line` starts, and where its newline is, or the text ends; none past the last line. */
export function lineBounds(text: string, line: number): { start: number; end: number } | undefined {
  let start = 0
  for (let l = 1; l < line; l++) {
    const next = text.indexOf("\n", start)
    if (next === -1) return undefined
    start = next + 1
  }
  const end = text.indexOf("\n", start)
  return { start, end: end === -1 ? text.length : end }
}

/**
 * A line cut to `max` characters, around offset `at` in it, if it's longer: what's cut is noted
 * at each end, in brackets, so it isn't taken for the code.
 */
export function clipLine(line: string, max: number, at = 0): string {
  if (line.length <= max) return line
  const start = Math.max(0, Math.min(at - Math.floor(max / 2), line.length - max))
  const end = start + max
  const head = start > 0 ? `[${start} more characters…] ` : ""
  const tail = end < line.length ? ` […${line.length - end} more characters]` : ""
  return head + line.slice(start, end) + tail
}

/** The longest a line is quoted in a message or a candidate's context. */
export const MAX_QUOTED_LINE = 200

export function splitLines(text: string): string[] {
  return text.split(/\r?\n/)
}

/**
 * A file's lines, as the agent is shown them: a newline at the end ends the last line, and doesn't
 * start an empty one after it. An empty file has no lines.
 */
export function fileLines(text: string): { lines: string[]; finalNewline: boolean } {
  if (text === "") return { lines: [], finalNewline: true }
  const lines = splitLines(text)
  const finalNewline = text.endsWith("\n")
  if (finalNewline) lines.pop()
  return { lines, finalNewline }
}

export function lineText(text: string, line: number): string {
  return splitLines(text)[line - 1] ?? ""
}

/** The offset of the end of a line (before its newline), clamped to the document. */
export function lineEnd(text: string, line: number): number {
  let offset = 0
  for (let l = 1; l < line; l++) {
    const next = text.indexOf("\n", offset)
    if (next === -1) break
    offset = next + 1
  }
  const end = text.indexOf("\n", offset)
  const stop = end === -1 ? text.length : end
  return stop > offset && text[stop - 1] === "\r" ? stop - 1 : stop
}

export function isLineStart(text: string, offset: number): boolean {
  return offset === 0 || text[offset - 1] === "\n"
}

/** Raw terminal output as plain text: no escape sequences, carriage-return overwrites resolved. */
export function terminalText(raw: string): string {
  const plain = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
  return plain
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const parts = line.split("\r").filter((p) => p !== "")
      return (parts.at(-1) ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trimEnd()
    })
    .join("\n")
    .trim()
}
