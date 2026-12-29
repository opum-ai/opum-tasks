import { expect, mock, test } from "claude-code/testing";

import { actorArgs, chooseActor, commentArg } from "../hooks/quest";

const PANE = {
  title: "Quest board",
  isFocused: true,
  bodyColumns: 64,
  placement: "dock" as const,
  scroll: { offset: 0, bodyRows: 80 },
  view: {},
};

const ok = (stdout: string, exitCode = 0) => ({
  value: {
    exitCode,
    stdout,
    stderr: "",
    isStdoutTruncated: false,
    isStderrTruncated: false,
  },
});

const list = (status: string) =>
  JSON.stringify({
    kind: "task.list",
    data: [
      { id: "OCLI-8", title: "Probes", status, priority: "high", labels: [] },
    ],
  });

const viewOf = (status: string) =>
  JSON.stringify({
    kind: "task.view",
    data: {
      id: "OCLI-8",
      title: "Probes",
      status,
      priority: "high",
      revision: "rev1",
      acceptanceCriteria: [
        { index: 0, position: 1, text: "Each probe passes", checked: false },
      ],
      comments: [
        {
          id: "c-1",
          authorId: "alex",
          body: "Looks right",
          createdAt: "2026-10-02T14:00:00.000Z",
        },
      ],
    },
  });

test("commentArg and actorArgs match what quest takes", async () => {
  expect(actorArgs("alex")).toEqual([
    "--actor",
    "alex",
    "--actor-kind",
    "human",
  ]);
  expect(JSON.parse(commentArg("alex", "hi", Date.UTC(2026, 9, 2)))).toEqual([
    {
      id: `c-${Date.UTC(2026, 9, 2)}`,
      authorId: "alex",
      body: "hi",
      createdAt: "2026-10-02T00:00:00.000Z",
    },
  ]);
});

test("edits in this repo call quest with the actor and the revision guard", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 14, 30) });
  mock.store(on);
  on("session.root", async () => ({ value: "/tmp/opum-cli" }));
  const calls: string[][] = [];
  on("process.run", async (_$, e) => {
    calls.push([...e.argv]);
    if (e.argv[0] === "git" && e.argv.includes("user.name"))
      return ok("alex\n");
    if (e.argv[0] === "git" && e.argv.includes("--git-common-dir"))
      return ok("/tmp/opum-cli/.git\n");
    if (e.argv[0] === "git")
      return ok(" M .quest/tasks/OCLI-8.json\n M .quest/tasks/OCLI-9.json\n");
    if (e.argv.includes("view")) return ok(viewOf("In Progress"));
    if (e.argv.includes("list")) {
      return ok(
        e.init?.cwd === "/tmp/opum-cli"
          ? list("In Progress")
          : JSON.stringify({ kind: "task.list", data: [] }),
      );
    }
    return ok(JSON.stringify({ kind: "task.edit", data: { id: "OCLI-8" } }));
  });

  for (const surface of ["terminal", "desktop"] as const) {
    calls.length = 0;
    const ui = await $.ui.mount({
      plugin: "opum-tasks",
      surface,
      component: "Pane",
      requestId: "quest-board",
      props: PANE,
    });
    await ui.press({ key: "tab-list" });
    await ui.press({ key: "refresh" });
    await ui.press({ key: "row:opum-cli:OCLI-8" });
    expect(
      await ui.find({
        type: "Text",
        text: /alex, 2026-10-02 14:00: Looks right/,
      }),
    ).toBeDefined();
    expect(
      await ui.find({
        type: "Text",
        text: "Edits are recorded as alex (git user.name)",
      }),
    ).toBeDefined();
    expect(calls.some((argv) => argv.includes("--actor"))).toBe(false);

    await ui.press({ key: "pause" });
    expect(calls).toContainEqual([
      "opum-tasks",
      "task",
      "pause",
      "OCLI-8",
      "--actor",
      "alex",
      "--actor-kind",
      "human",
      "--json",
    ]);
    expect(
      calls.some(
        (argv) =>
          argv[0] === "git" &&
          argv.includes("status") &&
          argv.includes(".quest") &&
          argv.includes(".opum/tasks"),
      ),
    ).toBe(true);

    await ui.input({ key: "comment", text: "Ship it" });
    const comment = calls.find((argv) => argv.includes("--add-comment"));
    expect(comment?.slice(0, 4)).toEqual([
      "opum-tasks",
      "task",
      "edit",
      "OCLI-8",
    ]);
    expect(comment).toContain("--if-revision");
    expect(comment?.[comment.indexOf("--if-revision") + 1]).toBe("rev1");
    expect(comment?.[comment.indexOf("--actor") + 1]).toBe("alex");

    await ui.press({ key: "ac:1" });
    expect(
      calls.some((argv) => argv.includes("--check-ac") && argv.includes("1")),
    ).toBe(true);

    expect(
      await ui.find({
        type: "Text",
        text: /2 tracker changes in opum-cli not committed yet/,
      }),
    ).toBeDefined();
    await ui.unmount();
  }
});

