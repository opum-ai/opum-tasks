import { expect, test } from "bun:test";
import { join, resolve } from "node:path";

import { allowedRoots, linkRefusal, temporaryRoots } from "./host-binary-guard";

// One folder can have two spellings, such as a short and a long name. The two
// are stand-ins here, so this runs on every system.
test("the link guard accepts both spellings of the temporary folder, and no other folder", () => {
  const first = resolve("/stand-in/SHORT~1/temp");
  const second = resolve("/stand-in/long-name/temp");
  const { temporary, repository } = allowedRoots(
    import.meta.url,
    temporaryRoots(
      () => first,
      () => second,
    ),
  );
  const refusal = (target: string) =>
    linkRefusal(target, join(second, "link"), "symlink", temporary, repository);

  expect(refusal(join(first, "file"))).toBeNull();
  expect(refusal(join(second, "file"))).toBeNull();
  expect(refusal(resolve("/stand-in/elsewhere/file"))).toContain(
    "refusing to create",
  );
});
