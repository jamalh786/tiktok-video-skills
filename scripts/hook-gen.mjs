#!/usr/bin/env node
// hook-gen.mjs — generate TikTok/Reels/Shorts hooks + a timed script as JSON.
//
// Calls any OpenAI-compatible chat completions API (default: abliteration.ai) and asks for
// hooks and a beat-by-beat script that follow the short-form-video skill's retention grammar:
// four hook types, on-screen hook text by frame 1, an interrupt every ~2-4s at uneven
// intervals, and a loop line that feeds back to frame 0. The reply is parsed, checked and
// normalised, then printed (or written with --out) together with Remotion-ready props.
//
// Usage:
//   node scripts/hook-gen.mjs --topic "why your sourdough is flat"
//   node scripts/hook-gen.mjs --topic "..." --duration 30 --hooks 8 --niche baking --out hooks.json
//   node scripts/hook-gen.mjs --topic "..." --dry-run          # print the prompt, call nothing
//
// Env:
//   ABLITERATION_API_KEY   API key (Bearer). Any non-empty value works where a proxy injects it.
//   HOOKGEN_BASE_URL       default https://api.abliteration.ai/v1
//   HOOKGEN_MODEL          default abliterated-model
// Needs Node 18+ (built-in fetch). No dependencies. Behind an HTTPS proxy, Node's fetch ignores
// HTTPS_PROXY unless run with NODE_USE_ENV_PROXY=1 (Node >= 22.21).

import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

export const HOOK_TYPES = ["open-loop", "direct-promise", "pattern-interrupt", "negation"];
export const BEAT_ROLES = ["hook", "setup", "body", "payoff"];
const MAX_ONSCREEN_WORDS = 7;

const USAGE = `usage: hook-gen.mjs --topic "<topic>" [options]

  --topic <text>      what the video is about (required)
  --duration <sec>    target length, 7-60 (default 20)
  --hooks <n>         number of hook options, 3-20 (default 10)
  --niche <text>      audience / niche, e.g. "fitness", "personal finance"
  --tone <text>       voice, e.g. "blunt", "playful" (default "direct, conversational")
  --model <id>        model id (default $HOOKGEN_MODEL or abliterated-model)
  --max-tokens <n>    reply token cap incl. hidden reasoning (default 16000)
  --out <file>        write JSON here instead of stdout
  --dry-run           print the request messages and exit without calling the API
  -h, --help          show this help`;

