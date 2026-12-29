// Changes are saved one after the other, in the order they were made, while the screen moves on.
// An undo takes its place in the same queue, right behind the change it belongs to, so every press
// counts even while earlier changes are still being saved.

// send(path, body) → Promise of the answer; a failed answer may carry error.data.undoID, meaning that
// a part was saved. onIdle runs whenever everything is saved.
export function createChangeLog({ send, onIdle = () => {} }) {
  let queue = Promise.resolve(),
    pending = 0,
    nextNumber = 1;
  let made = []; // changes made in this window that can be undone, newest last

  function enqueue(job) {
    pending++;
    // Counted down before the caller hears about the result, so that isSaving() is right by then.
    const result = queue.then(job).finally(() => {
      pending--;
      if (!pending) onIdle();
    });
    queue = result.catch(() => {});
    return result;
  }

  // restore() puts the screen back at once when the change is undone.
  function save(path, body, { restore = null } = {}) {
    const change = { number: nextNumber++, restore, undoID: null };
    made.push(change);
    return enqueue(async () => {
      try {
        const answer = await send(path, body);
        change.undoID = answer.undoID;
        return answer;
      } catch (err) {
        change.undoID = err.data?.undoID;
        change.restore = null; // the caller has to put the screen right now
        throw err;
      } finally {
        if (!change.undoID) made = made.filter((other) => other !== change);
      }
    });
  }

  // restored: the screen is already back; done: the server's answer.
  function undo() {
    const change = made.pop();
    const restored = !!change?.restore;
    if (restored) change.restore();
    const done = enqueue(async () => {
      if (change && !change.undoID) return {}; // it never reached the server
      try {
        return await send("/api/faces/undo", change ? { undoID: change.undoID } : {});
      } catch (err) {
        if (change) {
          // still there, so it can be tried again
          change.restore = null;
          made = [...made, change].sort((a, b) => a.number - b.number);
        }
        throw err;
      }
    });
    return { restored, done };
  }

  return {
    save,
    undo,
    canUndo: () => made.length > 0,
    isSaving: () => pending > 0,
    idle: async () => {
      while (pending) await queue;
    },
  };
}
