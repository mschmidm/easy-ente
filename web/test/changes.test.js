import assert from "node:assert/strict";
import { test } from "node:test";
import { createChangeLog } from "../src/changes.js";

// A server like ours: keeps the changes it saved and takes back only the newest one.
function fakeServer() {
  const server = { saved: [], fail: new Set(), nextID: 1 };
  server.send = async (path, body) => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    const name = path === "/api/faces/undo" ? `undo ${body.undoID ?? ""}`.trim() : body.name;
    if (server.fail.delete(name)) throw new Error(`refused: ${name}`);
    if (path === "/api/faces/undo") {
      const newest = server.saved.at(-1);
      if (!newest || (body.undoID && newest.undoID !== body.undoID)) throw new Error("not the newest");
      server.saved.pop();
      return { message: `Undone: ${newest.name}` };
    }
    const change = { name: body.name, undoID: server.nextID++ };
    server.saved.push(change);
    if (server.fail.delete(`half ${body.name}`))
      throw Object.assign(new Error("half saved"), { data: { undoID: change.undoID } });
    return { undoID: change.undoID };
  };
  return server;
}
function setup() {
  const server = fakeServer(),
    screen = [],
    log = createChangeLog({ send: server.send });
  const change = (name) => {
    screen.push(name);
    const restore = () => screen.splice(screen.indexOf(name), 1);
    return log.save("/api/x", { name }, { restore }).catch(() => {});
  };
  return { server, screen, log, change, names: () => server.saved.map((c) => c.name) };
}

test("quick answers and undos end up on the server as on the screen", async () => {
  const { log, change, screen, names } = setup();
  change("A");
  change("B");
  log.undo();
  change("C");
  change("D");
  log.undo();
  assert.deepEqual(screen, ["A", "C"]); // at once, before anything is saved
  await log.idle();
  assert.deepEqual(names(), ["A", "C"]);
});

test("undoing a change that could not be saved leaves the one before it alone", async () => {
  const { server, log, change, names } = setup();
  server.fail.add("B");
  change("A");
  change("B");
  await log.undo().done; // pressed before the failure is known
  assert.deepEqual(names(), ["A"]);
  await log.undo().done;
  assert.deepEqual(names(), []);
});

test("a partly saved change can still be undone", async () => {
  const { server, log, change, names } = setup();
  server.fail.add("half B");
  change("A");
  await change("B");
  const { restored, done } = log.undo();
  assert.equal(restored, false); // the caller already put the screen back
  await done;
  assert.deepEqual(names(), ["A"]);
});

test("after a failed undo the same change is next, also with newer ones on top", async () => {
  const { server, log, change, names } = setup();
  await change("A");
  await change("B");
  server.fail.add("undo 2");
  const first = log.undo().done,
    second = log.undo().done;
  await assert.rejects(first);
  await assert.rejects(second); // A must not be undone in place of B
  assert.deepEqual(names(), ["A", "B"]);
  await change("C");
  for (const left of [["A", "B"], ["A"], []]) {
    await log.undo().done;
    assert.deepEqual(names(), left);
  }
  assert.equal(log.canUndo(), false);
});

test("once the last undo is done, nothing counts as being saved any more", async () => {
  const { log, change } = setup();
  change("A");
  await log.undo().done;
  assert.equal(log.isSaving(), false); // the screen is only refreshed then
});
