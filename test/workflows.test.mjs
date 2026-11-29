// Rules for the GitHub Actions workflows. The publish workflow can publish to npm, so the code it
// runs has to be exactly what was reviewed, and what it publishes has to come from main.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const WORKFLOWS = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
const workflows = fs.readdirSync(WORKFLOWS).filter((file) => /\.ya?ml$/.test(file));
const read = (file) => fs.readFileSync(path.join(WORKFLOWS, file), "utf8");

test("every action a workflow uses is pinned to a full commit SHA, with its version in a comment", () => {
  assert.ok(workflows.length > 0);
  for (const file of workflows) {
    for (const [line] of read(file).matchAll(/^\s*-?\s*uses:.*$/gm)) {
      // A tag such as @v4 can be moved to different code after review. A commit SHA cannot.
      assert.match(line, /uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}\s+#\s*v\d+(\.\d+){0,2}\s*$/, `${file}: ${line.trim()}`);
    }
  }
});

test("the publish workflow checks that the release commit is on main before it publishes", () => {
  const publish = read("publish.yml");
  const check = publish.indexOf("merge-base --is-ancestor");
  assert.ok(check > 0, "publish.yml has the main branch check");
  assert.ok(check < publish.indexOf("npm publish"), "the check runs before npm publish");
  assert.match(publish, /fetch-depth:\s*0/, "checkout fetches the history the check needs");
});
