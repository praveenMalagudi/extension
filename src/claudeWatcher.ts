import * as fs from "fs";
import * as fsp from "fs/promises";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { receiveMessage, reportOnce } from "./agentMessages";
import { SessionManager } from "./sessionManager";
import { getWorkspaceFolder } from "./utils";

const POLL_MS = 2000;

/**
 * Watches Claude Code's transcript files for this workspace and turns every
 * user message into a checkpoint boundary on the active session.
 *
 * Claude Code writes one JSONL file per conversation under
 * `~/.claude/projects/<sanitized-workspace-path>/`. We tail those files:
 * whenever a new user prompt appears, the changes accumulated so far belong
 * to the *previous* turn, so they are folded into a checkpoint labelled with
 * that turn's message.
 *
 * Unless that is turned off, a session is auto-started on the first message
 * when none is active.
 */
export class ClaudeWatcher implements vscode.Disposable {
  private timer: NodeJS.Timeout | undefined;
  /** Bytes already consumed per transcript file. */
  private readonly offsets = new Map<string, number>();
  /** 1-based line number for the next complete JSONL line per transcript. */
  private readonly nextLineNumbers = new Map<string, number>();
  /** Partial trailing line per transcript file. */
  private readonly remainders = new Map<string, string>();
  private initialized = false;
  private busy = false;

  constructor(private readonly sessions: SessionManager) {
    this.timer = setInterval(() => void this.poll(), POLL_MS);
    // Take note of the existing transcripts now: a message sent before the
    // first scan would be taken for history.
    void this.poll();
  }

  /** `/Users/me/proj` -> `-Users-me-proj`, matching Claude Code's layout. */
  private transcriptDir(): string | undefined {
    const folder = getWorkspaceFolder();
    if (!folder) {
      return undefined;
    }
    const sanitized = folder.uri.fsPath.replace(/[^a-zA-Z0-9]/g, "-");
    return path.join(os.homedir(), ".claude", "projects", sanitized);
  }

  private config(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration("agentChangeGuard.claudeCode");
  }

