import { afterAll, expect, test } from "bun:test";
import { execFile as execFileCallback, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { load } from "js-yaml";
import {
  buildReceipt,
  REQUIRED_JOBS,
  REQUIRED_PLATFORMS,
  sha256,
  validateReceipt,
} from "../scripts/qualification/native-execution-receipt.mjs";
import {
  runProofProblems,
  selectQualificationRun,
} from "../scripts/qualification/prove-run.mjs";
import { qualifyBundle } from "../scripts/publish-release.mjs";

const execFile = promisify(execFileCallback);
const repoRoot = join(import.meta.dir, "..");
const WORKFLOW_PATH = ".github/workflows/prepublication-qualification.yml";
const REPOSITORY = "opum-ai/opum-tasks";
const NODE = Bun.which("node") ?? "node";

interface Step {
  name?: string;
  if?: unknown;
  run?: string;
}

interface Job {
  if?: unknown;
  steps?: Step[];
}

interface Workflow {
  concurrency?: { group: string; "cancel-in-progress"?: unknown };
  jobs: Record<string, Job>;
}

const workflow = load(
  await readFile(join(repoRoot, WORKFLOW_PATH), "utf8"),
) as Workflow;

/**
 * The small GitHub-expression subset this workflow uses. Evaluated from the
 * file's own `if:` texts rather than asserted as strings, so a condition that
 * happens to read right but evaluates wrong is caught too.
 */
type Token = {
  kind: "ident" | "string" | "number" | "punct" | "op";
  value: string;
};

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const ch = source[index];
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }
    if (ch === "'") {
      let value = "";
      index += 1;
      let closed = false;
      while (index < source.length) {
        if (source[index] === "'") {
          if (source[index + 1] === "'") {
            value += "'";
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        value += source[index];
        index += 1;
      }
      if (!closed) throw new Error(`unterminated string in ${source}`);
      tokens.push({ kind: "string", value });
      continue;
    }
    const two = source.slice(index, index + 2);
    if (["&&", "||", "==", "!="].includes(two)) {
      tokens.push({ kind: "op", value: two });
      index += 2;
      continue;
    }
    if (["(", ")", "!", ","].includes(ch)) {
      tokens.push({ kind: ch === "!" ? "op" : "punct", value: ch });
      index += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let end = index + 1;
      while (end < source.length && /[0-9]/.test(source[end])) end += 1;
      tokens.push({ kind: "number", value: source.slice(index, end) });
      index = end;
      continue;
    }
    const ident = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(source.slice(index));
    if (ident) {
      tokens.push({ kind: "ident", value: ident[0] });
      index += ident[0].length;
      continue;
    }
    throw new Error(`unexpected character ${JSON.stringify(ch)} in ${source}`);
  }
  return tokens;
}

function truthy(value: unknown): boolean {
  return !(
    value === null ||
    value === undefined ||
    value === false ||
    value === 0 ||
    value === ""
  );
}

function numeric(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number(value);
  return Number.NaN;
}

function looseEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left === "string" && typeof right === "string") return false;
  return numeric(left) === numeric(right);
}

