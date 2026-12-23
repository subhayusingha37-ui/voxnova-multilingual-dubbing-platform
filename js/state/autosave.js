// js/state/autosave.js
// Saves the draft shortly after the user stops editing.
// Only one save runs at a time. If an edit happens during a save,
// one more save runs straight after it.
//
//   const autosave = createAutosave({ delay: 1500, save, onState });
//   autosave.schedule();   // call after every edit
//   await autosave.flush(); // save now and wait (used before approving)
export function createAutosave({ delay, save, onState }) {
  let timer = null;
  let inFlight = null;
  let again = false;

  async function run() {
    do {
      again = false;
      onState('saving');
      try {
        onState('saved', await save());
      } catch (err) {
        onState('error', err);
        return false;
      }
    } while (again);
    return true;
  }

  // Resolves to true when everything is saved, false when a save failed
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (inFlight) {
      again = true;
      return inFlight;
    }
    inFlight = run().finally(() => { inFlight = null; });
    return inFlight;
  }

  function schedule() {
    onState('dirty');
    clearTimeout(timer);
    timer = setTimeout(flush, delay);
  }

  return { schedule, flush, cancel: () => clearTimeout(timer) };
}
