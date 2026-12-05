# Changelog

## Unreleased

- The agent's connection and the editor now prove to each other that they
  know the window's secret without sending it (protocol version 4: reload VS
  Code and restart the agent after updating). A program that took over a
  closed window's port learns nothing.
- Web pages can't connect to the editor, few connections may wait to
  authenticate, and a rejected connection can't go on to start a session.
- A session belongs to the agent that started it: an agent still connected
  after its session can't act in a later one, such as the demo, and its
  disconnecting doesn't end it.
- An agent's working directory outside the workspace is ignored, so it can't
  widen which of your edits it hears about.
- When a message is over `aiPair.maxMessageMB`, the agent is told so, rather
  than that the window was reloaded.
- Window files are written atomically, kept private, and those of crashed
  windows are cleaned up; a malformed one no longer stops sessions starting.
- No copy of your documents is kept, nor read on each keystroke, outside a
  session.
- The agent never works in a diff's git side of a file.
- The agent's commands don't reuse a terminal in which you started something.
- The `pair-mcp` launcher works from any install path, and is rewritten only
  when it changes. Agent configuration files are written atomically, keeping
  symlinks and permissions, and Claude Code keeps its old entry if setting up
  fails.
- The demo asks before replacing changes in its files, saved or not, and ends
  its session even when it was paused for long.
- `end` no longer cuts off a batch that's still playing when it waits too
  long: it says it's waiting, and the agent calls it again.
- Interrupting while a file is saved before a command keeps the command from
  running, and no longer leaves playback stuck on the run prompt.
- A `delete` deletes what's selected when it plays, not what was selected
  before your edit moved it.
- A change by another tool while the agent's batch is being checked makes it
  check the batch again, so it never types on a line that moved.
- Ending the session yourself reports the batch you cut off. A rejected batch
  whose report raced with a cancellation is reported again. A cancelled call
  that was still being checked is released at once.
- After taking your turn, the agent waits for you to pause again before it
  hears about your next edit.
- Typing `\r\n` into a CRLF file no longer doubles the carriage return.
- Large changes are summarized instead of diffed, so a formatter or checkout
  can't freeze the editor; finding text in a long file is no longer quadratic.
- Long lines are cut in reports and errors, and `read` returns at most about
  2,000 lines at a time, saying where to read on.

## 0.1.0

The first release.

- Your coding agent gets its own cursor in the editor, types at a human pace,
  and explains what it's doing in the **Pair** panel.
- Reply, interrupt, or edit the code at any moment, and the agent's next move
  takes it into account. Select some code to ask about it.
- **My turn** lets you write a part yourself while the agent navigates.
- The agent's commands play in an *AI Pair* terminal, after you allow them.
- The speed menu sets the pace, from 0.4× to 3.0×.
- **AI Pair: Set Up Agent** connects Claude Code, Codex, OpenCode, Gemini CLI
  and Cursor. GitHub Copilot needs no setup.
- **AI Pair: Play Demo Session** shows what it's like without an agent.
