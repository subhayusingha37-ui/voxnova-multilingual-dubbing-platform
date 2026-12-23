// js/ui/toast.js
// Short messages in the bottom-right corner. They hide themselves after a few seconds.
import { h } from './dom.js';

// toast('Saved');
// toast('Upload failed', { tone: 'bad' });
// toast('Approved', { action: { label: 'Undo', onClick: undo } });
export function toast(message, { tone = 'info', action = null, duration = 3800 } = {}) {
  const host = document.getElementById('toasts');
  const item = h('div', { class: `toast tone-${tone}`, role: tone === 'bad' ? 'alert' : 'status' },
    h('span', {}, message),
    action
      ? h('button', {
          class: 'btn-link', type: 'button',
          onclick: () => { action.onClick(); item.remove(); }
        }, action.label)
      : null);
  host.append(item);
  setTimeout(() => item.remove(), duration);
  return item;
}
