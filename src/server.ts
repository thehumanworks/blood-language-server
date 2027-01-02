import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  ClientCapabilities,
  InitializeResult,
  TextDocumentContentChangeEvent,
} from "vscode-languageserver-protocol";
import { Compiler } from "./compiler.js";
import { Reports } from "./diagnostics.js";
import { negotiate } from "./features.js";
import { documentUri, Requests } from "./requests.js";
import { type Handler, invalid, type Params, RpcError, record } from "./rpc.js";
import { localPath } from "./text.js";
import { Workspace } from "./workspace.js";

export const version = "0.3.0";

export interface ServerOptions {
  /** Absolute paths chosen by the launcher for trusted workspaces. */
  blood?: string;
  bloodier?: string;
  log?: (message: string) => void;
  monitorParent?: (pid: number) => void;
}

type Session = {
  workspace: Workspace;
  reports: Reports;
  requests: Requests;
  roots: Set<string>;
  compiler?: Compiler;
  registerWatch: boolean;
};

function folders(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((folder) =>
    record(folder) && typeof folder.uri === "string" ? folder.uri : [],
  );
}

function roots(params: Params): Set<string> {
  if (Array.isArray(params.workspaceFolders)) return new Set(folders(params.workspaceFolders));
  if (typeof params.rootUri === "string") return new Set([params.rootUri]);
  if (typeof params.rootPath === "string" && isAbsolute(params.rootPath))
    return new Set([pathToFileURL(params.rootPath).href]);
  return new Set();
}

/** LSP lifecycle and overlay ownership. No editor or stdio dependencies. */
export class Server implements Handler {
  private session: Session | undefined;
  private stopping: Promise<void> | undefined;
  private started = false;
  private readonly log: (message: string) => void;

  constructor(
    private readonly options: ServerOptions,
    private readonly write: (message: unknown) => void,
    private readonly exit: (code: number) => void,
  ) {
    this.log = options.log ?? (() => {});
  }

  private initialize(params: Params): InitializeResult {
    if (!record(params.capabilities)) invalid("Expected client capabilities");
    const client: ClientCapabilities = params.capabilities;
    const capabilities = negotiate(client, !!this.options.bloodier);
    const reports = new Reports(
      !!client.textDocument?.publishDiagnostics?.versionSupport,
      (uri) => workspace.duplicates(uri),
      (payload) => {
        if (!this.stopping)
          this.write({
            jsonrpc: "2.0",
            method: "textDocument/publishDiagnostics",
            params: payload,
          });
      },
    );
    const workspace: Workspace = new Workspace({
      encoding: capabilities.positionEncoding,
      log: this.log,
      analyzed: () => reports.refresh(workspace),
      reconciled: () => reports.refresh(workspace),
    });
    this.session = {
      workspace,
      reports,
      requests: new Requests(workspace, client, capabilities, reports, this.options.bloodier),
      roots: roots(params),
      registerWatch: !!client.workspace?.didChangeWatchedFiles?.dynamicRegistration,
    };
    const pid = params.processId;
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= 2147483647)
      this.options.monitorParent?.(pid);
    return { capabilities, serverInfo: { name: "blood-language-server", version } };
  }

  private setRoots(session: Session) {
    const { workspace, roots, reports } = session;
    for (const rejected of workspace.setRoots(roots)) reports.close(rejected);
    void session.compiler?.dispose();
    delete session.compiler;
    reports.update(workspace, new Map());
    const rootUri = Array.from(roots).find((uri) => localPath(uri));
    if (this.options.blood && rootUri) {
      const compiler = new Compiler({
        executable: this.options.blood,
        rootUri,
        log: this.log,
        publish: (batch) => {
          if (!this.stopping && session.compiler === compiler) reports.update(workspace, batch);
        },
      });
      session.compiler = compiler;
      if (workspace.allValid) compiler.sync(workspace.documents());
    }
  }

  private start(session: Session) {
    if (this.started) return;
    this.started = true;
    this.setRoots(session);
    if (session.registerWatch)
      this.write({
        jsonrpc: "2.0",
        id: "blood:watch",
        method: "client/registerCapability",
        params: {
          registrations: [
            {
              id: "blood:watch",
              method: "workspace/didChangeWatchedFiles",
              registerOptions: {
                watchers: [{ globPattern: "**/*.{blood,🩸}" }, { globPattern: "**/package.lock" }],
              },
            },
          ],
        },
      });
  }

  request(method: string, params: Params, signal: AbortSignal): unknown {
    if (this.stopping) throw new RpcError(-32600, "Server is shutting down");
    if (method === "initialize") {
      if (this.session) throw new RpcError(-32600, "Already initialized");
      return this.initialize(params);
    }
    const session = this.session;
    if (!session) throw new RpcError(-32002, "Server not initialized");
    if (method === "shutdown") return this.dispose().then(() => null);
    this.start(session);
    return session.requests.run(method, params, signal, session.compiler);
  }

  notify(method: string, params: Params): void {
    if (method === "exit") {
      this.exit(this.stopping ? 0 : 1);
      return;
    }
    const session = this.session;
    if (!session || this.stopping) return;
    this.start(session);
    const { workspace, reports, compiler } = session;
    const item = params.textDocument;
    const sync = (disk = false) =>
      compiler?.sync(workspace.allValid ? workspace.documents() : [], disk);
    switch (method) {
      case "textDocument/didOpen": {
        if (!record(item) || typeof item.text !== "string" || !Number.isInteger(item.version))
          return;
        const old = workspace.generation;
        workspace.open(documentUri(params), item.version as number, item.text);
        if (old !== workspace.generation) sync();
        break;
      }
      case "textDocument/didChange": {
        if (
          !record(item) ||
          !Number.isInteger(item.version) ||
          !Array.isArray(params.contentChanges)
        )
          return;
        if (
          workspace.change(
            documentUri(params),
            item.version as number,
            params.contentChanges as TextDocumentContentChangeEvent[],
          )
        )
          sync();
        break;
      }
      case "textDocument/didClose": {
        const uri = documentUri(params);
        if (workspace.close(uri)) {
          reports.close(uri);
          sync();
        }
        break;
      }
      case "textDocument/didSave":
      case "workspace/didChangeWatchedFiles":
        workspace.refresh();
        sync(true);
        break;
      case "workspace/didChangeWorkspaceFolders": {
        if (!record(params.event)) return;
        for (const uri of folders(params.event.removed)) session.roots.delete(uri);
        for (const uri of folders(params.event.added)) session.roots.add(uri);
        this.setRoots(session);
      }
    }
  }

  dispose(): Promise<void> {
    this.stopping ??= Promise.all([
      this.session?.compiler?.dispose(),
      this.session?.workspace.dispose(),
    ]).then(() => {});
    return this.stopping;
  }
}