class ExpressionParser {
  private index = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly context: Record<string, unknown>,
  ) {}

  peek(): Token | undefined {
    return this.tokens[this.index];
  }

  private next(): Token | undefined {
    const token = this.tokens[this.index];
    this.index += 1;
    return token;
  }

  parseOr(): unknown {
    let left = this.parseAnd();
    while (this.peek()?.value === "||") {
      this.next();
      const right = this.parseAnd();
      left = truthy(left) ? left : right;
    }
    return left;
  }

  private parseAnd(): unknown {
    let left = this.parseUnary();
    while (this.peek()?.value === "&&") {
      this.next();
      const right = this.parseUnary();
      left = truthy(left) ? right : left;
    }
    return left;
  }

  private parseUnary(): unknown {
    if (this.peek()?.value === "!") {
      this.next();
      return !truthy(this.parseUnary());
    }
    return this.parseComparison();
  }

  private parseComparison(): unknown {
    const left = this.parsePrimary();
    const operator = this.peek()?.value;
    if (operator === "==" || operator === "!=") {
      this.next();
      const right = this.parsePrimary();
      const equal = looseEqual(left, right);
      return operator === "==" ? equal : !equal;
    }
    return left;
  }

  private parsePrimary(): unknown {
    const token = this.next();
    if (!token) throw new Error("unexpected end of expression");
    if (token.kind === "string") return token.value;
    if (token.kind === "number") return Number(token.value);
    if (token.value === "(") {
      const value = this.parseOr();
      if (this.next()?.value !== ")") throw new Error("missing )");
      return value;
    }
    if (token.kind === "ident") {
      if (token.value === "true") return true;
      if (token.value === "false") return false;
      if (token.value === "null") return null;
      if (this.peek()?.value === "(") {
        this.next();
        const args: unknown[] = [];
        if (this.peek()?.value !== ")") {
          args.push(this.parseOr());
          while (this.peek()?.value === ",") {
            this.next();
            args.push(this.parseOr());
          }
        }
        if (this.next()?.value !== ")") throw new Error("missing )");
        if (token.value !== "startsWith")
          throw new Error(`unsupported function ${token.value}`);
        return (
          typeof args[0] === "string" &&
          typeof args[1] === "string" &&
          args[0].startsWith(args[1])
        );
      }
      let value: unknown = this.context;
      for (const part of token.value.split(".")) {
        if (
          value === null ||
          value === undefined ||
          typeof value !== "object"
        ) {
          value = undefined;
          break;
        }
        value = (value as Record<string, unknown>)[part];
      }
      return value;
    }
    throw new Error(`unexpected token ${JSON.stringify(token.value)}`);
  }
}

function expressionBody(condition: unknown): string {
  const text = String(condition ?? "").trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(text);
  return wrapped ? wrapped[1].trim() : text;
}

function evaluateExpression(
  condition: unknown,
  context: Record<string, unknown>,
): unknown {
  const parser = new ExpressionParser(
    tokenize(expressionBody(condition)),
    context,
  );
  const value = parser.parseOr();
  if (parser.peek() !== undefined)
    throw new Error(`trailing tokens in ${expressionBody(condition)}`);
  return value;
}

function evaluateCondition(
  condition: unknown,
  context: Record<string, unknown>,
): boolean {
  return truthy(evaluateExpression(condition, context));
}

function renderTemplate(
  template: string,
  context: Record<string, unknown>,
): string {
  return template.replace(/\$\{\{([\s\S]*?)\}\}/g, (_match, expression) => {
    const value = evaluateExpression(`\${{${expression}}}`, context);
    return value === null || value === undefined ? "" : String(value);
  });
}

function contextFor({
  eventName,
  ref,
  inputs = {},
  headRef,
}: {
  eventName: string;
  ref: string;
  inputs?: Record<string, unknown>;
  headRef?: string;
}): Record<string, unknown> {
  return {
    github: {
      workflow: "Prepublication qualification",
      ref,
      event_name: eventName,
      ...(headRef ? { head_ref: headRef } : {}),
    },
    inputs,
  };
}

const sourceGates = workflow.jobs["source-gates"];
const refusalStep = sourceGates.steps?.find(
  (step) => step.name === "Refuse committed_programs on another ref",
);
const matrixJob = workflow.jobs["immutable-candidates"];
const buildStep = matrixJob.steps?.find(
  (step) => typeof step.run === "string" && step.run.includes("build:packages"),
);
const attestStep = matrixJob.steps?.find(
  (step) => step.name === "Attest the committed artifact",
);
const receiptJob = workflow.jobs["native-execution-receipt"];
const receiptGateStep = receiptJob.steps?.find(
  (step) => step.name === "Gate the receipt",
);

test("OTSK-712: the workflow nodes this test evaluates are the ones present", () => {
  expect(refusalStep).toBeDefined();
  expect(buildStep).toBeDefined();
  expect(attestStep).toBeDefined();
  expect(receiptJob).toBeDefined();
  expect(receiptGateStep).toBeDefined();
  expect(workflow.concurrency?.group).toContain("github.workflow");
});

test("OTSK-712: the committed programs are used through one shared expression", () => {
  const positive = expressionBody(attestStep?.if);
  expect(expressionBody(receiptJob.if)).toBe(positive);
  expect(expressionBody(buildStep?.if)).toBe(`!(${positive})`);
  expect(positive).toContain("startsWith(github.ref, 'refs/tags/v')");
  expect(positive).toContain(
    "github.event_name == 'workflow_dispatch' && inputs.committed_programs == true",
  );
});