// QCLI-490: the "a task from another repo is read-only" case went with fleet
// mode. The board reads this session's own repository only, so every row it
// draws is one this pane may write -- there is no other repo to be read-only
// about. The guard itself stays in register.tsx, defensive and unreachable now.

test(
  "the actor option decides what a write is recorded as",
  { options: { actor: "someone-else" } },
  async ($, on) => {
    mock.clock(on, { now: Date.UTC(2026, 9, 2, 14, 30) });
    mock.store(on);
    on("session.root", async () => ({ value: "/tmp/opum-cli" }));
    const calls: string[][] = [];
    on("process.run", async (_$, e) => {
      calls.push([...e.argv]);
      if (e.argv[0] === "git" && e.argv.includes("user.name"))
        return ok("sam\n");
      if (e.argv[0] === "git") return ok("");
      if (e.argv.includes("view")) return ok(viewOf("In Progress"));
      if (e.argv.includes("list")) return ok(list("In Progress"));
      return ok(JSON.stringify({ kind: "task.edit", data: { id: "OCLI-8" } }));
    });

    const ui = await $.ui.mount({
      plugin: "opum-tasks",
      surface: "terminal",
      component: "Pane",
      requestId: "quest-board",
      props: PANE,
    });
    await ui.press({ key: "tab-list" });
    await ui.press({ key: "refresh" });
    await ui.press({ key: "row:opum-cli:OCLI-8" });
    await ui.press({ key: "pause" });
    expect(calls).toContainEqual([
      "opum-tasks",
      "task",
      "pause",
      "OCLI-8",
      "--actor",
      "someone-else",
      "--actor-kind",
      "human",
      "--json",
    ]);
    expect(calls.some((argv) => argv.includes("user.name"))).toBe(false);
  },
);

/**
 * QCLI-431. `quest task create` takes the next id from the working tree plus
 * every LOCAL ref, so a record that is written but not yet committed is
 * invisible to this repository's other checkouts and a create in one of them
 * mints the same id. The pane cannot close that window -- only landing the
 * record does -- so what it owes the person is the window being legible at the
 * moment it opens.
 */
test("an unlanded record is drawn as the id-collision window it is", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 14, 30) });
  mock.store(on);
  on("session.root", async () => ({ value: "/tmp/opum-cli" }));
  on("process.run", async (_$, e) => {
    if (e.argv[0] === "git" && e.argv.includes("--git-common-dir"))
      return ok("/tmp/opum-cli/.git\n");
    if (e.argv[0] === "git") return ok("?? .quest/tasks/OCLI-9.json\n");
    if (e.argv.includes("list")) {
      return ok(
        e.init?.cwd === "/tmp/opum-cli"
          ? list("In Progress")
          : JSON.stringify({ kind: "task.list", data: [] }),
      );
    }
    return ok(viewOf("In Progress"));
  });

  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount({
      plugin: "opum-tasks",
      surface,
      component: "Pane",
      requestId: "quest-board",
      props: PANE,
    });
    await ui.press({ key: "tab-list" });
    expect(
      await ui.find({
        type: "Text",
        text: /other checkouts cannot see the ids in them and can mint the same ones/,
      }),
    ).toBeDefined();
    await ui.unmount();
  }
});

