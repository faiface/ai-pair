import { createPatch } from "diff"

/** Changed lines beyond which a diff isn't worked out: it would take seconds, and say little. */
const MAX_EDIT_LINES = 1000
const MAX_DIFF_MS = 500
/** A longer diff is replaced by a note. */
const MAX_DIFF_CHARS = 20_000

/**
 * A unified diff of the change, hunks only (the file is named in the event). Too large a change
 * gets a one-line note instead, to `read` the file.
 */
export function fileDiff(file: string, before: string, after: string): string {
  const patch = createPatch(file, before, after, undefined, undefined, {
    context: 2,
    maxEditLength: MAX_EDIT_LINES,
    timeout: MAX_DIFF_MS,
  })
  if (patch === undefined) return tooLarge(before, after)
  const firstHunk = patch.indexOf("\n@@")
  const diff = firstHunk === -1 ? "" : patch.slice(firstHunk + 1).trimEnd()
  return diff.length > MAX_DIFF_CHARS ? tooLarge(before, after) : diff
}

function tooLarge(before: string, after: string): string {
  const lines = (text: string) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0))
  return `@@ -1,${lines(before)} +1,${lines(after)} @@ (too much changed to show: \`read\` the file)`
}
