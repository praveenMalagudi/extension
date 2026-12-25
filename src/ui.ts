import * as vscode from "vscode";

/** Files a question is about, and what will happen to them. */
export interface QuestionGroup {
  kind: "write" | "delete" | "keep";
  title: string;
  lines: string[];
}

/** A yes-or-no question. */
export interface Question {
  title: string;
  /** Everything there is to know before answering, as text. */
  detail: string;
  button: string;
  /** The sidebar's version: it knows the session, and can list files. */
  sheet?: {
    title?: string;
    text?: string;
    groups?: QuestionGroup[];
    note?: string;
    button?: string;
    /** The answer changes or deletes something. */
    danger?: boolean;
  };
}

/** A question answered with a line of text. */
export interface TextQuestion {
  title: string;
  prompt: string;
  placeholder: string;
  button: string;
  value?: string;
  note?: string;
}

/**
 * How a command talks to the user: in the sidebar when it was started there,
 * in VS Code's own dialogs otherwise.
 */
export interface Ui {
  confirm(question: Question): Promise<boolean>;
  /** Undefined when the user cancels. */
  prompt(question: TextQuestion): Promise<string | undefined>;
  /** Say what happened. `undo` adds a button that runs it. */
  tell(level: "info" | "warning", text: string, undo?: () => Promise<void>): void;
}

export const dialogUi: Ui = {
  async confirm({ title, detail, button }) {
    const choice = await vscode.window.showWarningMessage(
      title,
      { modal: true, detail },
      button,
    );
    return choice === button;
  },

  async prompt({ title, prompt, placeholder, value }) {
    return vscode.window.showInputBox({
      title,
      prompt,
      placeHolder: placeholder,
      value,
    });
  },

  tell(level, text, undo) {
    const buttons = undo ? ["Undo"] : [];
    const shown =
      level === "warning"
        ? vscode.window.showWarningMessage(text, ...buttons)
        : vscode.window.showInformationMessage(text, ...buttons);
    void shown.then((choice) => (choice === "Undo" && undo ? runUndo(undo) : undefined));
  },
};

export async function runUndo(undo: () => Promise<void>): Promise<void> {
  try {
    await undo();
  } catch (err) {
    vscode.window.showErrorMessage(`Undo failed: ${(err as Error).message}`);
  }
}