export function buildMessages({ topic, duration, hooks, niche, tone }) {
  const system = [
    "You write hooks and scripts for vertical short-form video (TikTok, Reels, Shorts).",
    "Retention is the only metric. Viewers decide to stay or swipe within 3 seconds, and most watch muted.",
    "",
    "Hook types (use each at least once, label each hook with exactly one):",
    '- open-loop: poses a gap whose answer is delayed ("The reason your X keeps Y...")',
    '- direct-promise: a concrete, specific promise ("3 ways to ___ in 30 seconds")',
    "- pattern-interrupt: a jarring visual or statement mismatch in the first frame",
    '- negation: a strong contrarian line ("Stop doing ___", "You\'re ___ wrong")',
    "",
    "Rules:",
    `- onScreenText is the hook as on-screen text shown on frame 1: at most ${MAX_ONSCREEN_WORDS} words.`,
    "- line is the spoken version; it must open a loop the script closes only at the payoff.",
    "- visual describes the strongest image, shown on the very first frame (no fade-up, no intro).",
    "- No throat-clearing (\"hey guys\", \"in this video\"), no hashtags, no emoji.",
    "- One idea per video. The script delivers exactly one payoff.",
    "- Script beats: roles hook -> setup -> body (several beats) -> payoff, in order.",
    "- Hook beat lasts about 1s; setup ends by ~4s; payoff takes the last ~15%.",
    "- Every beat is 1-4 seconds and changes something visually (its interrupt); vary lengths, never a metronome.",
    `- Beat onScreenText is a caption of at most ${MAX_ONSCREEN_WORDS} words.`,
    "- loopLine is the final spoken line, phrased so it flows back into the hook when the video loops.",
    "",
    "Reply with ONE JSON object and nothing else, in exactly this shape:",
    "{",
    '  "hooks": [{"type": "open-loop", "line": "...", "onScreenText": "...", "visual": "..."}],',
    '  "chosenHook": 0,',
    '  "script": {',
    '    "beats": [{"start": 0, "end": 1.2, "role": "hook", "voiceover": "...", "onScreenText": "...", "visual": "...", "interrupt": "..."}],',
    '    "loopLine": "..."',
    "  }",
    "}",
    "chosenHook is the index of the strongest hook; the script's hook beat uses it. Times are seconds.",
  ].join("\n");

  const user = [
    `Topic: ${topic}`,
    niche ? `Niche / audience: ${niche}` : null,
    `Tone: ${tone}`,
    `Target length: ${duration} seconds (last beat ends at exactly ${duration}).`,
    `Write ${hooks} hooks.`,
  ]
    .filter(Boolean)
    .join("\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

// Pull the first balanced JSON object out of a reply that may carry fences or prose.
export function extractJson(text) {
  if (typeof text !== "string") throw new Error("reply has no text content");
  const start = text.indexOf("{");
  if (start === -1) throw new Error("no JSON object in reply");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error("unterminated JSON object in reply");
}

const str = (v) => (typeof v === "string" ? v.trim() : "");
const wordCount = (s) => (s ? s.split(/\s+/).filter(Boolean).length : 0);
const round2 = (n) => Math.round(n * 100) / 100;

// Validate and repair the model's output. Throws on unusable output; collects soft issues
// (rule breaks that still leave a usable result) in `warnings`.
export function normalize(raw, { topic, duration }) {
  const warnings = [];
  if (!raw || typeof raw !== "object") throw new Error("reply JSON is not an object");

  const hooks = (Array.isArray(raw.hooks) ? raw.hooks : [])
    .map((h) => ({
      type: HOOK_TYPES.includes(str(h?.type)) ? str(h.type) : "open-loop",
      line: str(h?.line),
      onScreenText: str(h?.onScreenText) || str(h?.line),
      visual: str(h?.visual),
    }))
    .filter((h) => h.line);
  if (hooks.length === 0) throw new Error("reply has no usable hooks");

  hooks.forEach((h, i) => {
    if (wordCount(h.onScreenText) > MAX_ONSCREEN_WORDS)
      warnings.push(`hook ${i}: on-screen text is ${wordCount(h.onScreenText)} words (max ${MAX_ONSCREEN_WORDS})`);
  });
  const missingTypes = HOOK_TYPES.filter((t) => !hooks.some((h) => h.type === t));
  if (missingTypes.length) warnings.push(`hook types not used: ${missingTypes.join(", ")}`);

  let chosenHook = Number.isInteger(raw.chosenHook) ? raw.chosenHook : 0;
  if (chosenHook < 0 || chosenHook >= hooks.length) {
    warnings.push(`chosenHook ${raw.chosenHook} out of range; using 0`);
    chosenHook = 0;
  }

  const rawBeats = Array.isArray(raw.script?.beats) ? raw.script.beats : [];
  let beats = rawBeats
    .map((b) => ({
      start: Number(b?.start),
      end: Number(b?.end),
      role: BEAT_ROLES.includes(str(b?.role)) ? str(b.role) : "body",
      voiceover: str(b?.voiceover),
      onScreenText: str(b?.onScreenText),
      visual: str(b?.visual),
      interrupt: str(b?.interrupt),
    }))
    .filter((b) => Number.isFinite(b.start) && Number.isFinite(b.end) && b.end > b.start)
    .sort((a, b) => a.start - b.start);
  if (beats.length < 3) throw new Error(`script has ${beats.length} usable beats; need at least 3`);

  // Make the beats contiguous from 0 to the target duration, scaling if the model's total is off.
  const modelEnd = beats[beats.length - 1].end;
  const scale = duration / modelEnd;
  if (Math.abs(scale - 1) > 0.05) warnings.push(`script ran ${round2(modelEnd)}s; rescaled to ${duration}s`);
  beats = beats.map((b) => ({ ...b, start: b.start * scale, end: b.end * scale }));
  beats.forEach((b, i) => {
    b.start = i === 0 ? 0 : beats[i - 1].end;
    if (i === beats.length - 1) b.end = duration;
    b.start = round2(b.start);
    b.end = round2(b.end);
  });

  beats.forEach((b, i) => {
    const len = b.end - b.start;
    if (len > 4.05) warnings.push(`beat ${i} (${b.role}) runs ${round2(len)}s; interrupts should land every 2-4s`);
    if (wordCount(b.onScreenText) > MAX_ONSCREEN_WORDS)
      warnings.push(`beat ${i}: caption is ${wordCount(b.onScreenText)} words (max ${MAX_ONSCREEN_WORDS})`);
  });
  if (beats[0].role !== "hook") warnings.push("first beat is not the hook");
  if (beats[beats.length - 1].role !== "payoff") warnings.push("last beat is not the payoff");
  const lens = beats.map((b) => round2(b.end - b.start));
  if (beats.length > 3 && new Set(lens.slice(1)).size === 1) warnings.push("beat lengths are all equal; vary them");

  const loopLine = str(raw.script?.loopLine);
  if (!loopLine) warnings.push("no loopLine");

  const hook = hooks[chosenHook];
  return {
    topic,
    durationSec: duration,
    hooks,
    chosenHook,
    script: { beats, loopLine },
    // Drop-in props for the short-form-video skill's <Short> composition.
    remotionProps: {
      topic,
      hook: hook.onScreenText,
      cuts: beats.map((b) => b.start),
      captions: beats.map((b) => ({ start: b.start, end: b.end, text: b.onScreenText || b.voiceover })),
    },
    warnings,
  };
}

async function callApi({ baseUrl, apiKey, model, messages, maxTokens }) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, temperature: 0.9, max_tokens: maxTokens }),
    signal: AbortSignal.timeout(180_000),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`API ${res.status}: ${body.slice(0, 500)}`);
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new Error(`API returned non-JSON: ${body.slice(0, 200)}`);
  }
  const choice = data.choices?.[0];
  if (choice?.finish_reason === "length") throw new Error("reply was cut off at max_tokens (raise --max-tokens)");
  return { content: choice?.message?.content, usage: data.usage };
}

