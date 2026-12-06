import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { flaudeVersion } from "../src/cli/flaude-admin";

test("version: the program reports the version in its package.json", () => {
  const root = path.join(__dirname, "..", "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(flaudeVersion(root), pkg.version);
  assert.match(flaudeVersion(root), /^\d+\.\d+\.\d+/);
  assert.equal(flaudeVersion(path.join(root, "no-such-place")), "unknown", "a missing manifest is said to be unknown, not guessed");
});