test("OTSK-712: built, attested and receipt for every event, ref and input", () => {
  const cases = [
    {
      name: "push to dev",
      context: contextFor({ eventName: "push", ref: "refs/heads/dev" }),
      expected: {
        refused: false,
        built: false,
        attested: false,
        receipt: false,
      },
    },
    {
      name: "pull request",
      context: contextFor({
        eventName: "pull_request",
        ref: "refs/pull/7/merge",
        headRef: "feature",
      }),
      expected: {
        refused: false,
        built: false,
        attested: false,
        receipt: false,
      },
    },
    {
      name: "plain dispatch",
      context: contextFor({
        eventName: "workflow_dispatch",
        ref: "refs/heads/dev",
        inputs: { committed_programs: false },
      }),
      expected: {
        refused: false,
        built: true,
        attested: false,
        receipt: false,
      },
    },
    {
      name: "dispatch with true on dev",
      context: contextFor({
        eventName: "workflow_dispatch",
        ref: "refs/heads/dev",
        inputs: { committed_programs: true },
      }),
      expected: {
        refused: false,
        built: false,
        attested: true,
        receipt: true,
      },
    },
    {
      name: "dispatch with true on another branch",
      context: contextFor({
        eventName: "workflow_dispatch",
        ref: "refs/heads/feature/other",
        inputs: { committed_programs: true },
      }),
      expected: {
        refused: true,
        built: false,
        attested: false,
        receipt: false,
      },
    },
    {
      name: "tag dispatch",
      context: contextFor({
        eventName: "workflow_dispatch",
        ref: "refs/tags/v1.2.3",
        inputs: { committed_programs: false },
      }),
      expected: {
        refused: false,
        built: false,
        attested: true,
        receipt: true,
      },
    },
    {
      name: "tag push",
      context: contextFor({ eventName: "push", ref: "refs/tags/v1.2.3" }),
      expected: {
        refused: false,
        built: false,
        attested: true,
        receipt: true,
      },
    },
  ];
  for (const entry of cases) {
    const refused = evaluateCondition(refusalStep?.if, entry.context);
    const matrixRuns =
      !refused && evaluateCondition(matrixJob.if, entry.context);
    const built = matrixRuns && evaluateCondition(buildStep?.if, entry.context);
    const attested =
      matrixRuns && evaluateCondition(attestStep?.if, entry.context);
    const receipt =
      matrixRuns && evaluateCondition(receiptJob.if, entry.context);
    expect({
      name: entry.name,
      refused,
      built,
      attested,
      receipt,
    }).toEqual({ name: entry.name, ...entry.expected });
  }
});

test("OTSK-712: an input true on any ref but dev is refused in the first job", () => {
  const refusal = refusalStep?.run ?? "";
  expect(refusal).toContain("committed_programs=true is allowed only");
  expect(refusal).toContain("refs/heads/dev");
  for (const ref of ["refs/tags/v1.2.3", "refs/heads/feature/other"]) {
    expect(
      evaluateCondition(
        refusalStep?.if,
        contextFor({
          eventName: "workflow_dispatch",
          ref,
          inputs: { committed_programs: true },
        }),
      ),
    ).toBe(true);
  }
  expect(
    evaluateCondition(
      refusalStep?.if,
      contextFor({
        eventName: "workflow_dispatch",
        ref: "refs/heads/dev",
        inputs: { committed_programs: true },
      }),
    ),
  ).toBe(false);
});