const SET_ACTOR =
  'Set "Quest actor id" in the options of the opum-tasks plugin (/plugin), then restart the session; or set git\'s user.name, which needs no restart.';
const FIX_OPTION =
  'To fix it, clear or correct the option "Quest actor id" in the options of the opum-tasks plugin (/plugin), then restart the session.';

const actorOf = (argv: string[] | undefined): string | undefined => {
  const at = argv?.indexOf("--actor") ?? -1;
  return at >= 0 ? argv?.[at + 1] : undefined;
};

test("chooseActor picks option, git, or refuses", () => {
  expect(chooseActor("alex", { exitCode: 0, stdout: "Sam\n" })).toEqual({
    id: "alex",
    from: "plugin option",
    refusal: null,
  });
  expect(chooseActor(undefined, { exitCode: 0, stdout: "Sam Lee\n" })).toEqual({
    id: "Sam Lee",
    from: "git user.name",
    refusal: null,
  });
  expect(chooseActor("", { exitCode: 0, stdout: "José Núñez\n" })).toEqual({
    id: "José Núñez",
    from: "git user.name",
    refusal: null,
  });
  expect(chooseActor("", { exitCode: 1, stdout: "" })).toEqual({
    id: null,
    refusal: `There is no name to record edits as. ${SET_ACTOR}`,
  });
  expect(chooseActor("", { exitCode: 0, stdout: "   \n" })).toEqual({
    id: null,
    refusal: `There is no name to record edits as. ${SET_ACTOR}`,
  });
  expect(chooseActor("", null)).toEqual({
    id: null,
    refusal: `Git could not be read for your name. ${SET_ACTOR}`,
  });
  expect(chooseActor("", { exitCode: 128, stdout: "" })).toEqual({
    id: null,
    refusal: `Git could not be read for your name. ${SET_ACTOR}`,
  });
  expect(chooseActor("--x", null)).toEqual({
    id: null,
    refusal: `The tracker does not accept "--x": it begins with --. ${FIX_OPTION}`,
  });
  expect(chooseActor("--x", null).refusal).not.toContain("git's user.name");
  expect(chooseActor("-h", null)).toEqual({
    id: null,
    refusal: `The tracker does not accept "-h": it is the help flag. ${FIX_OPTION}`,
  });
  expect(chooseActor("-h", null).refusal).not.toContain("git's user.name");
  expect(chooseActor("", { exitCode: 0, stdout: "-h\n" })).toEqual({
    id: null,
    refusal: `The tracker does not accept "-h": it is the help flag. ${SET_ACTOR}`,
  });
  expect(chooseActor("-x", null)).toEqual({
    id: "-x",
    from: "plugin option",
    refusal: null,
  });
});

