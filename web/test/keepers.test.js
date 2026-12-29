import assert from "node:assert/strict";
import { test } from "node:test";
import { keeperOf, toggle, trashOf } from "../src/keepers.js";

const RULES = {
  strategy: "largest",
  neverKeep: "thumbnails",
  thumbOnly: false,
  auto: { close: true, similar: false, related: false },
};
const file = (id, size, more = {}) => ({ id, size, albums: ["Camera"], favorite: false, ...more });
const group = (files, furthestDistance = 0) => ({ files, furthestDistance });
const ids = (files) => files.map((f) => f.id);
const trash = (g, rules = {}, overrides = new Map()) => ids(trashOf(g, { ...RULES, ...rules }, overrides));

test("each strategy keeps the copy it promises", () => {
  const files = [file(2, 500), file(1, 900), file(3, 100)];
  const kept = (strategy) => keeperOf(files, { ...RULES, strategy }).id;
  assert.deepEqual(["largest", "smallest", "oldestUpload", "newestUpload"].map(kept), [1, 3, 1, 3]);
});

test("a copy of unknown size or from a never-keep album is not chosen to stay", () => {
  assert.equal(keeperOf([file(1, 0), file(2, 50)], { ...RULES, strategy: "smallest" }).id, 2);
  assert.equal(keeperOf([file(1, 900, { albums: [" Thumbnails "] }), file(2, 50)], RULES).id, 2);
});

test("nothing is marked before a choice was made, or when photos only look alike", () => {
  const files = [file(1, 900), file(2, 100)];
  assert.deepEqual(trash(group(files), { strategy: null }), []);
  assert.deepEqual(trash(group(files, 0.01)), []);
  assert.deepEqual(trash(group(files)), [2]);
});

test("favourites are never marked by themselves", () => {
  assert.deepEqual(trash(group([file(1, 900), file(2, 100, { favorite: true }), file(3, 50)])), [3]);
});

test("one photo stays, whatever the clicks say", () => {
  const files = [file(1, 900), file(2, 100)];
  assert.deepEqual(
    trash(
      group(files),
      {},
      new Map([
        [1, true],
        [2, true],
      ]),
    ),
    [2],
  );
});

test("album-only mode deletes from that album and nowhere else", () => {
  const small = { albums: ["thumbnails"] };
  assert.deepEqual(trash(group([file(1, 900), file(2, 500), file(3, 10, small)]), { thumbOnly: true }), [3]);
  assert.deepEqual(trash(group([file(1, 900), file(2, 500)]), { thumbOnly: true }), []);
  assert.deepEqual(trash(group([file(1, 900), file(3, 10, small)]), { thumbOnly: true }, new Map([[1, true]])), [3]);
});

test("with two photos a click swaps them", () => {
  const g = group([file(1, 900), file(2, 100)]),
    overrides = new Map();
  assert.equal(toggle(g, g.files[0], RULES, overrides), true);
  assert.deepEqual(trash(g, {}, overrides), [1]);
});

test("a decision made by hand survives a change of strategy", () => {
  const g = group([file(1, 900), file(2, 500), file(3, 100)]),
    overrides = new Map();
  assert.equal(toggle(g, g.files[1], RULES, overrides), false);
  assert.deepEqual(trash(g, { strategy: "smallest" }, overrides), [3]);
});
