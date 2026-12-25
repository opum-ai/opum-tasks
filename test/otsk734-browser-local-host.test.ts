import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  hasLocalHost,
  startBrowserServer,
} from "../src/application/browser/browser.ts";
import { LEGACY_ALIAS_MARKER } from "../src/application/legacy-alias.ts";
import {
  type PlanningRepository,
  PlanningService,
} from "../src/application/planning/planning.ts";
import { createTask } from "../src/domain/tasks/tasks.ts";

/**
 * OTSK-734. `browser` answers only requests whose Host header is one of
 * 127.0.0.1, localhost or [::1] with the port the server is bound to (the
 * port may be left out when it is 80). Every other request is answered 400
 * Bad Request before any workspace data is read.
 */

const planningRepository: PlanningRepository = {
  read: async () => ({
    revision: "1",
    milestones: [
      { id: "M-1", title: "Release", status: "open", taskIds: ["T-1"] },
    ],
    decisions: [],
  }),
  write: async () => ({ kind: "conflict" }),
};

function workingDependencies() {
  return {
    planning: new PlanningService(planningRepository),
    tasks: {
      readAll: async () => ({
        revision: "1",
        tasks: [createTask("T-1", { title: "Ship" })],
      }),
    },
  };
}

/** Any workspace read rejects, so an answer other than 500 proves none happened. */
function failingDependencies() {
  return {
    planning: new PlanningService(planningRepository),
    tasks: {
      readAll: async () => {
        throw new Error("workspace read attempted");
      },
    },
  };
}

interface RawResponse {
  status: number;
  body: string;
}

function rawRequest(
  port: number,
  lines: string[],
  connectHost = "127.0.0.1",
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: connectHost, port });
    let text = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      const [head, ...rest] = text.split("\r\n\r\n");
      const statusLine = head ?? "";
      const status = Number(statusLine.split(" ")[1]);
      let body = rest.join("\r\n\r\n");
      if (/\btransfer-encoding:\s*chunked\b/i.test(head ?? "")) {
        let decoded = "";
        let remainder = body;
        for (;;) {
          const lineEnd = remainder.indexOf("\r\n");
          if (lineEnd === -1) break;
          const size = Number.parseInt(remainder.slice(0, lineEnd), 16);
          if (!Number.isFinite(size) || size === 0) break;
          decoded += remainder.slice(lineEnd + 2, lineEnd + 2 + size);
          remainder = remainder.slice(lineEnd + 2 + size + 2);
        }
        body = decoded;
      }
      resolve({ status, body });
    };
    socket.setTimeout(4000, () => {
      socket.destroy();
      if (!settled) reject(new Error("raw request timed out"));
    });
    socket.on("connect", () => {
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      text += chunk.toString();
    });
    socket.on("end", finish);
    socket.on("close", finish);
    socket.on("error", reject);
  });
}

test("a request naming another host with the server's port is refused with 400 before any workspace data is read", async () => {
  const browser = await startBrowserServer(failingDependencies(), { port: 0 });
  try {
    const response = await rawRequest(browser.port, [
      "GET /overview HTTP/1.1",
      `Host: another.example:${browser.port}`,
      "Connection: close",
    ]);
    expect(response.status).toBe(400);
    expect(response.body).toBe("400 Bad Request\n");
  } finally {
    await browser.close();
  }
});

test("a request with no Host header is refused with 400 before any workspace data is read", async () => {
  const browser = await startBrowserServer(failingDependencies(), { port: 0 });
  try {
    // HTTP/1.0 carries no Host requirement, so the handler itself must refuse.
    const http10 = await rawRequest(browser.port, ["GET /overview HTTP/1.0"]);
    expect(http10.status).toBe(400);
    expect(http10.body).toBe("400 Bad Request\n");
    // HTTP/1.1 without a Host header is refused before the handler runs.
    const http11 = await rawRequest(browser.port, [
      "GET /overview HTTP/1.1",
      "Connection: close",
    ]);
    expect(http11.status).toBe(400);
  } finally {
    await browser.close();
  }
});

