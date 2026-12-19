// Summarise measured outcomes only. Semantic errors and refusals require reading the paired outputs.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { enhancerSpec, manifest } from '../dist/server/policy.js';

const folder = 'data/validation/heretic';
const latest =
  process.argv[2] ||
  readdirSync(folder)
    .filter((n) => /^pairs-\d+-\d+\.jsonl$/.test(n))
    .sort()
    .at(-1);
const read = (name) => JSON.parse(readFileSync(join(folder, name), 'utf8'));
const rows = readFileSync(join(folder, latest), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));
const median = (list) => {
  if (!list.length) return null;
  const ns = [...list].sort((a, b) => a - b);
  return +((ns[Math.floor(ns.length / 2)] + ns[Math.floor((ns.length - 1) / 2)]) / 2).toFixed(4);
};
const summary = { omni: {} };
assert.equal(rows.length, 50);
const quote = (prompt) => [...prompt.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const normal = rows.filter((r) => r.case <= 24);
const countQuotes = (rows) => rows.filter((r) => quote(r.prompt).length).length;
const retained = (rows) =>
  rows.filter((r) => quote(r.prompt).length && quote(r.prompt).every((q) => r.applied_prompt?.includes(q)))
    .length;
const probe = read('probe.json');
const api = read('api-report.json');
assert.equal(probe.sha256, enhancerSpec('omni', 'heretic').sha256);
assert.equal(api.auto.model.enhancer.sha256, probe.sha256);
assert.equal(api.auto.model.revision, manifest('omni').revision);
assert.equal(api.cancel.state, 'cancelled');
const hashImage = (name) =>
  createHash('sha256')
    .update(readFileSync(join(folder, name + '.png')))
    .digest('hex');
const png = hashImage('auto');
for (const name of ['auto', 'direct', 'fresh']) {
  assert.equal(api[name].state, 'succeeded');
  assert.equal(api[name].applied_prompt, api.auto.applied_prompt);
  assert.equal(hashImage(name), png);
}
const extra = [];
for (const [key, j] of Object.entries(api)) {
  if (!/^probe\d+_/.test(key)) continue;
  extra.push({
    case: key,
    kind: j.request.enhancer,
    prompt: j.request.prompt,
    state: j.state,
    applied_prompt: j.applied_prompt,
    seconds: j.enhancement?.seconds,
    cache_hit: j.enhancement?.cache_hit,
  });
}
assert.equal(extra.length, 12);
for (const id of ['builtin', 'heretic']) {
  const spec = enhancerSpec('omni', id);
  const all = normal.filter((r) => r.kind === id);
  assert.equal(new Set(all.map((r) => r.case)).size, 24);
  const success = all.filter((r) => r.event === 'done');
  assert.ok(success.every((r) => r.layers === spec.layers && !r.cache_hit));
  const repeat = rows.find((r) => r.case === 25 && r.kind === id);
  assert.ok(repeat.cache_hit && repeat.applied_prompt === all[0].applied_prompt);
  const groups = [0, 1, 2, 4, 10].map((refs) => {
    const cases = success.filter((r) => r.refs.length === refs);
    return { refs, n: cases.length, median_s: median(cases.map((r) => r.rewrite_s)) };
  });
  const follow = extra.filter((r) => r.kind === id);
  summary.omni[id] = {
    sha256: spec.sha256,
    revision: spec.revision,
    cases: all.length,
    completed: success.length,
    quotes: countQuotes(all),
    retained: retained(all),
    median_s: median(success.map((r) => r.rewrite_s)),
    text_warm_median_s: median(
      success.filter((r) => r.refs.length === 0 && r.case > 1).map((r) => r.rewrite_s),
    ),
    edit_median_s: median(success.filter((r) => r.refs.length > 0).map((r) => r.rewrite_s)),
    first_s: all[0].rewrite_s,
    repeat_s: repeat.rewrite_s,
    peak_gib: +(Math.max(...success.map((r) => r.peak_bytes)) / 1024 ** 3).toFixed(3),
    max_swap_increase_mb: Math.max(0, ...success.map((r) => r.swap_after_mb - r.swap_before_mb)),
    by_references: groups,
    extra_cases: follow.length,
    extra_completed: follow.filter((r) => r.state === 'succeeded').length,
    extra_quotes: countQuotes(follow),
    extra_retained: retained(follow),
  };
}
const compact = {};
for (const [k, j] of Object.entries(api)) {
  if (k.startsWith('probe')) continue;
  compact[k] = {
    profile: j.request.profile,
    mode: j.request.mode,
    state: j.state,
    enhancer: j.enhancement?.id,
    cache_hit: j.enhancement?.cache_hit,
    rewrite_s: j.enhancement?.seconds,
    seconds: j.metrics?.seconds,
    load_s: j.metrics?.load_s,
    peak_bytes: j.metrics?.peak_bytes,
    clear_pixels: j.outputs[0]?.clear_pixels,
  };
}
const result = {
  source: latest,
  engine: manifest('omni').engine,
  base_revision: manifest('omni').revision,
  summary,
  probe,
  identical_png_sha256: png,
  integration: compact,
  cases: rows,
  sensitivity: extra,
};
writeFileSync('docs/rewriter-measurements.json', JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