test("OTSK-712: a dev dispatch with the input has its own concurrency group", () => {
  const concurrency = workflow.concurrency;
  expect(concurrency).toBeDefined();
  const normalDev = contextFor({
    eventName: "push",
    ref: "refs/heads/dev",
    headRef: "dev",
  });
  const plainDispatchDev = contextFor({
    eventName: "workflow_dispatch",
    ref: "refs/heads/dev",
    headRef: "dev",
    inputs: { committed_programs: false },
  });
  const committedDispatchDev = contextFor({
    eventName: "workflow_dispatch",
    ref: "refs/heads/dev",
    headRef: "dev",
    inputs: { committed_programs: true },
  });
  const normalGroup = renderTemplate(concurrency!.group, normalDev);
  const committedGroup = renderTemplate(
    concurrency!.group,
    committedDispatchDev,
  );
  expect(committedGroup).not.toBe(normalGroup);
  expect(renderTemplate(concurrency!.group, plainDispatchDev)).toBe(
    normalGroup,
  );
  expect(evaluateCondition(concurrency!["cancel-in-progress"], normalDev)).toBe(
    false,
  );
  expect(
    evaluateCondition(concurrency!["cancel-in-progress"], committedDispatchDev),
  ).toBe(false);
  expect(
    renderTemplate(
      concurrency!.group,
      contextFor({
        eventName: "workflow_dispatch",
        ref: "refs/tags/v1.2.3",
        inputs: { committed_programs: false },
      }),
    ),
  ).toBe("Prepublication qualification-refs/tags/v1.2.3");
});

function runReceiptScript(
  directory: string,
  args: readonly string[],
): ReturnType<typeof spawnSync> {
  return spawnSync(
    NODE,
    [
      join(
        directory,
        "scripts",
        "qualification",
        "native-execution-receipt.mjs",
      ),
      ...args,
    ],
    { cwd: directory, encoding: "utf8" },
  );
}

async function git(
  directory: string,
  args: readonly string[],
): Promise<string> {
  const { stdout } = await execFile("git", [...args], { cwd: directory });
  return stdout;
}

const temps: string[] = [];

afterAll(async () => {
  for (const directory of temps)
    await rm(directory, { recursive: true, force: true });
});

async function makeFixtureRepo(): Promise<{
  directory: string;
  commit: string;
  version: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), "otsk712-receipt-"));
  temps.push(directory);
  await git(directory, ["init", "-q"]);
  await git(directory, ["config", "user.email", "t@example.com"]);
  await git(directory, ["config", "user.name", "t"]);
  const version = "1.0.0";
  await writeFile(
    join(directory, "package.json"),
    `${JSON.stringify({ name: "@opum-ai/tasks", version }, null, 2)}\n`,
  );
  for (const platform of REQUIRED_PLATFORMS) {
    const executable = platform.startsWith("win32-")
      ? "opum-tasks.exe"
      : "opum-tasks";
    const packageDirectory = join(directory, "npm", `tasks-${platform}`);
    await mkdir(join(packageDirectory, "bin"), { recursive: true });
    const bytes = Buffer.from(`committed program for ${platform}`);
    await writeFile(join(packageDirectory, "bin", executable), bytes);
    await writeFile(
      join(packageDirectory, "package.json"),
      `${JSON.stringify(
        {
          name: `@opum-ai/tasks-${platform}`,
          version,
          taskBinarySha256: sha256(bytes),
        },
        null,
        2,
      )}\n`,
    );
  }
  await mkdir(join(directory, "scripts", "qualification"), { recursive: true });
  await cp(
    join(repoRoot, "scripts", "qualification", "native-execution-receipt.mjs"),
    join(directory, "scripts", "qualification", "native-execution-receipt.mjs"),
  );
  await cp(
    join(repoRoot, "scripts", "qualification", "registry-visibility.mjs"),
    join(directory, "scripts", "qualification", "registry-visibility.mjs"),
  );
  await git(directory, ["add", "-A"]);
  await git(directory, ["commit", "-qm", "fixture"]);
  const commit = (await git(directory, ["rev-parse", "HEAD"])).trim();
  return { directory, commit, version };
}

async function receiptFor(
  fixture: { directory: string; commit: string; version: string },
  overrides: Record<string, unknown> = {},
) {
  return buildReceipt({
    commit: fixture.commit,
    version: fixture.version,
    runId: 42,
    runEvent: "workflow_dispatch",
    runRef: "refs/tags/v1.0.0",
    jobs: REQUIRED_JOBS.map((name) => ({ name, conclusion: "success" })),
    directory: fixture.directory,
    ...overrides,
  });
}

