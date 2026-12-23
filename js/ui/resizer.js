// js/ui/resizer.js
// Makes a thin "splitter" handle resize a panel.
// Works with the mouse and with the arrow keys (accessible).
//
//   makeResizable(handle, {
//     axis: 'y',            // 'x' = left/right, 'y' = up/down
//     min: 200, max: () => 600,   // numbers or functions
//     get: () => currentSize,     // read the current size in px
//     set: px => { ... },         // apply a new size while dragging
//     onEnd: px => { ... },       // save the final size
//     invert: false               // true when the panel is on the right or bottom
//   });
export function makeResizable(handle, { axis = 'x', min = 0, max = Infinity, get, set, onEnd, invert = false }) {
  const pos = e => (axis === 'x' ? e.clientX : e.clientY);
  const bound = v => (typeof v === 'function' ? v() : v);
  const clamp = v => Math.min(bound(max), Math.max(bound(min), v));
  const sign = invert ? -1 : 1;
  let origin = 0;
  let base = 0;
  let value = 0;

  handle.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    origin = pos(e);
    base = get();
    value = base;
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
    document.body.classList.add('is-resizing');
  });

  handle.addEventListener('pointermove', e => {
    if (!handle.classList.contains('dragging')) return;
    value = clamp(base + (pos(e) - origin) * sign);
    set(value);
  });

  const finish = () => {
    if (!handle.classList.contains('dragging')) return;
    handle.classList.remove('dragging');
    document.body.classList.remove('is-resizing');
    onEnd?.(value);
  };
  handle.addEventListener('pointerup', finish);
  handle.addEventListener('pointercancel', finish);

  // Arrow keys move the splitter in 16 px steps
  handle.addEventListener('keydown', e => {
    const back = axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
    const forward = axis === 'x' ? 'ArrowRight' : 'ArrowDown';
    if (e.key !== back && e.key !== forward) return;
    e.preventDefault();
    const step = (e.key === forward ? 16 : -16) * sign;
    value = clamp(get() + step);
    set(value);
    onEnd?.(value);
  });
}