  private async poll(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      await this.scan();
    } catch (err) {
      // Transcript trouble must not break the extension, but it has to be seen:
      // without the messages, changes end up under the wrong turn.
      reportOnce("Claude Code's messages could not be read, so turns may be missing", err);
    } finally {
      this.busy = false;
    }
  }

  private async scan(): Promise<void> {
    if (!this.config().get<boolean>("autoCheckpoint", true)) {
      return;
    }
    const dir = this.transcriptDir();
    if (!dir) {
      return;
    }
    let entries: string[];
    try {
      entries = await fsp.readdir(dir);
    } catch (err) {
      // Claude Code not used in this workspace yet. There is no history to
      // skip, so the first transcript it creates is read from the start —
      // otherwise the first message of the first conversation would be lost.
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.initialized = true;
        return;
      }
      throw err;
    }
    const transcripts = entries.filter((e) => e.endsWith(".jsonl"));

    // First scan: record current sizes without processing, so history from
    // before the extension loaded is not replayed as new messages. Their lines
    // are counted only if they grow: this runs at every window start.
    if (!this.initialized) {
      for (const name of transcripts) {
        this.offsets.set(name, await this.fileSize(path.join(dir, name)));
      }
      this.initialized = true;
      return;
    }

    for (const name of transcripts) {
      const file = path.join(dir, name);
      const size = await this.fileSize(file);
      const offset = this.offsets.get(name) ?? 0;
      if (size <= offset) {
        if (size < offset) {
          this.offsets.set(name, size); // truncated/rotated
          this.nextLineNumbers.delete(name);
          this.remainders.delete(name);
        }
        continue;
      }
      const chunk = await this.readRange(file, offset, size);
      if (chunk === undefined) {
        continue; // Reported; read again on the next poll.
      }
      this.offsets.set(name, size);
      const text = (this.remainders.get(name) ?? "") + chunk;
      const lines = text.split("\n");
      this.remainders.set(name, lines.pop() ?? "");
      let lineNumber =
        this.nextLineNumbers.get(name) ??
        (await this.nextLineNumber(file, offset));
      for (const line of lines) {
        const prompt = extractUserPrompt(line);
        if (prompt) {
          await receiveMessage(
            this.sessions,
            {
              text: prompt,
              source: {
                agent: "claude",
                transcriptPath: file,
                sessionId: claudeSessionId(name),
                lineNumber,
              },
              sentAt: messageTime(line),
            },
            this.config().get<boolean>("autoStartSession", true),
          );
        }
        lineNumber++;
      }
      this.nextLineNumbers.set(name, lineNumber);
      this.sessions.transcriptGrew(file);
    }
  }

  private async nextLineNumber(file: string, size: number): Promise<number> {
    if (size === 0) {
      return 1;
    }
    const text = await this.readRange(file, 0, size);
    return countNewlines(text ?? "") + 1;
  }

  private async fileSize(file: string): Promise<number> {
    try {
      return (await fsp.stat(file)).size;
    } catch {
      return 0;
    }
  }

  private async readRange(
    file: string,
    start: number,
    end: number,
  ): Promise<string | undefined> {
    let handle: fsp.FileHandle | undefined;
    try {
      handle = await fsp.open(file, "r");
      const buf = Buffer.alloc(end - start);
      const { bytesRead } = await handle.read(buf, 0, buf.length, start);
      return buf.subarray(0, bytesRead).toString("utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        reportOnce("a Claude Code transcript could not be read, so turns may be missing", err);
      }
      return undefined;
    } finally {
      await handle?.close();
    }
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

function claudeSessionId(fileName: string): string | undefined {
  const parsed = path.parse(fileName);
  return parsed.ext === ".jsonl" && parsed.name ? parsed.name : undefined;
}

function countNewlines(text: string): number {
  return (text.match(/\n/g) ?? []).length;
}

/**
 * What the IDE extensions put in front of a message: the file that is open,
 * the text that is selected. One element each, before the user's own text.
 */
const IDE_CONTEXT_RE = /^(?:\s*<(ide_[a-z_]+)\b[^>]*>[\s\S]*?<\/\1>)+\s*/;
const PASTED_RE = /<pasted_content\b[^>]*>([\s\S]*?)<\/pasted_content\b[^>]*>/g;

/**
 * A message that begins with pasted text, with the user's own words moved to
 * the front: they say what the turn is about, and turns are labelled with
 * the beginning of their message.
 */
function ownWordsFirst(text: string): string {
  const pasted = [...text.matchAll(PASTED_RE)].map((m) => m[1].trim());
  const own = text.replace(PASTED_RE, " ").trim();
  return [own, ...pasted].filter(Boolean).join("\n\n");
}

/** When a transcript entry was written, if it says. */
export function messageTime(line: string): number | undefined {
  try {
    const time = Date.parse(JSON.parse(line).timestamp);
    return Number.isNaN(time) ? undefined : time;
  } catch {
    return undefined;
  }
}

/** Cheap substring test: false means the line is certainly not a prompt. */
export function mightBeUserPrompt(line: string): boolean {
  return line.includes('"user"') || line.includes('"queued_command"');
}

/**
 * The content of a message the user sent while Claude was working. It is not
 * logged as a user entry but as an attachment, at the point where Claude got
 * to see it. Automatic notices are delivered the same way, so only what is
 * marked as coming from a person counts.
 */
function queuedMessage(entry: any): unknown {
  const attachment = entry?.type === "attachment" ? entry.attachment : undefined;
  return attachment?.type === "queued_command" &&
    attachment.commandMode === "prompt" &&
    attachment.origin?.kind === "human" &&
    !attachment.isMeta &&
    !entry.isMeta &&
    !entry.isSidechain
    ? attachment.prompt
    : undefined;
}

/**
 * Extract the text of a genuine user prompt from one transcript JSONL line.
 * Returns undefined for assistant turns, tool results, meta entries, and
 * slash-command bookkeeping.
 */
export function extractUserPrompt(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed) {
    return undefined;
  }
  let entry: any;
  try {
    entry = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  // isCompactSummary: the "This session is being continued from a previous
  // conversation…" summary Claude Code writes when it compacts a long chat.
  // It is not something the user said, so it must not start a turn.
  const queued = queuedMessage(entry);
  if (
    queued === undefined &&
    (entry?.type !== "user" ||
      entry.isMeta ||
      entry.isCompactSummary ||
      entry.message?.role !== "user")
  ) {
    return undefined;
  }
  const content = queued ?? entry.message.content;
  let text: string | undefined;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    // Tool results arrive as user-role entries; those are not prompts.
    if (content.some((c: any) => c?.type === "tool_result")) {
      return undefined;
    }
    text = content
      .filter((c: any) => c?.type === "text" && typeof c.text === "string")
      .map((c: any) => c.text)
      .join(" ");
  }
  if (!text) {
    return undefined;
  }
  // Slash commands and harness bookkeeping start with tag markup, but so can
  // a message. Newer versions record who an entry is from; in older ones,
  // editor context and pasted text only ever come with a message.
  let fromUser = queued !== undefined || entry.origin?.kind === "human";
  const typed = text.replace(IDE_CONTEXT_RE, "");
  fromUser ||= typed !== text;
  text = typed.trim();
  if (text.startsWith("<pasted_content")) {
    fromUser = true;
    text = ownWordsFirst(text);
  }
  if (!text || (text.startsWith("<") && !fromUser)) {
    return undefined;
  }
  // Claude Code records Esc / a declined tool as a user entry reading
  // "[Request interrupted by user]" (or "… for tool use]"). It ends the
  // turn; it is not a new message.
  if (isInterruptNotice(text)) {
    return undefined;
  }
  return text;
}

/** The text Claude Code records when the user interrupts a turn. */
export function isInterruptNotice(text: string): boolean {
  return text.startsWith("[Request interrupted by user");
}
