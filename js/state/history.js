// js/state/history.js
// Undo and redo for the editor. Each step is a full copy of the draft.
// The draft is small, so copying it is cheap. Quick repeated edits in the same
// field are merged into one step, so undo does not go back letter by letter.
export function createHistory({ limit = 100, mergeMs = 900 } = {}) {
  let past = [];
  let future = [];
  let lastKey = null;
  let lastTime = 0;

  return {
    // Call this BEFORE changing the draft.
    // takeSnapshot() is only called when a new step is really needed.
    checkpoint(takeSnapshot, key = null) {
      const now = Date.now();
      if (key && key === lastKey && now - lastTime < mergeMs) {
        lastTime = now;
        return;
      }
      past.push(takeSnapshot());
      if (past.length > limit) past.shift();
      future = [];
      lastKey = key;
      lastTime = now;
    },

    // Returns the state to go back to, or null. "current" is a copy of what is on screen now.
    undo(current) {
      if (!past.length) return null;
      future.push(current);
      lastKey = null;
      return past.pop();
    },

    redo(current) {
      if (!future.length) return null;
      past.push(current);
      lastKey = null;
      return future.pop();
    },

    canUndo: () => past.length > 0,
    canRedo: () => future.length > 0,
    clear() {
      past = [];
      future = [];
      lastKey = null;
    }
  };
}