test("a name with spaces and accents is recorded unchanged", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 14, 30) });
  mock.store(on);
  on("session.root", async () => ({ value: "/tmp/opum-cli" }));
  const calls: string[][] = [];
  on("process.run", async (_$, e) => {
    calls.push([...e.argv]);
    if (e.argv[0] === "git" && e.argv.includes("user.name"))
      return ok("Zoë van Dijk\n");
    if (e.argv[0] === "git" && e.argv.includes("--git-common-dir"))
      return ok("/tmp/opum-cli/.git\n");
    if (e.argv[0] === "git") return ok("");
    if (e.argv.includes("view")) return ok(viewOf("In Progress"));
    if (e.argv.includes("list")) return ok(list("In Progress"));
    return ok(JSON.stringify({ kind: "task.edit", data: { id: "OCLI-8" } }));
  });

  const ui = await $.ui.mount({
    plugin: "opum-tasks",
    surface: "terminal",
    component: "Pane",
    requestId: "quest-board",
    props: PANE,
  });
  await ui.press({ key: "tab-list" });
  await ui.press({ key: "refresh" });
  await ui.press({ key: "row:opum-cli:OCLI-8" });
  await ui.press({ key: "pause" });
  const pause = calls.find((argv) => argv.includes("pause"));
  expect(actorOf(pause)).toBe("Zoë van Dijk");

  await ui.input({ key: "comment", text: "Ship it" });
  const comment = calls.find((argv) => argv.includes("--add-comment"));
  expect(actorOf(comment)).toBe("Zoë van Dijk");
  const body = JSON.parse(
    String(comment?.[comment.indexOf("--add-comment") + 1] ?? "[]"),
  ) as { authorId: string }[];
  expect(body[0]?.authorId).toBe("Zoë van Dijk");
  await ui.unmount();
});

test("no name refuses and writes nothing", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 14, 30) });
  mock.store(on);
  on("session.root", async () => ({ value: "/tmp/opum-cli" }));
  const calls: string[][] = [];
  const toasts: string[] = [];
  on("ui.toast", async (_$, e) => {
    toasts.push(e.text);
    return { value: undefined };
  });
  on("process.run", async (_$, e) => {
    calls.push([...e.argv]);
    if (e.argv[0] === "git" && e.argv.includes("user.name")) return ok("", 1);
    if (e.argv[0] === "git" && e.argv.includes("--git-common-dir"))
      return ok("/tmp/opum-cli/.git\n");
    if (e.argv[0] === "git") return ok("");
    if (e.argv.includes("view")) return ok(viewOf("In Progress"));
    if (e.argv.includes("list")) return ok(list("In Progress"));
    return ok(JSON.stringify({ kind: "task.edit", data: { id: "OCLI-8" } }));
  });

  const ui = await $.ui.mount({
    plugin: "opum-tasks",
    surface: "terminal",
    component: "Pane",
    requestId: "quest-board",
    props: PANE,
  });
  await ui.press({ key: "tab-list" });
  await ui.press({ key: "refresh" });
  await ui.press({ key: "row:opum-cli:OCLI-8" });
  const refusal = `There is no name to record edits as. ${SET_ACTOR}`;
  expect(await ui.find({ type: "Text", text: refusal })).toBeDefined();

  await ui.press({ key: "pause" });
  await ui.input({ key: "comment", text: "Ship it" });
  await ui.input({ key: "new-task", text: "Something new" });

  expect(calls.some((argv) => argv.includes("--actor"))).toBe(false);
  expect(
    calls.some(
      (argv) =>
        argv[0] === "opum-tasks" &&
        (argv.includes("pause") ||
          argv.includes("edit") ||
          argv.includes("create")),
    ),
  ).toBe(false);
  expect(toasts).toEqual([
    `Edit not saved. ${refusal}`,
    `Edit not saved. ${refusal}`,
    `Edit not saved. ${refusal}`,
  ]);
  await ui.unmount();
});

test("a changed git name is used by the next edit", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 14, 30) });
  mock.store(on);
  on("session.root", async () => ({ value: "/tmp/opum-cli" }));
  const calls: string[][] = [];
  let name = "alex\n";
  on("process.run", async (_$, e) => {
    calls.push([...e.argv]);
    if (e.argv[0] === "git" && e.argv.includes("user.name")) return ok(name);
    if (e.argv[0] === "git" && e.argv.includes("--git-common-dir"))
      return ok("/tmp/opum-cli/.git\n");
    if (e.argv[0] === "git") return ok("");
    if (e.argv.includes("view")) return ok(viewOf("In Progress"));
    if (e.argv.includes("list")) return ok(list("In Progress"));
    return ok(JSON.stringify({ kind: "task.edit", data: { id: "OCLI-8" } }));
  });

  const ui = await $.ui.mount({
    plugin: "opum-tasks",
    surface: "terminal",
    component: "Pane",
    requestId: "quest-board",
    props: PANE,
  });
  await ui.press({ key: "tab-list" });
  await ui.press({ key: "refresh" });
  await ui.press({ key: "row:opum-cli:OCLI-8" });
  const pauses = () => calls.filter((argv) => argv.includes("pause"));
  await ui.press({ key: "pause" });
  expect(pauses()).toHaveLength(1);
  expect(actorOf(pauses()[0])).toBe("alex");

  name = "sam\n";
  await ui.press({ key: "pause" });
  expect(pauses()).toHaveLength(2);
  expect(actorOf(pauses()[1])).toBe("sam");
  await ui.unmount();
});