test("a request with more than one Host header is refused with 400", async () => {
  const browser = await startBrowserServer(failingDependencies(), { port: 0 });
  try {
    const response = await rawRequest(browser.port, [
      "GET /overview HTTP/1.1",
      `Host: 127.0.0.1:${browser.port}`,
      `Host: 127.0.0.1:${browser.port}`,
      "Connection: close",
    ]);
    expect(response.status).toBe(400);
    expect(response.body).toBe("400 Bad Request\n");
  } finally {
    await browser.close();
  }
});

test("an accepted host name with a different port is refused with 400", async () => {
  const browser = await startBrowserServer(failingDependencies(), { port: 0 });
  try {
    const otherPort =
      browser.port === 65535 ? browser.port - 1 : browser.port + 1;
    const response = await rawRequest(browser.port, [
      "GET /overview HTTP/1.1",
      `Host: localhost:${otherPort}`,
      "Connection: close",
    ]);
    expect(response.status).toBe(400);
    expect(response.body).toBe("400 Bad Request\n");
  } finally {
    await browser.close();
  }
});

test("an accepted host name with a trailing dot or a user part is refused with 400", async () => {
  const browser = await startBrowserServer(failingDependencies(), { port: 0 });
  try {
    for (const host of [
      `localhost.:${browser.port}`,
      `me@localhost:${browser.port}`,
    ]) {
      const response = await rawRequest(browser.port, [
        "GET /overview HTTP/1.1",
        `Host: ${host}`,
        "Connection: close",
      ]);
      expect(response.status).toBe(400);
      expect(response.body).toBe("400 Bad Request\n");
    }
  } finally {
    await browser.close();
  }
});

test("a refused request is refused on every path and method", async () => {
  const browser = await startBrowserServer(failingDependencies(), { port: 0 });
  try {
    for (const [method, path] of [
      ["GET", "/"],
      ["GET", "/board"],
      ["GET", "/missing"],
      ["POST", "/overview"],
    ] as const) {
      const response = await rawRequest(browser.port, [
        `${method} ${path} HTTP/1.1`,
        `Host: another.example:${browser.port}`,
        "Connection: close",
      ]);
      expect(response.status).toBe(400);
      expect(response.body).toBe("400 Bad Request\n");
    }
  } finally {
    await browser.close();
  }
});

test("each accepted host form is answered", async () => {
  const browser = await startBrowserServer(workingDependencies(), { port: 0 });
  try {
    for (const host of [
      `127.0.0.1:${browser.port}`,
      `localhost:${browser.port}`,
      `LOCALHOST:${browser.port}`,
      `[::1]:${browser.port}`,
    ]) {
      const response = await rawRequest(browser.port, [
        "GET /overview HTTP/1.1",
        `Host: ${host}`,
        "Connection: close",
      ]);
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({
        kind: "browser.overview",
      });
    }
    // fetch sets the Host header from the URL, the form the CLI prints.
    const fetched = await fetch(`http://127.0.0.1:${browser.port}/overview`);
    expect(fetched.status).toBe(200);
    await fetched.text();
  } finally {
    await browser.close();
  }
});

test("a server bound to ::1 answers requests naming [::1] with its port", async () => {
  const browser = await startBrowserServer(workingDependencies(), {
    host: "::1",
    port: 0,
  });
  try {
    const response = await rawRequest(
      browser.port,
      [
        "GET /overview HTTP/1.1",
        `Host: [::1]:${browser.port}`,
        "Connection: close",
      ],
      "::1",
    );
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({
      kind: "browser.overview",
    });
  } finally {
    await browser.close();
  }
});

