import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import test from "node:test";

const source = (await readFile(new URL("./static/alignment-review.js", import.meta.url), "utf8")).replace(/^import .*(?:mesh-editor|evaluation-status|mesh-fragments)\.js[^\n]*\n/gm, "");
const { buildReviewQueue, effectiveReview, followingReviewId, reviewMetric, AlignmentReview, originalReviewAssets, ReviewOriginalMeshes } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
const group = (id, overrides = {}) => ({ id, case: "case2", poseSource: "colmap", method: "2dgs", sourceGroup: "default", frameCount: 20,
  evaluation: { predictionId: "pred", groundTruthId: "gt", pairVersion: "v1" }, ...overrides });
const groups = [group("c", { case: "case10" }), group("b", { frameCount: 100 }), group("a"), group("missing", { evaluation: {} })];

test("queue requires a pair, sorts naturally, and combines filters", () => {
  assert.deepEqual(buildReviewQueue(groups, {}, new Map()).map((g) => g.id), ["a", "b", "c"]);
  assert.deepEqual(buildReviewQueue(groups, { case: "case2", frameCount: "100" }, new Map()).map((g) => g.id), ["b"]);
  assert.equal(buildReviewQueue(groups, { method: "absent" }, new Map()).length, 0);
});

test("updated assets invalidate verdict and return to unchecked filter", () => {
  const reviews = new Map([["a", { status: "ok", pairVersion: "old" }], ["b", { status: "problem", pairVersion: "v1" }]]);
  assert.deepEqual(effectiveReview(groups[2], reviews).status, "unchecked");
  assert.equal(effectiveReview(groups[2], reviews).stale, true);
  assert.deepEqual(buildReviewQueue(groups, { status: "unchecked" }, reviews).map((g) => g.id), ["a", "c"]);
  assert.deepEqual(buildReviewQueue(groups, { status: "problem" }, reviews).map((g) => g.id), ["b"]);
});

test("advance uses pre-save order when current disappears from filter", () => {
  const queue = buildReviewQueue(groups, {}, new Map());
  assert.equal(followingReviewId(queue, "a", queue.slice(1)), "b");
  assert.equal(followingReviewId(queue, "b", [queue[0], queue[2]]), "c");
  assert.equal(followingReviewId(queue, "c", queue.slice(0, -1)), null);
});

test("missing, corrupt and nonfinite metric values show a dash, zero stays zero", () => {
  for (const value of [undefined, null, "NaN", "Infinity", "3", {}, NaN, Infinity]) assert.equal(reviewMetric(value), "-");
  assert.equal(reviewMetric(0), "0");
  assert.equal(reviewMetric(0.875), "0.875");
});

function fakeReview(api) {
  const review = Object.create(AlignmentReview.prototype);
  Object.assign(review, { active: true, saving: false, ready: true, recordsLoaded: true, generation: 1, recordGeneration: 0,
    current: group("a"), queue: [group("a"), group("b"), group("c")], filters: {}, reviews: new Map(), api, events: [] });
  review.groups = () => review.queue;
  for (const name of ["renderStatus", "renderNavigation", "persist", "showGroup"]) review[name] = (...args) => review.events.push([name, ...args]);
  review.rebuild = (...args) => review.events.push(["rebuild", ...args]);
  review.toast = (...args) => review.events.push(["toast", ...args]);
  return review;
}

test("save advances after successful persistence using original identity", async () => {
  const review = fakeReview(async (url, options) => {
    assert.match(url, /groups\/a\/alignment-review$/);
    assert.deepEqual(JSON.parse(options.body), { status: "ok", pairVersion: "v1" });
    return { groupId: "a", status: "ok", pairVersion: "v1" };
  });
  await review.save("ok");
  assert.equal(review.reviews.get("a").status, "ok");
  assert.deepEqual(review.events.find(([name]) => name === "rebuild"), ["rebuild", "b"]);
});

test("failed saves stay put, reset does not advance, last item does not wrap", async () => {
  const failed = fakeReview(async () => { throw new Error("offline"); });
  await failed.save("ok");
  assert.equal(failed.reviews.size, 0);
  assert.equal(failed.events.some(([name]) => name === "rebuild"), false);
  const reset = fakeReview(async () => ({ groupId: "a", status: "unchecked", pairVersion: "v1" }));
  await reset.save("unchecked");
  assert.equal(reset.events.some(([name]) => name === "rebuild"), false);
  const last = fakeReview(async () => ({ groupId: "c", status: "ok", pairVersion: "v1" }));
  last.current = last.queue[2];
  await last.save("ok");
  assert.equal(last.events.some(([name]) => name === "rebuild"), false);
});

test("stale pair responses reload without auto-advancing", async () => {
  const review = fakeReview(async () => { throw Object.assign(new Error("changed"), { code: "pair_changed" }); });
  await review.save("ok");
  assert.equal(review.ready, false);
  assert.equal(review.events.some(([name]) => name === "showGroup"), true);
  assert.equal(review.events.some(([name]) => name === "rebuild"), false);
});

