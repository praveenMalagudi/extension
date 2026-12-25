# Agent Change Guard

Track, diff, and revert every file change made during an AI agent session —
turn by turn. Works with **Claude Code** and the **OpenAI Codex CLI** out of
the box, and with Cursor Agent or manual work via sessions and manual
checkpoints, in VS Code or Cursor.

**It never touches git.** Baselines and checkpoints are plain file copies kept
in the extension's private storage, so reverting leaves your commits, index and
stash alone. Uncommitted work from before the session is part of the baseline.
Reverting a file does undo *every* edit made to it since the session started,
including your own, so each revert says what it will change first and can be
undone.

![The Agent Changes sidebar: messages filling in while the agent works, all diffs of a message in one tab, the agent's steps, search across sessions, and a restore that is undone](docs/images/sidebar-demo.gif)

[Watch the demo in full quality (MP4)](docs/images/sidebar-demo.mp4)

*Recorded with Claude Code working on a small example project (a shopping
cart). Its working time is sped up.*

## Why

AI agents can touch dozens of files in one turn. Before you accept that work,
you want to see exactly what changed — per message, not just per session — and
be able to rewind to any point, without committing first and without trusting
the agent's own summary.

## Features

- **Per-turn checkpoints**: with Claude Code and Codex, every user message
  automatically becomes a checkpoint labelled with that message. It lists
  exactly which files the turn touched, each with its diff against its state
  before the turn.
- **Auto session start**: the first agent message starts a session for you
  (configurable), so tracking begins without you remembering to.
- **Restore to checkpoint**: rewind the workspace to the end of any turn.
  Files changed by later turns are restored; earlier work is kept.
- **Open original message**: jump from a turn back to the closest supported
  Claude Code or Codex session/thread, with the exact local transcript line as
  fallback.
- **Turn Flow**: see *how* a turn happened, not just what changed. A
  flowchart of every step the agent took — files it read, searches, edits,
  commands (with failures), subagents and their own steps — ending in the files
  that changed, with an animated replay. The sidebar lists each turn's steps
  too.
- **File map**: the files a turn changed and the imports between them, with
  the files that import a changed file (but were not changed) dimmed. Flags
  imports added in the turn and files that still import a file the turn
  deleted. TypeScript/JavaScript and Python.
- **Change Flow**: see what one message changed *inside* each file (lines,
  functions, classes) and what that could affect: a graph of the files it
  changed, what imports them (directly or through other files) and what they
  import, with the files that use a changed function or class marked. Opens
  on the modified files; select a file to see its connections and its diff.
  TypeScript/JavaScript are read with a real parser; Python from its text.
- **Unattributed change warnings**: files a turn changed that no agent edit
  wrote (a shell command, formatter, build step, another tool, or you) are
  flagged in the sidebar and in Turn Flow.
- **Agent Changes** sidebar: a session's messages, newest first, each with its
  files (A/M/D, lines added and removed), the agent's steps and the tokens it
  used, filled in while the agent works. **All files** lists everything the
  session changed.
- **All diffs of a message in one tab**: click a message to review everything it
  changed, as you would a commit. Files that cannot be shown there (binary, or
  too large to store) are named.
- **Search across sessions** for a checkpoint, by message, file name or session
  name, and jump to it.
- Built-in diffs: per-turn (before ↔ after the turn, or ↔ now for the current
  one) and, under **All files**, for the whole session (baseline ↔ current).
- Revert a single file, revert a whole session, or accept and keep changes.
- **See what a revert or restore will do first**: the files it will put back,
  delete or leave alone are listed before you confirm, all of them when you
  start it in the sidebar.
- **Undo a revert or restore**: click **Undo** in the notice that follows it,
  or run `Agent Change Guard: Undo Last Revert or Restore`. The last 10 of each
  session are kept for as long as its saved copies are.
- **Tells you when it is not tracking**: if a session cannot be started, a
  message and the status bar say so.
- **Only new files are deleted**: reverting removes a file only when it is
  known not to have existed at that point, and moves it to the trash. Anything
  else it cannot put back is left alone and listed.
- Explorer badges (✦) on files changed during the active session.
- Status bar counter showing changes and turns while recording.
- Content-based detection: files only appear if their bytes actually changed;
  a file edited back to its original content drops off the list.
- Respects your `.gitignore` plus a configurable ignore list.
- Changes made while the window was closed are picked up on reload.

## The sidebar

Open **Agent Changes** in the activity bar.

| A session and its messages | The steps of a message |
| --- | --- |
| ![A session: 11 files changed, Accept all and Revert all, and its messages with their files, steps and tokens](docs/images/sidebar.png) | ![A message with its steps listed: the files the agent wrote and the commands it ran, one of them failed](docs/images/agent-steps.png) |
| **Search in all sessions** | **Before a restore** |
| ![Searching all sessions for "shipping": three messages in two sessions](docs/images/session-search.png) | ![The question before a restore: 8 files put back to an earlier version, 3 files deleted](docs/images/restore.png) |

- **At the top** is the session you are looking at: its files and lines changed,
  **Accept all…** and **Revert all…**. Click its name to switch to another
  session, or to search them all. The rest is in its **⋯** menu.
- **Messages** has one entry per message, newest first. The one in progress
  fills in while the agent works.
  - Point at a message to read the whole prompt.
  - Click it to open all its diffs in one tab. Click a file for just that one.
  - The arrow folds and unfolds its files. **⋯** (or a right-click) has
    everything you can do with it.
- **The coloured strip** is the agent's steps, one piece each: red ones failed.
  Click **N steps** to list them, and a step to open the file it wrote (as that
  turn's diff) or read. Point at a step for the full command.
- **No agent edit** marks a file that changed although no step of the agent
  wrote it. In the picture, a file it deleted with `rm`.
- **All files** lists everything the session changed, compared with how it
  started, and which messages changed each file.
- **The magnifier** filters the messages or files of this session.

![All the diffs of one message in one tab, next to the sidebar](docs/images/all-diffs.png)

## Usage with Claude Code or Codex

1. Run `Agent Change Guard: Start Session` (or click **＋** above the
   sidebar) before — or while — the agent works. With auto-start on
   (the default), simply sending the agent a message starts a session.
2. Chat with the agent as usual. Each message you send closes out the previous
   turn into a checkpoint named after that message.
3. Click a message in the sidebar to open the diffs of all its files in one
   tab, as for a commit. Its files are listed below it: click one for just that
   diff. The arrow folds the list. Point at a message to read all of it.
4. Click the external-link icon below a message to reopen the related
   Claude Code/Codex session or thread when the platform supports it.
5. Click **Restore…** on a message to rewind later work. You see what will
   change first, and can undo it afterwards.
6. Click **Turn flow** on a message (or the current one) to open **Turn Flow**.
7. **Accept all…** keeps the changes, **Revert all…** undoes them. The session's
   other actions are in its **⋯** menu. A click on its name lists all sessions
   (recording now, recent and older) and searches them: type part of a message,
   a file name or a session's name, and click a result to go to that message.

## Turn Flow

![Opening Turn Flow from a message in the sidebar, replaying it, opening a file's diff, the File map, and moving to another message](docs/images/turn-flow-demo.gif)

[Watch the demo in full quality (MP4)](docs/images/turn-flow-demo.mp4)

Turn Flow reconstructs a turn from the agent's own transcript: the user
message, then each step in order, then the files that changed.

### How to use it

1. Open **Agent Changes** in the activity bar. Each message lists the files it
   changed and the steps the agent took.
2. Click **Turn flow** on a message. You can also right-click a message, use the
   session's **⋯** menu, or run `Agent Change Guard: Show Turn Flow` from the
   Command Palette.
3. Press **Replay** to play the turn back step by step.
4. Click a changed file to see what that turn changed.
5. Use **‹ ›** at the top to move between turns.

![Turn Flow for one Claude Code turn: the message, every step the agent took, and the files it changed](docs/images/turn-flow.png)

- **Replay** plays the turn back step by step, paced by the real time between
  steps (0.5×–4×). Files light up in the side panel as the agent touches them.
  Use the scrubber or ←/→ to move through it, Space to play or pause.

  ![A replay half way through: the steps so far are shown and the files they touched are lit](docs/images/turn-flow-replay.png)

- Click a changed file (or the step that wrote it) for that turn's diff; click
  a read file to open it. Hover a file, or a step, to highlight every step
  that touched the same files; the rest of the flow dims.
- ‹ › moves between turns. The current turn updates live while the agent
  works, and keeps showing once it becomes a checkpoint.
- Files changed in a turn with no matching agent edit are called out at the
  top. They are checked only for finished turns with a readable transcript.

### Change Flow

![Change Flow: open a message's graph, select a file to see what connects to it, filter, go full screen, and move between messages](docs/images/change-flow-demo.gif)

[Full-quality video (MP4)](docs/images/change-flow-demo.mp4) · [Screenshot](docs/images/change-flow.png) · [Full screen](docs/images/change-flow-full.png)

*The demo runs on a small example project (a shopping cart) in which an agent
adds coupon codes and removes an old discount.*

Click **View Change Flow** in Turn Flow (or **Change flow** on a message in the
sidebar) to see what one message changed and how it connects to the code
around it. Every message has its own graph.

- Boxes are files. Changed files are marked A, M or D with the lines added
  and removed, and list the functions and classes that were added (+),
  modified (~) or removed (−). Dashed boxes are files that were not changed:
  the files that import a changed file, directly or through other files
  (dependents), and the files a changed file imports.
- Arrows point from the importing file to the file it imports. A thick orange
  arrow means the importing file uses a function or class the message
  changed. Green arrows are imports added in the message; red dashed arrows
  are files that still import a file the message deleted.
- Click a file for its details: what changed, what it imports, what imports
  it, and the message's diff of it. Click **used by N** on a changed symbol
  to light up the files that use it. Double-click a file to open it.
- It opens showing only the **modified** files, grouped by folder, each with
  its functions and classes and how many files import it (← N). Select a file
  and the files directly connected to it appear around it. **Filters** adds
  created and deleted files, imported files, dependents, indirect dependents,
  files connected to only one changed file, or only files that use changed
  code. With no file selected, the side panel lists the shown changes by folder.
- Drag to pan, scroll to pan, Ctrl or Cmd with scroll (or + and −) to zoom,
  **F** to fit, **E** (or the expand button) for full screen, **/** to search
  files, functions and classes. Fit-to-screen never shrinks the text below a
  readable size: a very large graph starts at the top-left and you scroll.

Relationships are read from the code, not guessed. JavaScript and TypeScript
(including JSX, TSX, and the script parts of Vue, Svelte and Astro files) are
parsed with the TypeScript parser, which is loaded the first time you open a
Change Flow. Python is read from the text of its statements and marked
"text-based". Dependents are found from an index of the project's imports that
is built once, saved, and updated as files change; they reflect the project as
it is now, so an old message can show later edits to its dependents. All of it
runs on your machine.

### File map

Switch Turn Flow to **File map** to see how the turn's changes connect:

- Every file the turn changed, with the imports between them. Arrows point
  from the importing file to the file it imports.
- Dimmed, dashed boxes are files that import a changed file but were not
  changed in the turn: the places a change can break without showing up in
  the diff.
- Green arrows are imports added in this turn. Red dashed arrows are files
  that still import a file the turn deleted, and a warning lists them.
- Click a changed file for its diff, any other file to open it. Large maps
  are grouped by folder; click a folder to expand it.
- **Hover (or focus with the keyboard) a file** to see everything it is
  connected to and dim the rest. Blue is what the file imports, following the
  arrows; purple is what imports it. Solid links are direct; dotted links and
  faded boxes go through other files.

Imports are read from the text of TypeScript, JavaScript (including Vue,
Svelte and Astro) and Python files, as they were at the end of the turn,
from the same stored copies the turn diffs use. Relative imports, `index`
files, `.js` written for `.ts` files and path aliases in the root
`tsconfig.json` or `jsconfig.json` are followed; packages, aliases in other
config files, AMD `define()` modules and import paths built at runtime are
not. The map lists changed files in other languages and anything it could
not read. A session's map is unavailable once the session is accepted,
because accepting deletes its stored copies.

Turn Flow needs the turn's transcript, so it shows steps for Claude Code and
Codex turns only; manual checkpoints show their changed files. Nothing is
stored: steps are read from the transcript on demand, so a deleted transcript
means a files-only view.

Turn detection is automatic: Claude Code transcripts are tailed under
`~/.claude/projects/` and Codex rollout transcripts under `~/.codex/sessions/`.
Auto-start and auto-checkpoint can each be toggled per agent in settings.

## Usage with other agents (or by hand)

Start a session, let the agent work, and run
`Agent Change Guard: Create Checkpoint` whenever you want to mark a boundary.
Without checkpoints, a session shows a flat list of cumulative changes —
diff, revert per file, revert the session, or accept.

All commands are in the command palette under `Agent Change Guard: …`.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `agentChangeGuard.ignoreDirectories` | `node_modules`, `.git`, `dist`, … | Directory names that are never tracked or snapshotted. |
| `agentChangeGuard.respectGitignore` | `true` | Also ignore files matched by the workspace root `.gitignore`. |
| `agentChangeGuard.maxFileSizeMB` | `5` | Files larger than this (in MB) are not snapshotted and cannot be reverted. |
| `agentChangeGuard.claudeCode.autoCheckpoint` | `true` | Create a checkpoint per Claude Code turn while a session is active. |
| `agentChangeGuard.claudeCode.autoStartSession` | `true` | Auto-start a session on the first Claude Code message when none is active. |
| `agentChangeGuard.codex.autoCheckpoint` | `true` | Create a checkpoint per Codex turn while a session is active. |
| `agentChangeGuard.codex.autoStartSession` | `true` | Auto-start a session on the first Codex message when none is active. |
| `agentChangeGuard.newSessionAfterIdleDays` | `7` | After this many days without a message, the next one starts a new session. Sessions you started yourself go on. `0` = never. |
| `agentChangeGuard.storage.keepDays` | `30` | Delete the saved copies of sessions closed this many days ago. `0` = keep them. |
| `agentChangeGuard.storage.maxMB` | `1024` | Over this size (per project), delete the copies of the oldest closed sessions. The active session and those closed in the last day are kept. `0` = no limit. |

## How it works

On **Start Session** the workspace (minus ignored paths and oversized files)
is copied into private extension storage as the baseline. While the session is
active, a file watcher records changes, comparing content hashes so no-op
saves don't count. At each turn boundary the changed files' contents are
stored as content-addressed blobs — that's what powers per-turn diffs and
restore.

Agent turns are detected by tailing transcript files: Claude Code under
`~/.claude/projects/` and the Codex CLI's rollout JSONL under
`~/.codex/sessions/`. Nothing is sent anywhere; transcripts are only read
locally to extract message boundaries, labels, and source locations for the
**Open Original Message** action.

Reverts and restores write from these private copies and never run git. The
session also records which files existed at the start but were not copied, so
they are never mistaken for files the agent created. Before a revert or restore
touches a file, it is copied, which is what makes undo possible. Accepting or
removing a session deletes its stored data, including those copies. So does
time: see the `storage` settings. A session whose copies were deleted stays
listed, but can no longer be reverted, restored or compared.

## Limitations

- One session at a time; multi-root workspaces track only the first folder.
- Sessions do not start by themselves in a window opened on your home folder or
  one above it. Run **Start Session** to track it anyway.
- Renames show as a delete plus a create.
- Files over the size limit are listed but cannot be diffed or restored, and
  neither can files that were ignored when the session started. Revert and
  Restore leave them as they are and say so.
- In sessions started by version 0.3.0 or older, Revert and Restore do not
  delete files, because those sessions did not record which files were already
  there. End the session and start a new one to get full reverts.
- An accepted session can no longer be reverted or restored, and neither can
  one whose saved copies were deleted because it was old.
- A file that changes after your first message but before it could be copied is
  listed as changed, but its earlier content is not known, so it cannot be put
  back.
- Storage limits apply to a project when it is open. Copies of projects you no
  longer open stay until you open them again.
- Claude Code and Codex expose session/thread-level links, not documented
  message-level deep links; **Open Original Message** opens the closest
  supported platform location and falls back to the local transcript line.
- Cursor Agent turns are not auto-detected yet (use manual checkpoints);
  auto-detection relies on Claude Code's and Codex's transcript file formats.

## Development

```bash
npm install
npm run compile      # bundle with esbuild (or: npm run watch)
npm run typecheck    # tsc --noEmit
npm test             # unit tests, against a stand-in for the vscode API
```

Press **F5** in VS Code (*Run Extension*) to launch an Extension Development
Host with the extension loaded. Open a real project folder in that window
before starting a session.

```
src/
  extension.ts        // activation, command wiring, diffs, status bar
  sessionManager.ts   // session + checkpoint state, watcher, revert/restore
  snapshotManager.ts  // baseline copies + content-addressed checkpoint blobs
  storedCopies.ts     // earlier versions of files, for the tab with all diffs
  agentMessages.ts    // a new message: next turn, new session, or a visible error
  claudeWatcher.ts    // tails Claude Code transcripts -> turn boundaries
  codexWatcher.ts     // tails Codex CLI rollout transcripts -> turn boundaries
  sidebarView.ts      // the Agent Changes view; its page is media/sidebar.*
  sidebarModel.ts     // what that page draws
  ui.ts               // questions and notices: in the sidebar or in dialogs
  decorations.ts      // Explorer badges for agent-touched files
  types.ts            // shared types
  utils.ts            // ids, paths, ignore rules, hashing
```

Package a `.vsix` with `npm run package`.

## License

MIT
