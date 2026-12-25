// A minimal stand-in for the `vscode` module, so the extension's logic can be
// run by `node --test` without VS Code. Only what the tested code touches.
import * as fsp from "fs/promises";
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
  file: (p: string) => ({
    scheme: "file",
    fsPath: p,
    path: p,
    query: "",
    toString: () => `file://${p}`,
    with(change: { scheme: string; query: string }) {
      return { ...this, ...change };
    },
  }),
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

/** What the extension registered to give the content of its own URIs, by scheme. */
export const contentProviders = new Map<string, any>();

/** Paths moved to the trash, and whether there is one (remotes have none). */
export const trash = { available: true, paths: [] as string[] };

export const workspace = {
  fs: {
    delete: async (uri: { fsPath: string }, options?: { useTrash?: boolean }) => {
      if (options?.useTrash && !trash.available) {
        throw new Error("no trash");
      }
      await fsp.rm(uri.fsPath);
      trash.paths.push(uri.fsPath);
    },
  },
  workspaceFolders: undefined as { uri: { fsPath: string } }[] | undefined,
  getConfiguration: (section?: string) => ({
    get: <T>(key: string, fallback?: T): T | undefined =>
      (settings[`${section}.${key}`] as T | undefined) ?? fallback,
  }),
  registerTextDocumentContentProvider: (scheme: string, provider: any) => {
    contentProviders.set(scheme, provider);
    return disposable;
  },
  createFileSystemWatcher: () => {
    const w = new FakeWatcher();
    watchers.push(w);
    return w;
  },
};

/** Every message shown to the user, and what the next modal one is answered with. */
export const dialogs = {
  shown: [] as { level: "info" | "warning" | "error"; text: string }[],
  answer: undefined as string | undefined,
};

const show = (level: "info" | "warning" | "error") => async (text: string, ...rest: any[]) => {
  dialogs.shown.push({ level, text });
  return rest[0]?.modal ? dialogs.answer : undefined;
};

const disposable = { dispose() {} };

/** Status bar items the code under test created. */
export const statusItems: any[] = [];

/** Providers of the views the extension registered, by view id. */
export const viewProviders = new Map<string, any>();

export const window = {
  showWarningMessage: show("warning"),
  showInformationMessage: show("info"),
  showErrorMessage: show("error"),
  withProgress: async <T>(_options: unknown, task: (p: unknown) => Promise<T>) => task({ report() {} }),
  createStatusBarItem: () => {
    const item = { text: "", visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
    statusItems.push(item);
    return item;
  },
  registerWebviewViewProvider: (id: string, provider: any) => {
    viewProviders.set(id, provider);
    return disposable;
  },
  registerFileDecorationProvider: () => disposable,
};

/** Commands the extension registered, by id. */
export const registered = new Map<string, (...args: any[]) => any>();

/** Built-in commands the code under test ran, with their arguments. */
export const executed: any[][] = [];

/** Built-in commands that an older editor does not have. */
export const missingCommands = new Set<string>();

export const commands = {
  registerCommand: (id: string, handler: (...args: any[]) => any) => {
    registered.set(id, handler);
    return disposable;
  },
  executeCommand: async (...args: any[]) => {
    executed.push(args);
    if (missingCommands.has(args[0])) {
      throw new Error(`command '${args[0]}' not found`);
    }
  },
};

export class ThemeColor {
  constructor(readonly id: string) {}
}

export enum StatusBarAlignment {
  Left = 1,
  Right = 2,
}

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