test("reset keeps the same overlay when it no longer matches the status filter", async () => {
  const review = fakeReview(async () => ({ groupId: "a", status: "unchecked", pairVersion: "v1" }));
  review.filters.status = "ok";
  await review.save("unchecked");
  assert.equal(review.current.id, "a");
  assert.equal(review.heldCurrent, true);
  assert.equal(review.events.some(([name]) => name === "rebuild" || name === "showGroup"), false);
});

test("late save completion cannot move a different active group", async () => {
  let resolve;
  const review = fakeReview(() => new Promise((done) => { resolve = done; }));
  const saving = review.save("ok");
  review.current = review.queue[1];
  review.generation += 1;
  resolve({ groupId: "a", status: "ok", pairVersion: "v1" });
  await saving;
  assert.equal(review.reviews.get("a").status, "ok");
  assert.equal(review.events.some(([name]) => name === "rebuild"), false);
});

test("finishing the last unchecked item ends the filtered queue without wrapping", async () => {
  const review = fakeReview(async () => ({ groupId: "c", status: "ok", pairVersion: "v1" }));
  review.filters.status = "unchecked";
  review.current = review.queue[2];
  await review.save("ok");
  assert.deepEqual(review.events.find(([name]) => name === "rebuild"), ["rebuild", null, { end: true }]);
});

test("original panes select GT and default segmented mesh, excluding aligned point clouds", () => {
  const gt = { id: "raw-gt", kind: "gt" };
  const seg = { id: "artifact", kind: "post", isDefault: true };
  assert.deepEqual(originalReviewAssets({ assets: [{ id: "aligned", kind: "eval_gt" },
    { id: "other-post", kind: "post" }, { id: "reconstruction", kind: "raw" }, gt, seg] }), { gt, seg });
  assert.deepEqual(originalReviewAssets(null), { gt: null, seg: null });
  assert.deepEqual(originalReviewAssets({ assets: [gt] }), { gt, seg: null });
});

function originalPanes(load = async () => {}) {
  const panes = Object.create(ReviewOriginalMeshes.prototype);
  const calls = [];
  const viewer = (kind) => ({ loadToken: 0, clear: () => calls.push(["clear", kind]),
    load: (asset, entry) => { calls.push(["load", kind, asset?.id, entry.id]); return load(kind, entry); } });
  Object.assign(panes, { viewers: { gt: viewer("gt"), seg: viewer("seg") }, active: true, visible: false, generation: 0 });
  panes.renderGroup = () => {};
  panes.animate = () => {};
  return { panes, calls };
}

const originalGroup = (id) => group(id, { assets: [{ id: `${id}-gt`, kind: "gt", size: 10, mtimeNs: 1 },
  { id: `${id}-seg`, kind: "post", size: 20, mtimeNs: 2 }] });

test("original models load only when visible, and unchanged groups retain their previews", async () => {
  const { panes, calls } = originalPanes();
  panes.setGroup(originalGroup("a"));
  assert.equal(calls.filter(([event]) => event === "load").length, 0);
  panes.visible = true;
  await panes.ensureLoaded();
  assert.deepEqual(calls.filter(([event]) => event === "load"), [["load", "gt", "a-gt", "a"], ["load", "seg", "a-seg", "a"]]);
  panes.setGroup(originalGroup("a"));
  assert.equal(calls.filter(([event]) => event === "load").length, 2);
  panes.setActive(false);
  assert.equal(panes.loaded, null);
  assert.equal(calls.filter(([event]) => event === "clear").length, 4);
});

test("rapid queue changes cancel both original panes and ignore old loading completion", async () => {
  const pending = new Map();
  const { panes, calls } = originalPanes((kind, entry) => new Promise((resolve) => pending.set(`${entry.id}-${kind}`, resolve)));
  panes.visible = true;
  panes.setGroup(originalGroup("a"));
  panes.setGroup(originalGroup("b"));
  const expected = panes.signature;
  pending.get("a-gt")(); pending.get("a-seg")();
  await new Promise(setImmediate);
  assert.equal(panes.loaded, null);
  assert.equal(panes.loading, expected);
  pending.get("b-gt")(); pending.get("b-seg")();
  await new Promise(setImmediate);
  assert.equal(panes.loaded, expected);
  assert.deepEqual(calls.filter(([event]) => event === "load").slice(-2), [["load", "gt", "b-gt", "b"], ["load", "seg", "b-seg", "b"]]);
});


test("saved corrections form a separate completed queue and stale corrections return to unchecked", () => {
  const reviews=new Map([["a",{status:"manual",pairVersion:"v1",correctionId:"revision"}]]);
  assert.deepEqual(buildReviewQueue(groups,{status:"manual"},reviews).map(g=>g.id),["a"]);
  assert.deepEqual(buildReviewQueue(groups,{status:"unchecked"},reviews).map(g=>g.id),["b","c"]);
  reviews.get("a").stale=true;
  assert.deepEqual(buildReviewQueue(groups,{status:"manual"},reviews),[]);
  assert.equal(effectiveReview(group("a"),reviews).status,"unchecked");
});
