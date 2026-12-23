// js/ui/form.js
// Writes a value into a form control, unless the user is using that control right now.
// A slider being dragged or a box being typed in keeps the user's value.
export function setValue(el, value) {
  const text = String(value ?? '');
  if (el !== document.activeElement && el.value !== text) el.value = text;
}
