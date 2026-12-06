import assert from "node:assert/strict";
import test from "node:test";
import { findPreset, PRESETS, presetLines } from "../src/cli/presets";
import { parseSelection } from "../src/cli/prompt";

test("presets: each one is a usable address with a valid protocol and a unique id", () => {
  const ids = new Set<string>();
  for (const p of PRESETS) {
    assert.match(p.url, /^https?:\/\//, `${p.id} has an http(s) address`);
    assert.ok(["anthropic", "openai", "ollama"].includes(p.protocol), `${p.id} names a known protocol`);
    assert.ok(!ids.has(p.id), `${p.id} is listed once`);
    ids.add(p.id);
    if (p.local) assert.equal(p.keyEnv, undefined, `${p.id} is local, so it carries no key variable`);
  }
});

test("presets: a name finds its preset, a prefix of three or more finds it too, anything else finds nothing", () => {
  assert.equal(findPreset("openai")?.id, "openai");
  assert.equal(findPreset("OPENAI")?.id, "openai");
  assert.equal(findPreset("deep")?.id, "deepseek");
  assert.equal(findPreset("ol")?.id, undefined, "two letters are too short to guess");
  assert.equal(findPreset("nothing-here")?.id, undefined);
  assert.equal(findPreset(undefined)?.id, undefined);
});

test("presets: the list prints one line per provider, naming the local ones", () => {
  const lines = presetLines();
  assert.equal(lines.length, PRESETS.length);
  assert.ok(lines.some((l) => l.includes("ollama") && l.includes("local, no key")));
});

test("selection: all, numbers, ranges, and anything that does not fit", () => {
  assert.deepEqual(parseSelection("", 3), [0, 1, 2], "an empty answer takes everything");
  assert.deepEqual(parseSelection("all", 3), [0, 1, 2]);
  assert.deepEqual(parseSelection("1,3", 3), [0, 2]);
  assert.deepEqual(parseSelection("2-3", 3), [1, 2]);
  assert.deepEqual(parseSelection("3,1,3", 3), [0, 2], "duplicates collapse and order is by position");
  assert.equal(parseSelection("4", 3), null, "past the end");
  assert.equal(parseSelection("0", 3), null, "before the start");
  assert.equal(parseSelection("3-1", 3), null, "a backwards range");
  assert.equal(parseSelection("one", 3), null, "a word that is not 'all'");
});
