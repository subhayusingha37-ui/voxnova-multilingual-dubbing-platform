// js/ui/dialog.js
// Modal dialogs built on the native <dialog> element.
// The browser provides focus trapping and the Esc key for free.
import { h } from './dom.js';

let counter = 0;

// Opens a dialog and resolves with { action, values } when it closes.
//   actions: [{ label, value, primary?, danger? }]  (put Cancel first, primary last)
//   body:    any element with the form fields
//   collect: function(dialogElement) that reads field values before the dialog is removed
export function openDialog({ title, body = null, actions = [], collect = null, size = 'md' }) {
  return new Promise(resolve => {
    const titleId = `dialog-title-${++counter}`;
    const dialog = h('dialog', { class: `dialog size-${size}`, 'aria-labelledby': titleId },
      h('form', { method: 'dialog', class: 'dialog-form' },
        h('h2', { id: titleId, class: 'dialog-title' }, title),
        body,
        h('div', { class: 'dialog-actions' },
          actions.map(a => h('button', {
            type: 'submit',
            value: a.value,
            class: `btn ${a.primary ? 'primary' : ''} ${a.danger ? 'danger-solid' : ''}`.trim()
          }, a.label)))));

    dialog.addEventListener('close', () => {
      const action = dialog.returnValue || null;
      const values = action && collect ? collect(dialog) : null;
      dialog.remove();
      resolve({ action, values });
    }, { once: true });

    document.getElementById('modal-root').append(dialog);
    dialog.showModal();
  });
}
