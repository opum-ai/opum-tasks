import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

import type {
  PlanningBoard,
  PlanningService,
  ProjectOverview,
} from "../planning/planning.ts";
import type { TaskReader } from "../tasks/tasks.ts";

export const defaultBrowserHost = "127.0.0.1";

export interface BrowserDependencies {
  readonly tasks: TaskReader;
  readonly planning: Pick<PlanningService, "overview" | "board">;
}

export interface BrowserServerOptions {
  /** A loopback address only. Defaults to IPv4 loopback rather than every interface. */
  readonly host?: string;
  /** The port is deliberately caller-controlled; use 0 for an ephemeral port. */
  readonly port?: number;
  /**
   * The workspace the server was started against (QCLI-348). While the server
   * runs, `exists` is polled every `pollIntervalMs`. Once it answers false,
   * the server closes itself and every open connection, so a server started
   * as a daemon does not outlive a deleted workspace. Harness runs left such
   * daemons alive for days with deleted working directories. Only a definite
   * "gone" closes it. There is deliberately no parent-death watch, because a
   * person may detach the server on purpose (orchestrator ruling,
   * 2026-09-28).
   */
  readonly workspace?: {
    readonly exists: () => Promise<boolean>;
    readonly pollIntervalMs?: number;
  };
}

export const defaultWorkspacePollIntervalMs = 2000;

export interface StartedBrowserServer {
  readonly host: string;
  readonly port: number;
  readonly server: Server;
  close(): Promise<void>;
}

type BrowserPayload =
  | { readonly kind: "browser.overview"; readonly overview: ProjectOverview }
  | { readonly kind: "browser.board"; readonly board: PlanningBoard };

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1";
}

const localHostNames = ["127.0.0.1", "localhost", "[::1]"] as const;

/**
 * Whether a request names the address this server is bound to: exactly one
 * Host header, holding one of the local host names with the port the server
 * is bound to (the port may be left out when it is 80). Host names are
 * compared without case.
 */
export function hasLocalHost(request: IncomingMessage): boolean {
  const hostHeaders = request.rawHeaders.filter(
    (name, index) => index % 2 === 0 && name.toLowerCase() === "host",
  );
  if (hostHeaders.length !== 1) return false;
  const host = request.headers.host;
  if (typeof host !== "string") return false;
  return isLocalHost(host, request.socket.localPort);
}

function isLocalHost(host: string, port: number | undefined): boolean {
  const lower = host.toLowerCase();
  return localHostNames.some(
    (name) => lower === `${name}:${port}` || (port === 80 && lower === name),
  );
}

/**
 * The path a request target names: a path, or a whole address with an accepted
 * host. Undefined when the target is neither, or cannot be read.
 */
function targetPath(request: IncomingMessage): string | undefined {
  const target = request.url ?? "/";
  try {
    if (target.startsWith("/")) {
      return new URL(target, "http://localhost").pathname;
    }
    const url = new URL(target);
    return isLocalHost(url.host, request.socket.localPort)
      ? url.pathname
      : undefined;
  } catch {
    return undefined;
  }
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  response.end(`${JSON.stringify(body)}\n`);
}

function sendMethodNotAllowed(response: ServerResponse): void {
  response.writeHead(405, { allow: "GET", "cache-control": "no-store" });
  response.end();
}

function sendBadRequest(response: ServerResponse): void {
  response.writeHead(400, {
    "cache-control": "no-store",
    "content-type": "text/plain; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  response.end("400 Bad Request\n");
}

/**
 * Creates the read-only HTTP request boundary used by the optional local browser
 * surface. It deliberately has no browser-launch or persistence capability.
 */
export function createBrowserHandler(dependencies: BrowserDependencies) {
  return async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    if (!hasLocalHost(request)) return sendBadRequest(response);
    if (request.method !== "GET") return sendMethodNotAllowed(response);

    const path = targetPath(request);
    if (path === undefined) return sendBadRequest(response);
    try {
      const payload: BrowserPayload | undefined =
        path === "/" || path === "/overview"
          ? {
              kind: "browser.overview",
              overview: await dependencies.planning.overview(
                dependencies.tasks,
              ),
            }
          : path === "/board"
            ? {
                kind: "browser.board",
                board: await dependencies.planning.board(dependencies.tasks),
              }
            : undefined;
      if (!payload) return sendJson(response, 404, { error: "not_found" });
      return sendJson(response, 200, payload);
    } catch {
      // Do not disclose local repository details through the loopback surface.
      return sendJson(response, 500, { error: "browser_data_unavailable" });
    }
  };
}

/** Creates an unbound local HTTP server; callers opt in to listening separately. */
export function createBrowserServer(dependencies: BrowserDependencies): Server {
  const handler = createBrowserHandler(dependencies);
  return createServer((request, response) => {
    handler(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
}

/** Starts the read-only server on a loopback address, never launching a browser. */
export async function startBrowserServer(
  dependencies: BrowserDependencies,
  options: BrowserServerOptions = {},
): Promise<StartedBrowserServer> {
  const host = options.host ?? defaultBrowserHost;
  if (!isLoopbackHost(host)) throw new Error("browser_host_must_be_loopback");
  const server = createBrowserServer(dependencies);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    throw new Error("browser_server_address_unavailable");
  }
  let watch: ReturnType<typeof setInterval> | undefined;
  const close = () => {
    if (watch !== undefined) clearInterval(watch);
    watch = undefined;
    return new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  };
  const workspace = options.workspace;
  if (workspace) {
    let checking = false;
    watch = setInterval(() => {
      if (checking) return;
      checking = true;
      workspace
        .exists()
        .then((exists) => (exists ? undefined : close()))
        .catch(() => undefined)
        .finally(() => {
          checking = false;
        });
    }, workspace.pollIntervalMs ?? defaultWorkspacePollIntervalMs);
    // The watch never keeps the process alive: the listening socket does,
    // and closing it is what lets a daemon exit.
    watch.unref();
  }
  return { host, port: address.port, server, close };
}
