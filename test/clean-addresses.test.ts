import { expect, test } from "bun:test";

import { cleanAddresses } from "../src/domain/clean-addresses.ts";

const CLEANED: readonly (readonly [string, string])[] = [
  ["https://user:kettle@h.example/o/r.git", "https://h.example/o/r.git"],
  ["https://kettle@h.example/o/r.git", "https://h.example/o/r.git"],
  ["https://kettle@en@h.example/o/r", "https://h.example/o/r"],
  ["https://user:kettle/lamp@h.example/o/r", "https://h.example/o/r"],
  ["https://kettle/lamp@h.example/o/r", "https://h.example/o/r"],
  ["https://user:kettle#lamp@h.example/o", "https://h.example/o"],
  ["https://u%40x:p%2Fq@h.example/o", "https://h.example/o"],
  ["https://user:kettle%40h.example/o", "https://<removed>/o"],
  ["https://h.example/o/r?access=kettle", "https://h.example/o/r?<removed>"],
  ["https://h.example/o/r#access=kettle", "https://h.example/o/r#<removed>"],
  ["https://u:kettle@h.example:8443/o", "https://h.example:8443/o"],
  ["https://u:kettle@[::1]:80/o", "https://[::1]:80/o"],
  ["'https://u:a kettle@h.example/o'", "'https://h.example/o'"],
  ["ssh://bob:kettle@h.example/o", "ssh://h.example/o"],
  ["kettle@github.com:o/r.git", "github.com:o/r.git"],
  ["u:kettle@h.example/o/r.git", "h.example/o/r.git"],
  ["u:kettle/lamp@h.example:o/r", "h.example:o/r"],
  ["AUTHORIZATION: basic kettle", "AUTHORIZATION: <removed>"],
  ["Proxy-Authorization: kettle", "Proxy-Authorization: <removed>"],
  [
    "https://a:kettle@h.example/o and lamp@h.example:r",
    "https://h.example/o and h.example:r",
  ],
  [
    "'https://h.example/a then https://u:kettle@h.example/b'",
    "'https://h.example/a then https://h.example/b'",
  ],
  [
    "https://h.example/a,https://u:kettle@h.example/b",
    "https://h.example/a,https://h.example/b",
  ],
  ["https://u:kettle@h.example/o?access=lamp@jar", "https://<removed>"],
  [
    "could not read Password for 'http://kettle@127.0.0.1:81': no",
    "could not read Password for 'http://127.0.0.1:81': no",
  ],
  [
    "https://p.example/?https://u:kettle@h.example/o",
    "https://p.example/?https://h.example/o",
  ],
  [
    "https://a.example,https://u:kettle@h.example/b",
    "https://a.example,https://h.example/b",
  ],
  ["file:///a,https://u:kettle@h.example/b", "file:///a,https://h.example/b"],
  [
    "u:kettle@h.example/o,https://x.example/y",
    "h.example/o,https://x.example/y",
  ],
  [
    "https://x.example/y,u:kettle@h.example/o",
    "https://x.example/y,h.example/o",
  ],
  ["https://h.example/o?x=https://y.example/&key=kettle", "https://<removed>"],
  ["https://u:kettle://lamp@h.example/o", "https://<removed>://h.example/o"],
  ["u:kettle@münchen.example/o/r.git", "münchen.example/o/r.git"],
  ["https://u:kettle@münchen.example/o", "https://münchen.example/o"],
  [
    "u:kettle@h.example: Permission denied (publickey).",
    "h.example: Permission denied (publickey).",
  ],
  ["u:kettle@h.example", "h.example"],
  ["sign-in for u:kettle@127.0.0.1, again", "sign-in for 127.0.0.1, again"],
];

const UNCHANGED: readonly string[] = [
  "git@github.com:o/r.git",
  "(git@github.com:o/r.git)",
  "ssh://git@github.com/o/r.git",
  "bob@mail.example",
  "bob@mail.example: hello",
  "@opum-ai/tasks",
  "npm:@opum-ai/tasks@1.0.1",
  "see @opum.ai/tasks and npm:@opum.ai/tasks",
  "https://www.npmjs.com/package/@opum-ai/tasks",
  "user@{upstream}",
  "HEAD@{1}",
  "HEAD@{1}:README.md",
  "C:\\Users\\a@b\\r",
  "C:/Users/a@b.example/r",
  "/home/a@b.example/r",
  "'/home/a@b.example/r'",
  "./a@b.example/r",
  "~/a@b.example/r",
  "file:///home/a@b.example/r",
  "https://h.example/docs#part",
  "https://h.example: failed",
  "`https://h.example`",
  "https://münchen.example/o",
  "https://a.example,https://b.example/o",
  "refs/pull/7/head",
  "origin/dev",
  "git sparse-checkout add packages/ui@2.0/.quest",
  '-C "/Users/x/My Work/app@2.0/repo"',
  "cd ui@2.0/.quest",
  "npm:pkg@1.0.1",
  "main:feature/a@b.co",
];

test("addresses are cleaned (table)", () => {
  for (const [input, output] of CLEANED) {
    expect({ input, output: cleanAddresses(input) }).toEqual({ input, output });
    // Text is cleaned at more than one place on its way out.
    expect(cleanAddresses(output)).toBe(output);
  }
});

test("other text is unchanged", () => {
  for (const input of UNCHANGED) expect(cleanAddresses(input)).toBe(input);
});

test("cleaning long input is quick", () => {
  const size = 50_000;
  const inputs = [
    "a".repeat(size * 4),
    "a.".repeat(size),
    "://".repeat(size),
    "a://".repeat(size),
    "'a://".repeat(size),
    "a://h.example/".repeat(size),
    "@".repeat(size),
    "a@b/".repeat(size),
    `https://${"a".repeat(size)}!`,
    `https://${".".repeat(size)}:x`,
    `https://h.example/${"?".repeat(size)}`,
    `authorization${" ".repeat(size)}`,
  ];
  for (const [index, input] of inputs.entries()) {
    const start = performance.now();
    cleanAddresses(input);
    const quick = performance.now() - start < 500;
    expect({ index, quick }).toEqual({ index, quick: true });
  }
}, 20_000);
