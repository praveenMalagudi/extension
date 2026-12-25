# Changelog

All notable changes to the Agent Change Guard extension are documented here.

## [0.4.0] — 2026-12-26

### Changed

- **New sidebar.** It shows one session at a time: how many files and lines
  changed, **Accept all** and **Revert all**, and the messages, newest first.
  Each message lists its files with the lines added and removed, a coloured
  strip of the agent's steps (with failed ones named), its tokens, and buttons
  for Turn Flow, Change Flow and Restore. Click the session's name to switch to
  another one; its other actions are in the **⋯** menu.
- Reverting, restoring, accepting and removing are confirmed in the sidebar when
  they are started there, with the full list of files that will be put back,
  deleted or left alone, and can be undone from there. Started from the Command
  Palette, they ask in a dialog as before.
- If files change while such a question is open, you are asked again instead of
  something being done that was not listed.
- **＋** while a session is recording offers to end it.

### Added

- **All files**: everything the session changed, compared with how it started,
  and which messages changed each file. Before, this list was only there for
  sessions without messages.
- The message in progress lists its steps as they happen, not only once it is
  finished.
- Filter by file name or message.
- **Search all sessions** for a checkpoint: click the session's name and type
  part of a message, a file name or a session's name. A click on a result goes
  to that message.
- The list of sessions is in sections: recording now, recent (worked with in the
  last 7 days) and older. The info icon next to a section says what is in it.
- **Click a message to open all its diffs in one tab**, as for a commit. Files
  that cannot be shown there are named. The arrow next to the message folds and
  unfolds it.
- Pointing at a message shows all of it, also when it is long, and keeps
  showing it while the agent works.

## [0.3.1] — 2026-12-23

### Fixed

- **Nothing was tracked until the Agent Changes view was opened.** The
  extension now starts with the window, so the first message you send starts a
  session, as described.
- **Claude Code messages sent with a file open or text selected were skipped**,
  and so were messages that begin with pasted text. Their changes were counted
  under the message before. Each is now a turn of its own, and turns that begin
  with pasted text are labelled with your own words.
- **Revert and Restore could delete files that were there before the session.**
  A file with no stored copy was taken for one the agent had created. That was
  wrong for files over the size limit (after a window reload, all of them were
  listed as created), for files that were ignored when the session started, and
  for every file of an accepted session. A session now records what it did not
  copy, and a file is deleted only when it is known to be new. Files that
  cannot be put back are left alone and listed.
- Sessions started by 0.3.0 or older have no such record, so Revert and Restore
  do not delete any file in them.
- **Restore To Checkpoint missed files that a later turn had deleted or put
  back** to their original content. They are now restored.
- A folder deleted by the agent is recorded as the files it held, so reverting
  brings them back. Before, the revert failed.
- **Edits made while a session was starting could be missed**, or saved as the
  original version of the file. The project is now watched while it is copied,
  and a file that changed after your message but before it could be copied is
  listed as changed and never put back to the wrong content.
- **Restore To Checkpoint after a revert left files reverted** that only that
  turn, or an earlier one, had changed.
- **You are told when nothing is tracked.** If a session cannot be started (a
  full disk, for example), a message and the status bar say so. The same goes
  for transcripts that cannot be read and files that cannot be copied.
- **Messages typed while Claude Code is working** now get a turn of their own.
  Their changes were counted under the message before.
- **After opening a window again, the current turn listed every file changed in
  the session**, and Restore To Checkpoint announced files it had no need to
  touch. Both now go by what changed since the last turn. A file too large to
  store no longer shows up in later turns that did not change it.
- In Change Flow, the diff of a running message no longer gets stuck on
  "Loading the diff…".
- Two sessions can no longer start at the same time.
- A copy that was cut short (a full disk) is no longer kept as if it were whole.
- Reverting no longer writes through a link that replaced a file.
- Revert Session no longer says it succeeded when files could not be reverted.

### Added

- **Undo for Revert and Restore**, from the message that follows them or with
  **Undo Last Revert or Restore**. You are warned if files were edited since.