function intOpt(value, name, min, max, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`--${name} must be a number from ${min} to ${max}`);
  return Math.round(n);
}

async function main() {
  const { values } = parseArgs({
    options: {
      topic: { type: "string" },
      duration: { type: "string" },
      hooks: { type: "string" },
      niche: { type: "string" },
      tone: { type: "string" },
      model: { type: "string" },
      "max-tokens": { type: "string" },
      out: { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(USAGE);
  const topic = str(values.topic);
  if (!topic) throw new Error(`--topic is required\n\n${USAGE}`);

  const opts = {
    topic,
    duration: intOpt(values.duration, "duration", 7, 60, 20),
    hooks: intOpt(values.hooks, "hooks", 3, 20, 10),
    niche: str(values.niche),
    tone: str(values.tone) || "direct, conversational",
  };
  const messages = buildMessages(opts);
  if (values["dry-run"]) return console.log(JSON.stringify(messages, null, 2));

  const apiKey = process.env.ABLITERATION_API_KEY;
  if (!apiKey) throw new Error("set ABLITERATION_API_KEY (any placeholder works where a proxy injects the key)");
  const baseUrl = process.env.HOOKGEN_BASE_URL || "https://api.abliteration.ai/v1";
  const model = values.model || process.env.HOOKGEN_MODEL || "abliterated-model";
  const maxTokens = intOpt(values["max-tokens"], "max-tokens", 1000, 64000, 16000);

  // One retry: a reasoning model occasionally returns malformed or truncated JSON.
  let result;
  let lastError;
  for (let attempt = 1; attempt <= 2 && !result; attempt++) {
    try {
      const { content, usage } = await callApi({ baseUrl, apiKey, model, messages, maxTokens });
      result = normalize(extractJson(content), opts);
      if (usage) console.error(`tokens: ${usage.prompt_tokens} in, ${usage.completion_tokens} out`);
    } catch (err) {
      lastError = err;
      if (attempt === 1) console.error(`attempt 1 failed (${err.message}); retrying`);
    }
  }
  if (!result) throw lastError;

  for (const w of result.warnings) console.error(`warning: ${w}`);
  const json = JSON.stringify(result, null, 2);
  if (values.out) {
    await writeFile(values.out, json + "\n");
    console.error(`wrote ${values.out}: ${result.hooks.length} hooks, ${result.script.beats.length} beats`);
  } else {
    console.log(json);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(`hook-gen: ${err.message}`);
    process.exit(1);
  });
}
