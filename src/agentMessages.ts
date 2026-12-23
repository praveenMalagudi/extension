import * as vscode from "vscode";
import { SessionManager } from "./sessionManager";
import { AgentMessageSource } from "./types";
import { errorReason, promptLabel } from "./utils";

/** A message the user sent to an agent, as a transcript watcher found it. */
export interface AgentMessage {
  text: string;
  source: AgentMessageSource;
  /** When it was sent, if the transcript says. */
  sentAt?: number;
}

const AGENT_NAME = { claude: "Claude Code", codex: "Codex" } as const;

/** Problems already shown in this window, so a poll does not repeat them. */
const shown = new Set<string>();

/** Show a problem that would otherwise go unnoticed, once per window. */
export function reportOnce(message: string, err: unknown): void {
  console.error(`Agent Change Guard: ${message}`, err);
  const text = `Agent Change Guard: ${message} (${errorReason(err)})`;
  if (!shown.has(text)) {
    shown.add(text);
    void vscode.window.showWarningMessage(text);
  }
}

/**
 * A new message: it begins a turn of the active session, or starts a session
 * when there is none and `autoStart` allows it. Never throws: a message that
 * could not be tracked is reported to the user instead.
 */
export async function receiveMessage(
  sessions: SessionManager,
  message: AgentMessage,
  autoStart: boolean,
): Promise<void> {
  const { source, sentAt } = message;
  const label = promptLabel(message.text);
  const agent = AGENT_NAME[source.agent];
  try {
    // The other agent's first message, or the user, may be starting one.
    await sessions.settled();
    const active = sessions.getActiveSession();
    const idle = active !== undefined && autoStart && sessions.isIdle(active);
    if (active && !(idle && sessions.mayAutoStart())) {
      await sessions.beginTurn(active, label, source);
      return;
    }
    if (!autoStart || !sessions.mayAutoStart()) {
      return;
    }
    if (active) {
      await sessions.endSession(active.id);
    }
  } catch (err) {
    reportOnce(`a ${agent} message could not be recorded as a turn`, err);
    return;
  }

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: "Agent Change Guard: copying the project…",
      },
      () => sessions.startSession(label, source.agent, { label, source, sentAt }),
    );
  } catch (err) {
    const other = sessions.getActiveSession();
    if (other) {
      // One was started by hand in the meantime.
      await sessions
        .beginTurn(other, label, source)
        .catch((e) => reportOnce(`a ${agent} message could not be recorded as a turn`, e));
      return;
    }
    const reason = errorReason(err);
    console.error("Agent Change Guard: could not start a session", err);
    // The status bar keeps saying so; the message is shown when the reason is new.
    const known = sessions.problem === reason;
    sessions.noteStartFailed(reason);
    if (!known) {
      void vscode.window.showErrorMessage(
        `Agent Change Guard is NOT tracking what ${agent} changes: a session ` +
          `could not be started (${reason}). The next message tries again.`,
      );
    }
    return;
  }
  void vscode.window.showInformationMessage(
    `Agent Change Guard: tracking ${agent} session — "${label}"`,
  );
}
