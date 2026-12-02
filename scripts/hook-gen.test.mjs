// Run: node --test scripts/
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildMessages, extractJson, normalize, HOOK_TYPES } from "./hook-gen.mjs";

const opts = { topic: "flat sourdough", duration: 20 };
const beat = (start, end, role, text = "short caption") => ({
  start, end, role, voiceover: "vo", onScreenText: text, visual: "v", interrupt: "cut",
});
const good = () => ({
  hooks: HOOK_TYPES.map((type) => ({ type, line: `line ${type}`, onScreenText: "Your bread is lying", visual: "x" })),
  chosenHook: 2,
  script: {
    beats: [beat(0, 1, "hook"), beat(1, 3.5, "setup"), beat(3.5, 6.5, "body"), beat(6.5, 9, "body"),
      beat(9, 12.2, "body"), beat(12.2, 14.8, "body"), beat(14.8, 17, "body"), beat(17, 20, "payoff")],
    loopLine: "and that's why it never rose —",
  },
});

test("extractJson handles fences, prose and braces inside strings", () => {
  const text = 'Sure!\n```json\n{"a": "has } and { inside", "b": {"c": 1}}\n```\ntrailing';
  assert.deepEqual(extractJson(text), { a: "has } and { inside", b: { c: 1 } });
  assert.throws(() => extractJson("no json here"), /no JSON/);
  assert.throws(() => extractJson('{"a": 1'), /unterminated/);
});

test("normalize keeps a clean reply and builds Remotion props", () => {
  const r = normalize(good(), opts);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.remotionProps.hook, "Your bread is lying");
  assert.deepEqual(r.remotionProps.cuts, [0, 1, 3.5, 6.5, 9, 12.2, 14.8, 17]);
  assert.equal(r.script.beats.at(-1).end, 20);
});

test("normalize rescales off-length scripts and closes gaps", () => {
  const raw = good();
  raw.script.beats = [beat(0, 1, "hook"), beat(1.5, 4, "setup"), beat(4, 7, "body"), beat(7, 10, "payoff")];
  const r = normalize(raw, opts);
  const b = r.script.beats;
  assert.equal(b[0].start, 0);
  for (let i = 1; i < b.length; i++) assert.equal(b[i].start, b[i - 1].end);
  assert.equal(b.at(-1).end, 20);
  assert.ok(r.warnings.some((w) => w.includes("rescaled")));
});

test("normalize flags rule breaks as warnings", () => {
  const raw = good();
  raw.hooks = [{ type: "bogus", line: "x", onScreenText: "one two three four five six seven eight" }];
  raw.chosenHook = 9;
  raw.script.loopLine = "";
  const r = normalize(raw, opts);
  const all = r.warnings.join("\n");
  assert.match(all, /8 words/);
  assert.match(all, /chosenHook 9 out of range/);
  assert.match(all, /not used: direct-promise, pattern-interrupt, negation/);
  assert.match(all, /no loopLine/);
  assert.equal(r.hooks[0].type, "open-loop");
});

test("normalize rejects unusable replies", () => {
  assert.throws(() => normalize({ hooks: [] }, opts), /no usable hooks/);
  const raw = good();
  raw.script.beats = raw.script.beats.slice(0, 2);
  assert.throws(() => normalize(raw, opts), /need at least 3/);
});

test("buildMessages carries the topic, length and hook count", () => {
  const [sys, user] = buildMessages({ ...opts, hooks: 8, niche: "baking", tone: "blunt" });
  assert.match(sys.content, /open-loop/);
  assert.match(user.content, /flat sourdough/);
  assert.match(user.content, /exactly 20/);
  assert.match(user.content, /Write 8 hooks/);
});