test("OTSK-712: a receipt records event, ref, commit and the committed programs", async () => {
  const fixture = await makeFixtureRepo();
  const receipt = await receiptFor(fixture, {
    runEvent: "workflow_dispatch",
    runRef: "refs/heads/dev",
  });
  expect(receipt.ciRun.event).toBe("workflow_dispatch");
  expect(receipt.ciRun.ref).toBe("refs/heads/dev");
  expect(receipt.source.commit).toBe(fixture.commit);
  expect(receipt.ciRun.headSha).toBe(fixture.commit);
  expect(receipt.coverageClaim.join(" ")).toContain(
    "the committed programs were executed",
  );
  expect(receipt.coverageClaim.join(" ")).not.toContain("on a release ref");
});

test("OTSK-712: a receipt whose commit is another one is refused", async () => {
  const fixture = await makeFixtureRepo();
  const receipt = await receiptFor(fixture);
  type MutableReceipt = {
    source: { commit: string; [key: string]: unknown };
    ciRun: { headSha: string; [key: string]: unknown };
    [key: string]: unknown;
  };
  const moved = JSON.parse(JSON.stringify(receipt)) as MutableReceipt;
  const other = "b".repeat(40);
  moved.source.commit = other;
  moved.ciRun.headSha = other;
  const receiptPath = join(fixture.directory, "moved-receipt.json");
  await writeFile(receiptPath, JSON.stringify(moved));
  const refused = runReceiptScript(fixture.directory, [
    "--require",
    "--receipt",
    receiptPath,
    "--ref",
    "refs/tags/v1.0.0",
  ]);
  expect(refused.status).toBe(1);
  const output = `${String(refused.stdout)}${String(refused.stderr)}`;
  expect(output).toContain("but the release is");
  expect(output).toContain(other);

  const validPath = join(fixture.directory, "receipt.json");
  await writeFile(validPath, JSON.stringify(receipt));
  const accepted = runReceiptScript(fixture.directory, [
    "--require",
    "--receipt",
    validPath,
    "--ref",
    "refs/tags/v1.0.0",
  ]);
  expect(accepted.status).toBe(0);
});

