// A minimal stand-in for the `vscode` module, so the extension's logic can be
// run by `node --test` without VS Code. Only what the tested code touches.
import * as path from "path";

type Listener = (...args: any[]) => void;

export class EventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];
  readonly event = (l: (e: T) => void) => {
    this.listeners.push(l);
    return { dispose: () => (this.listeners = this.listeners.filter((x) => x !== l)) };
  };
  fire(e: T): void {
    for (const l of this.listeners) {
      l(e);
    }
  }
  dispose(): void {
    this.listeners = [];
  }
}

export const Uri = {
  file: (p: string) => ({ scheme: "file", fsPath: p, path: p, toString: () => `file://${p}` }),
  joinPath: (base: { fsPath: string }, ...parts: string[]) => Uri.file(path.join(base.fsPath, ...parts)),
  parse: (s: string) => ({ scheme: s.split(":")[0], fsPath: s, path: s, toString: () => s }),
};

const settings: Record<string, unknown> = {};

/** A file-system watcher whose events tests fire by hand. */
export class FakeWatcher {
  private handlers: Record<"create" | "change" | "delete", ((uri: any) => void)[]> = {
    create: [],
    change: [],
    delete: [],
  };
  disposed = false;
  onDidCreate = (h: (uri: any) => void) => (this.handlers.create.push(h), { dispose() {} });
  onDidChange = (h: (uri: any) => void) => (this.handlers.change.push(h), { dispose() {} });
  onDidDelete = (h: (uri: any) => void) => (this.handlers.delete.push(h), { dispose() {} });
  fire(kind: "create" | "change" | "delete", fsPath: string): void {
    for (const h of this.handlers[kind]) {
      h(Uri.file(fsPath));
    }
  }
  dispose(): void {
    this.disposed = true;
  }
}

/** Every watcher the code under test created, oldest first. */
export const watchers: FakeWatcher[] = [];

export const workspace = {
  workspaceFolders: undefined as { uri: { fsPath: string } }[] | undefined,
  getConfiguration: (section?: string) => ({
    get: <T>(key: string, fallback?: T): T | undefined =>
      (settings[`${section}.${key}`] as T | undefined) ?? fallback,
  }),
  createFileSystemWatcher: () => {
    const w = new FakeWatcher();
    watchers.push(w);
    return w;
  },
};

export const window = {
  showWarningMessage: async (..._args: unknown[]) => undefined,
  showInformationMessage: async (..._args: unknown[]) => undefined,
  showErrorMessage: async (..._args: unknown[]) => undefined,
};

export enum ProgressLocation {
  Notification = 15,
  Window = 10,
}

export enum ViewColumn {
  Active = -1,
  One = 1,
  Two = 2,
}

/** Tests call this to choose the workspace folder the code under test sees. */
export function setWorkspace(dir: string | undefined): void {
  workspace.workspaceFolders = dir ? [{ uri: { fsPath: dir } }] : undefined;
}

/** Tests call this to set an extension setting. */
export function setSetting(key: string, value: unknown): void {
  settings[key] = value;
}

export type { Listener };