test("a changed git name is shown after one refresh", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 14, 30) });
  mock.store(on);
  on("session.root", async () => ({ value: "/tmp/opum-cli" }));
  let name = "alex\n";
  on("process.run", async (_$, e) => {
    if (e.argv[0] === "git" && e.argv.includes("user.name")) return ok(name);
    if (e.argv[0] === "git" && e.argv.includes("--git-common-dir"))
      return ok("/tmp/opum-cli/.git\n");
    if (e.argv[0] === "git") return ok("");
    if (e.argv.includes("view")) return ok(viewOf("In Progress"));
    if (e.argv.includes("list")) return ok(list("In Progress"));
    return ok(JSON.stringify({ kind: "task.edit", data: { id: "OCLI-8" } }));
  });

  const ui = await $.ui.mount({
    plugin: "opum-tasks",
    surface: "terminal",
    component: "Pane",
    requestId: "quest-board",
    props: PANE,
  });
  await ui.press({ key: "tab-list" });
  await ui.press({ key: "refresh" });
  expect(
    await ui.find({
      type: "Text",
      text: "Edits are recorded as alex (git user.name)",
    }),
  ).toBeDefined();

  name = "sam\n";
  await ui.press({ key: "refresh" });
  expect(
    await ui.find({
      type: "Text",
      text: "Edits are recorded as sam (git user.name)",
    }),
  ).toBeDefined();
  expect(
    await ui.find({
      type: "Text",
      text: "Edits are recorded as alex (git user.name)",
    }),
  ).toBeUndefined();
  await ui.unmount();
});

test("a changed session repository shows its own name after one refresh", async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 9, 2, 14, 30) });
  mock.store(on);
  let root = "/tmp/opum-cli";
  on("session.root", async () => ({ value: root }));
  on("process.run", async (_$, e) => {
    if (e.argv[0] === "git" && e.argv.includes("user.name")) {
      return ok(e.argv.includes("/tmp/other-cli") ? "sam\n" : "alex\n");
    }
    if (e.argv[0] === "git" && e.argv.includes("--git-common-dir"))
      return ok(`${root}/.git\n`);
    if (e.argv[0] === "git") return ok("");
    if (e.argv.includes("view")) return ok(viewOf("In Progress"));
    if (e.argv.includes("list")) return ok(list("In Progress"));
    return ok(JSON.stringify({ kind: "task.edit", data: { id: "OCLI-8" } }));
  });

  const ui = await $.ui.mount({
    plugin: "opum-tasks",
    surface: "terminal",
    component: "Pane",
    requestId: "quest-board",
    props: PANE,
  });
  await ui.press({ key: "tab-list" });
  await ui.press({ key: "refresh" });
  expect(
    await ui.find({
      type: "Text",
      text: "Edits are recorded as alex (git user.name)",
    }),
  ).toBeDefined();

  root = "/tmp/other-cli";
  await ui.press({ key: "refresh" });
  expect(
    await ui.find({
      type: "Text",
      text: "Edits are recorded as sam (git user.name)",
    }),
  ).toBeDefined();
  expect(await ui.find({ type: "Text", text: /in other-cli/ })).toBeDefined();
  await ui.unmount();
});
