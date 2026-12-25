import * as fsp from "fs/promises";
import * as vscode from "vscode";
import { SessionManager } from "./sessionManager";
import { SnapshotManager } from "./snapshotManager";
import { toAbsolutePath, toRelativePath } from "./utils";

/**
 * Earlier versions of files, under the path the file has in the workspace.
 * Where they are stored their names are hashes, and a tab with several diffs
 * takes each file's name and language from its URI.
 */
export class StoredCopies implements vscode.TextDocumentContentProvider {
  static readonly scheme = "agentguard-copy";

  constructor(
    private readonly sessions: SessionManager,
    private readonly snapshots: SnapshotManager,
  ) {}

  /** Without a `hash`: the file as it was when the session started. */
  uri(sessionId: string, relPath: string, hash?: string): vscode.Uri {
    return vscode.Uri.file(toAbsolutePath(relPath)!).with({
      scheme: StoredCopies.scheme,
      query: JSON.stringify({ session: sessionId, hash }),
    });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    // Anyone can open a URI, so it only gets to name copies of a known session.
    const { session, hash } = JSON.parse(uri.query);
    const relPath = toRelativePath(uri.fsPath);
    if (
      !relPath ||
      !this.sessions.getSession(String(session)) ||
      (hash !== undefined && !/^[0-9a-f]+$/.test(String(hash)))
    ) {
      throw new Error("This is not a copy that Agent Change Guard has stored.");
    }
    const file =
      hash === undefined
        ? this.snapshots.baselinePath(session, relPath)
        : this.snapshots.blobPath(session, hash);
    try {
      return await fsp.readFile(file, "utf8");
    } catch {
      throw new Error(
        `The stored copy of "${relPath}" is gone, which happens when a session is accepted or gets old.`,
      );
    }
  }
}
