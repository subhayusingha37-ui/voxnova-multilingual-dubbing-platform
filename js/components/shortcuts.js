// js/components/shortcuts.js
// The keyboard help dialog. Opened with "?" or the help button in the top bar.
// Keep this list in step with the key handler in js/screens/segment-editor.js.
import { h } from '../ui/dom.js';
import { openDialog } from '../ui/dialog.js';

const GROUPS = [
  {
    title: 'Playback',
    items: [
      ['Space', 'Play or pause'],
      ['← / →', 'Previous or next frame (pauses playback)'],
      ['O', 'Switch between Original and Dubbed']
    ]
  },
  {
    title: 'Lines',
    items: [
      ['↑ / ↓', 'Previous or next line'],
      ['Esc', 'Clear the line selection']
    ]
  },
  {
    title: 'Editing',
    items: [
      ['Ctrl + Z', 'Undo'],
      ['Ctrl + Shift + Z', 'Redo (also Ctrl + Y)']
    ]
  },
  {
    title: 'Saving and approval',
    items: [
      ['Ctrl + S', 'Save the draft now'],
      ['Ctrl + Enter', 'Approve and open the next segment']
    ]
  },
  {
    title: 'Help',
    items: [['?', 'Show this list']]
  }
];

export function openShortcuts() {
  const body = h('div', { class: 'stack-lg' },
    GROUPS.map(group => h('section', {},
      h('h3', { class: 'shortcut-title' }, group.title),
      h('dl', { class: 'shortcut-list' }, group.items.flatMap(([keys, text]) => [
        h('dt', {}, h('kbd', {}, keys)),
        h('dd', {}, text)
      ])))),
    h('p', { class: 'hint' },
      'Playback and line keys work outside text boxes and sliders. Ctrl keys work everywhere in the editor.'));

  return openDialog({
    title: 'Keyboard shortcuts',
    size: 'lg',
    body,
    actions: [{ label: 'Close', value: 'close', primary: true }]
  });
}