test("on port 80 the host may be given without the port", () => {
  const requestFor = (hostLines: string[], localPort: number) =>
    ({
      rawHeaders: hostLines,
      headers: { host: hostLines[1] },
      socket: { localPort },
    }) as never;
  expect(hasLocalHost(requestFor(["Host", "localhost"], 80))).toBe(true);
  expect(hasLocalHost(requestFor(["Host", "localhost:80"], 80))).toBe(true);
  expect(hasLocalHost(requestFor(["Host", "127.0.0.1"], 80))).toBe(true);
  expect(hasLocalHost(requestFor(["Host", "[::1]:80"], 80))).toBe(true);
  expect(hasLocalHost(requestFor(["Host", "LOCALHOST:80"], 80))).toBe(true);
  expect(hasLocalHost(requestFor(["Host", "another.example:80"], 80))).toBe(
    false,
  );
  expect(hasLocalHost(requestFor(["Host", "localhost"], 4173))).toBe(false);
  expect(hasLocalHost(requestFor(["Host", "localhost:80"], 4173))).toBe(false);
});

test("a request target that is not accepted is answered 400 and the server goes on", async () => {
  const browser = await startBrowserServer(workingDependencies(), { port: 0 });
  try {
    const host = `Host: 127.0.0.1:${browser.port}`;
    for (const target of [
      "//",
      "http://name.example/overview",
      `http://name.example:${browser.port}/overview`,
      "*",
    ]) {
      const response = await rawRequest(browser.port, [
        `GET ${target} HTTP/1.1`,
        host,
        "Connection: close",
      ]);
      expect({ target, ...response }).toEqual({
        target,
        status: 400,
        // Node answers "*" itself, with no body, before the handler runs.
        body: target === "*" ? "" : "400 Bad Request\n",
      });
      const next = await rawRequest(browser.port, [
        "GET /overview HTTP/1.1",
        host,
        "Connection: close",
      ]);
      expect(next.status).toBe(200);
    }
  } finally {
    await browser.close();
  }
});

test("a whole address with an accepted host as the request target is answered", async () => {
  const browser = await startBrowserServer(workingDependencies(), { port: 0 });
  try {
    for (const name of ["127.0.0.1", "localhost", "[::1]"]) {
      const response = await rawRequest(browser.port, [
        `GET http://${name}:${browser.port}/overview HTTP/1.1`,
        `Host: 127.0.0.1:${browser.port}`,
        "Connection: close",
      ]);
      expect(response.status).toBe(200);
    }
  } finally {
    await browser.close();
  }
});

test("the response is ended when the answer cannot be written", async () => {
  let reads = 0;
  const planning = new PlanningService(planningRepository);
  const browser = await startBrowserServer(
    {
      ...workingDependencies(),
      planning: {
        board: planning.board.bind(planning),
        // The first answer holds a value that JSON cannot carry.
        overview: async (tasks) =>
          reads++ === 0 ? ({ count: 1n } as never) : planning.overview(tasks),
      },
    },
    { port: 0 },
  );
  try {
    const lines = [
      "GET /overview HTTP/1.1",
      `Host: 127.0.0.1:${browser.port}`,
      "Connection: close",
    ];
    const first = await rawRequest(browser.port, lines);
    expect(first.body).toBe("");
    const next = await rawRequest(browser.port, lines);
    expect(next.status).toBe(200);
  } finally {
    await browser.close();
  }
});

const MAIN = new URL("../src/cli/main.ts", import.meta.url).pathname;

test("a real browser process answers only the accepted host forms (OTSK-734)", async () => {
  const root = await mkdtemp(join(tmpdir(), "otsk734-"));
  await Bun.spawn(["git", "init", "-q"], { cwd: root }).exited;
  await Bun.spawn([process.execPath, MAIN, "init"], {
    cwd: root,
    stdout: "ignore",
  }).exited;
  const child = Bun.spawn(
    [
      process.execPath,
      MAIN,
      LEGACY_ALIAS_MARKER,
      "browser",
      "--port",
      "0",
      "--json",
    ],
    {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  try {
    const reader = child.stdout.getReader();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    const started = JSON.parse(text);
    expect(started.kind).toBe("browser.started");
    const port = started.data.port as number;
    const overview = await fetch(started.data.overview as string);
    expect(overview.status).toBe(200);
    await overview.text();
    const refused = await rawRequest(port, [
      "GET /overview HTTP/1.1",
      `Host: another.example:${port}`,
      "Connection: close",
    ]);
    expect(refused.status).toBe(400);
    expect(refused.body).toBe("400 Bad Request\n");
  } finally {
    child.kill();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