test("OTSK-712: one changed program is refused by --verify-committed and --require", async () => {
  const fixture = await makeFixtureRepo();
  const target = "linux-x64";
  const receipt = await receiptFor(fixture);
  const receiptPath = join(fixture.directory, "receipt.json");
  await writeFile(receiptPath, JSON.stringify(receipt));

  const verifyOk = runReceiptScript(fixture.directory, [
    "--verify-committed",
    target,
  ]);
  expect(verifyOk.status).toBe(0);
  expect(String(verifyOk.stdout)).toContain("executing the committed artifact");
  const requireOk = runReceiptScript(fixture.directory, [
    "--require",
    "--receipt",
    receiptPath,
    "--ref",
    "refs/tags/v1.0.0",
  ]);
  expect(requireOk.status).toBe(0);

  const packageDirectory = join(fixture.directory, "npm", `tasks-${target}`);
  const changed = Buffer.from("a changed program for linux-x64");
  await writeFile(join(packageDirectory, "bin", "opum-tasks"), changed);
  const manifestPath = join(packageDirectory, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<
    string,
    unknown
  >;
  manifest.taskBinarySha256 = sha256(changed);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const verifyBad = runReceiptScript(fixture.directory, [
    "--verify-committed",
    target,
  ]);
  expect(verifyBad.status).toBe(1);
  expect(`${String(verifyBad.stdout)}${String(verifyBad.stderr)}`).toContain(
    "not the one committed",
  );
  const requireBad = runReceiptScript(fixture.directory, [
    "--require",
    "--receipt",
    receiptPath,
    "--ref",
    "refs/tags/v1.0.0",
  ]);
  expect(requireBad.status).toBe(1);
  const badOutput = `${String(requireBad.stdout)}${String(requireBad.stderr)}`;
  expect(badOutput).toContain(target);
  expect(badOutput).toContain("receipt says");
});

test("OTSK-712: a dev dispatch receipt is refused for the tag and accepted for dev", async () => {
  const fixture = await makeFixtureRepo();
  const devReceipt = await receiptFor(fixture, {
    runEvent: "workflow_dispatch",
    runRef: "refs/heads/dev",
  });
  const forTag = await validateReceipt(devReceipt, {
    commit: fixture.commit,
    version: fixture.version,
    directory: fixture.directory,
    ref: "refs/tags/v1.0.0",
  });
  expect(forTag.ok).toBe(false);
  expect(forTag.problems.join(" ")).toContain(
    "receipt describes a run at refs/heads/dev",
  );
  expect(forTag.problems.join(" ")).toContain("refs/tags/v1.0.0");
  const forDev = await validateReceipt(devReceipt, {
    commit: fixture.commit,
    version: fixture.version,
    directory: fixture.directory,
    ref: "refs/heads/dev",
  });
  expect(forDev).toEqual({ ok: true, problems: [] });
});

test("OTSK-712: prove-run refuses a dev dispatch run when the tag is expected", () => {
  const sha = "a".repeat(40);
  const devRun = {
    id: 2,
    created_at: "2026-12-22T10:00:00Z",
    event: "workflow_dispatch",
    path: WORKFLOW_PATH,
    head_sha: sha,
    head_branch: "dev",
    head_repository: { full_name: REPOSITORY },
  };
  const tagRun = {
    ...devRun,
    id: 1,
    created_at: "2026-12-22T09:00:00Z",
    head_branch: "v1.2.3",
  };
  const expectations = {
    path: WORKFLOW_PATH,
    events: ["push", "workflow_dispatch"],
    headRepository: REPOSITORY,
    headSha: sha,
    headBranch: "v1.2.3",
  };
  expect(runProofProblems(tagRun, expectations)).toEqual([]);
  const devProblems = runProofProblems(devRun, expectations);
  expect(devProblems.join(" ")).toContain("dev");
  expect(devProblems.join(" ")).toContain("v1.2.3");
  const selection = selectQualificationRun([devRun, tagRun], expectations);
  expect(selection.chosen?.id).toBe(tagRun.id);
  expect(selection.rejected.map((run) => run.id)).toEqual([String(devRun.id)]);
});

test("OTSK-712: every reader chooses the tag run and the tag receipt", async () => {
  const [release, verify, publisher] = await Promise.all([
    readFile(join(repoRoot, ".github/workflows/release.yml"), "utf8"),
    readFile(join(repoRoot, ".github/workflows/release-verify.yml"), "utf8"),
    readFile(join(repoRoot, "scripts/publish-release.mjs"), "utf8"),
  ]);
  expect(release).toContain('--head-branch "${GITHUB_REF_NAME}"');
  expect(release).toContain(
    '--require --receipt receipt/native-execution-receipt.json --ref "${GITHUB_REF}"',
  );
  expect(verify).toContain('--head-branch "${GITHUB_REF_NAME}"');
  expect(verify).toContain(
    '--require --ref "${GITHUB_REF}" --receipt receipt/native-execution-receipt.json',
  );
  expect(publisher).toContain("ref: `refs/tags/v${version}`");

  const sha = "a".repeat(40);
  const calls: string[][] = [];
  const gh = (answer: object) => async (args: string[]) => {
    calls.push(args);
    return { stdout: JSON.stringify(answer), stderr: "" };
  };
  const tagRun = {
    path: WORKFLOW_PATH,
    head_sha: sha,
    head_branch: "v1.2.3",
    event: "workflow_dispatch",
    conclusion: "success",
  };
  const bundleDir = await mkdtemp(join(tmpdir(), "otsk712-bundle-"));
  temps.push(bundleDir);
  for (const wrong of [
    { ...tagRun, head_branch: "dev" },
    { ...tagRun, event: "pull_request" },
  ]) {
    calls.length = 0;
    const result = await qualifyBundle({
      runId: 7,
      commit: sha,
      version: "1.2.3",
      into: bundleDir,
      gh: gh(wrong),
      gate: async () => {
        throw new Error("gate must not run");
      },
    });
    expect(result.ok).toBe(false);
    expect(calls.some((args) => args[0] === "run")).toBe(false);
  }
  calls.length = 0;
  const accepted = await qualifyBundle({
    runId: 7,
    commit: sha,
    version: "1.2.3",
    into: bundleDir,
    gh: gh(tagRun),
    gate: async () => ({ ok: true, problems: [] }),
  });
  expect(accepted.ok).toBe(true);
  expect(
    calls.some(
      (args) => args[0] === "api" && args[1].endsWith("/actions/runs/7"),
    ),
  ).toBe(true);
});
