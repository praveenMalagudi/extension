import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { activate } from "../src/extension";
import { SessionManager } from "../src/sessionManager";
import { SidebarModel } from "../src/sidebarModel";
import { SidebarView } from "../src/sidebarView";
import { Fixture, makeFixture } from "./helpers";
import { dialogs, executed, viewProviders } from "./vscodeStub";

/** The whole extension, activated on a workspace with a session in it. */
export async function withExtension(
  files: Record<string, string>,
  run: (fx: Fixture, sessions: SessionManager) => Promise<void>,
): Promise<void> {
  const fx = await makeFixture(files);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acg-home-"));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = home;
  const context = { ...fx.context, extensionUri: { fsPath: process.cwd() }, subscriptions: [] as any[] };
  dialogs.shown.length = executed.length = 0;
  try {
    activate(context);
    await run(fx, context.subscriptions[0]);
  } finally {
    dialogs.answer = undefined;
    context.subscriptions.forEach((s: { dispose(): void }) => s.dispose());
    for (const [k, v] of Object.entries(saved)) {
      v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
    await fx.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

export interface Sidebar {
  /** What the extension sent to the page, oldest first. */
  posted: any[];
  /** Say something as the page would, and wait until it was dealt with. */
  send(message: Record<string, unknown>): Promise<void>;
  /** The last message of a type. */
  last(type: string): any;
  /** Refresh, and return what the page is told to draw. */
  model(): Promise<SidebarModel>;
  /** Wait for a question, other than the one with id `after`. */
  question(after?: number): Promise<any>;
  setVisible(visible: boolean): void;
}

/** Open the extension's sidebar with a page that only takes notes. */
export async function openSidebar(): Promise<Sidebar> {
  const posted: any[] = [];
  let receive: (message: any) => Promise<void> = async () => {};
  let visibility = () => {};
  const view = {
    visible: true,
    show() {},
    onDidChangeVisibility: (l: () => void) => ((visibility = l), { dispose() {} }),
    onDidDispose: () => ({ dispose() {} }),
    webview: {
      cspSource: "csp:",
      html: "",
      options: {},
      asWebviewUri: (uri: unknown) => uri,
      postMessage: async (message: any) => void posted.push(message),
      onDidReceiveMessage: (l: typeof receive) => ((receive = l), { dispose() {} }),
    },
  };
  const provider: SidebarView = viewProviders.get(SidebarView.viewId);
  provider.resolveWebviewView(view as any);
  const last = (type: string) => posted.filter((m) => m.type === type).pop();
  await receive({ type: "ready" });
  return {
    posted,
    last,
    send: (message) => receive(message),
    async model() {
      await provider.refresh();
      return last("render").model;
    },
    async question(after) {
      for (let i = 0; i < 200; i++) {
        const question = last("question");
        if (question && question.id !== after) {
          return question;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error("nothing was asked");
    },
    setVisible(visible) {
      view.visible = visible;
      visibility();
    },
  };
}