- **Limits on the space saved copies take.** The copies of sessions closed more
  than 30 days ago are deleted, and so are the oldest ones when a project's
  copies take more than 1 GB. The active session is never touched, the sessions
  stay listed, and you are told what was deleted. Change or turn off the limits
  with `agentChangeGuard.storage.keepDays` and `agentChangeGuard.storage.maxMB`.

### Changed

- The confirmation lists the files that will be put back, deleted and left
  alone. Deleted files go to the trash where there is one.
- **Mark as Accepted asks first**, because it deletes the saved copies and the
  undo history for good.
- Clicking a file of the current turn compares it with how the last turn left
  it. To compare it with the start of the session, run **Open Diff** from the
  Command Palette.
- After 7 days without a message, the next message starts a new session instead
  of adding to the old one, which stays listed. Sessions you started yourself
  go on. See `agentChangeGuard.newSessionAfterIdleDays`.
- Opening a window no longer reads every file of the project again, only those
  whose size or time changed.
- Accepted sessions no longer offer Revert or Restore: their stored copies are
  gone.
- A message does not start a session by itself in a window opened on your home
  folder or one above it, because that would copy all of it. **Start Session**
  still does.
- Opening a window no longer reads through every old transcript.

## [0.3.0] — 2026-12-21

![Change Flow: open a message's graph, select a file to see what connects to it, filter, go full screen, and move between messages](docs/images/change-flow-demo.gif)

**How to use Change Flow:** open **Agent Changes** in the activity bar, hover
a message and click its flow icon (or click **View Change Flow** in Turn
Flow). Select a file to see what changed in it and what connects to it. Press
**E** for full screen. [Full-quality video (MP4)](docs/images/change-flow-demo.mp4)

### Added

- **Change Flow**: a graph of what one message changed and how it connects to
  the rest of the code. Open it with **View Change Flow** in Turn Flow, the
  flow icon on a message in the sidebar, or the command of the same name.
  - The message's created, modified and deleted files, with lines added and
    removed, and the functions, classes and methods added, modified or removed
    in each (found by comparing the parsed declarations before and after, so
    reformatting is not a change).
  - Relationships come from the source: import statements the parser read,
    and uses of imported names that the syntax tree shows. Names a function
    declares for itself are never counted as uses. Thick arrows mark a file
    that uses a changed function or class; the details name it.
  - Direct and indirect dependents (up to three imports away), the files the
    changed files import, imports added in the message, and files that still
    import a file the message deleted.
  - Zoom, pan, fit to screen, search by file or symbol, filters, hover and
    selection highlighting, a details panel (path, change type, lines,
    symbols, imports, imported-by, inline diff, open file, open diff), and
    a menu to move between messages. Each message has its own graph, built
    from that message's stored before and after copies.
  - JavaScript and TypeScript (including JSX/TSX and the script parts of Vue,
    Svelte and Astro files) are read with the TypeScript parser, bundled
    separately and loaded on first use. Python is read from the text of its
    statements and labelled as such. If the parser cannot load, the panel says
    so and shows imports only; no functions or classes are guessed.
  - A shared import index of the project is built once, saved, and kept
    current from file events: a changed file is read again, nothing else.
    A message only reads the files in its own graph. Everything runs locally.
  - Files that import the changed files are found as the project is now, so
    an old message can show later edits to its dependents.
- **Change Flow is readable on large messages.** It opens with only the
  modified files, grouped by folder, with an "imported by N" count on each;
  selecting a file shows what connects to it. Fit-to-screen stops at a
  readable zoom instead of shrinking a big graph to dots. A full-screen toggle
  (**E**) hides everything but the graph, the filters and legend are
  collapsed, notes are one click away, and the side panel lists all changes by
  folder when nothing is selected.
- **Connected-file focus on the file map.** Hovering or keyboard-focusing a
  file now follows its whole import chain, not only direct neighbours: blue
  for what it imports, purple for what imports it, solid for direct links and
  dotted for links through other files. Unrelated files and arrows dim. The
  legend explains the colours.
- **Connected steps in the step flow.** Hovering or focusing a step now also
  highlights the other steps that touched the same files, and dims the rest.
  Before, only the file list lit up.

- **Automated tests** (`npm test`) for the transcript parsers, the line diff,
  the code analyzer, the import index and Change Flow.

### Changed

- The extension package now includes the TypeScript parser (about 3.4 MB) in
  its own file. It is loaded only when Change Flow is first opened, so the
  extension still starts as fast as before.

### Fixed

- **A "This session is being continued from a previous conversation…" item
  in the sidebar.** Claude Code writes that summary when it compacts a long
  chat; it was treated as a message you sent and started a turn that never
  finished. It is now ignored.
- **Interrupting Claude Code created a bogus turn.** Pressing Esc, or
  declining a tool, records "[Request interrupted by user]"; it was treated as
  a new message. It now ends the turn it belongs to, which the sidebar shows
  as "stopped".
- **The latest turn spun as "in progress" after the agent had finished.** The
  sidebar now reads the transcript: a finished turn shows ✓ "completed", an
  interrupted one "stopped", and only a turn still working spins. This works
  for Claude Code and Codex. For Codex, a stopped turn is recognised by its
  `turn_aborted` event, which has not yet been confirmed in a real Codex
  rollout; until then an interrupted Codex turn may keep spinning until your
  next message.

## [0.2.8] — 2026-12-08

### Added

- **File map** in Turn Flow: a second view of a turn showing the files it
  changed and the imports between them, plus the files that import a changed
  file without being changed (dimmed). Imports added in the turn are green;
  files that still import a file the turn deleted are red, with a warning.
  Click a changed file for its diff. Large maps are grouped by folder.
- Imports are read from TypeScript, JavaScript (including Vue, Svelte and
  Astro) and Python, as of the end of the turn, from the stored copies the
  turn diffs use, so an old turn is mapped as it was. Relative imports,
  `index` files and root `tsconfig.json` / `jsconfig.json` path aliases are
  followed; packages are not.

## [0.2.7] — 2026-12-04

### Added

- **Token usage per message**: each Claude Code or Codex turn shows the agent
  and the tokens it consumed (in and out); hover for fresh input, cache read,
  cache write, output, model requests and model. Read from the agent's own
  transcript and stored with the turn, so it outlives the transcript.
- **Token usage per session**, split by agent: a "Claude Code usage" and a
  "Codex usage" row with totals and message counts, including messages that
  changed no files. The running turn updates live.
- Turn Flow shows the turn's usage in its header.
- Sessions recorded by earlier versions are filled in from the transcripts
  that still exist; their totals are marked "≥" because they are incomplete.

Usage is reported in tokens. Neither agent records credits or cost.

## [0.2.6] — 2026-11-17

![Turn Flow: open a turn from the sidebar, replay it, and open that turn's diff](docs/images/turn-flow-demo.gif)

**How to use Turn Flow:** open **Agent Changes** in the activity bar, hover a
turn and click its flow icon, then press **Replay**. Click a changed file to
see what that turn changed, and use **‹ ›** to move between turns.
[Full-quality video (MP4)](docs/images/turn-flow-demo.mp4) ·
[Screenshot](docs/images/turn-flow.png)

### Added

- **Turn Flow** (`Agent Change Guard: Show Turn Flow`): a flowchart of one
  agent turn, from the user message through every step the agent took (reads,
  searches, edits, commands, subagents and their steps, web calls) to the files
  that changed, with an animated replay, live updates for the turn in progress,
  click-through to diffs, and navigation between turns. Opened from the flow
  icon on a turn, the current turn, or a session's context menu.
- **Agent steps** in the sidebar: each Claude Code or Codex turn lists the
  steps the agent took; clicking one opens the turn diff of the file it wrote
  or the file it read.
- **Unattributed change warnings**: files a finished turn changed that no
  recorded agent step wrote (for example a shell command, formatter, or build
  step) are marked "no agent edit" in the sidebar and called out in Turn Flow.
  Claude Code's own record of files a Bash command edited counts as a write.
  So does Codex's own record of the files each patch changed.

### Fixed

- **Codex turns were not detected** with current Codex versions, which record
  user messages in a newer format (and rewrite older rollouts into it). Both
  formats are now recognised, so Codex turns become checkpoints again.
- Codex's own subagents (such as the approval reviewer) no longer start new
  turns: their rollouts share the workspace folder but are skipped.
- Turns recorded before Codex rewrote a rollout are found again: when a
  turn's message has moved to another line, it is located by its text.
- **The first Claude Code message in a new project was missed.** In a folder
  where Claude Code had never been used, that first turn (and its changes)
  was skipped as if it were old history. It now starts a turn like any other.

## [0.2.5] — 2026-06-16

### Changed

- Improved Marketplace/Open VSX search metadata so the extension is easier to
  find for agent, AI agent, Claude Code, Codex, Cursor Agent, diff, and revert
  searches.

## [0.2.4] — 2026-06-15

### Added

- **Open Original Message** action for Claude Code and Codex turns. The action
  opens the closest supported platform session/thread link and keeps the exact
  local transcript line as fallback.

### Changed

- Refined the marketplace icon so the shield mark is centered and no longer
  shows the extra outer circle/corner artifacts.

## [0.2.3] — 2026-06-14

OpenAI Codex CLI support.

### Added

- **Codex CLI integration**: while a session is active, the extension tails
  the Codex CLI's rollout transcripts (`~/.codex/sessions/`) for the workspace
  and automatically creates a checkpoint per user message — the same per-turn
  tracking Claude Code already had. Controlled by
  `agentChangeGuard.codex.autoCheckpoint` (on by default).
- Optional auto-start for Codex: `agentChangeGuard.codex.autoStartSession`
  starts a session on the first Codex message when none is active.

### Changed

- `agentChangeGuard.claudeCode.autoStartSession` now defaults to `true`, so
  tracking begins on the first agent message without manually starting a
  session.
- Rewrote the README to document Codex support and correct the settings table.

## [0.2.0] — 2026-06-10

Per-turn tracking.

### Added

- **Checkpoints**: sessions are now organised turn by turn. Each checkpoint
  records the files changed during that turn, with content stored as
  deduplicated blobs in private storage.
- **Claude Code integration**: while a session is active, the extension tails
  Claude Code's transcript files for the workspace and automatically creates
  a checkpoint per user message, labelled with the message. Controlled by
  `agentChangeGuard.claudeCode.autoCheckpoint` (on by default).
- Optional auto-start: `agentChangeGuard.claudeCode.autoStartSession` starts
  a session on the first Claude Code message when none is active (off by
  default).
- **Create Checkpoint** command for manual turn boundaries with any agent.
- **Restore To Checkpoint**: rewind the workspace to the end of any turn —
  files changed by later turns are restored, earlier work is kept, history
  is preserved.
- Per-turn diffs: click a file under a checkpoint to see that turn's
  before ↔ after.
- Explorer file decorations (✦ badge, git-style colors) on files changed
  during the active session.
- Status bar now also shows the turn count.

## [0.1.0] — 2026-06-10

First publishable release.

### Added

- Settings: `agentChangeGuard.ignoreDirectories`, `agentChangeGuard.respectGitignore`,
  and `agentChangeGuard.maxFileSizeMB`.
- The workspace root `.gitignore` is respected when tracking and snapshotting
  (can be turned off).
- Status bar item showing the active session and its change count; click to
  open the Agent Changes view.
- **Remove Session** command: deletes a session and its snapshot data
  (workspace files are untouched).
- Reconcile on startup: edits made while the window was closed are detected
  when an active session is resumed.
- Binary files are detected before opening a diff, with an "Open Anyway"
  escape hatch.

### Changed

- Change detection is now content-based: a file is only listed as *Modified*
  if its bytes actually differ from the baseline (no more false positives from
  formatters or no-op saves), and a file edited back to its original content
  drops off the list.
- Session persistence is debounced, so bulk agent edits no longer trigger a
  storage write per file event.
- The extension is bundled with esbuild for faster startup and a smaller
  package.

## [0.0.1]

- Initial MVP: manual sessions, workspace baseline snapshots, change tree,
  diff, per-file and per-session revert, accept.
