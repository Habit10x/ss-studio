// "Who are you?": asked once per browser. The name tags the videos you make and the computers you connect, so your
// videos render only on your own computers. Not a login: anyone who knows the Studio password could type another name.
import { h, clear } from './ui.js';
import { hasChosenPerson, getPerson, setPerson } from './api.js';

/** Resolves when a name is set (immediately if it already is). With `force`, asks again, prefilled with the current name. */
export function ensurePerson({ force = false } = {}) {
  if (!force && hasChosenPerson()) return Promise.resolve(getPerson());
  return new Promise((resolve) => {
    const host = h('div');
    document.body.append(host);
    const input = h('input', { placeholder: 'Your name, e.g. Anna', maxlength: 40, value: getPerson(), autofocus: true });
    const error = h('div', { class: 'note warn hidden', text: 'Please type your name.' });
    const go = () => {
      const name = input.value.replace(/\s+/g, ' ').trim();
      if (!name) { error.classList.remove('hidden'); input.focus(); return; }
      setPerson(name);
      host.remove();
      resolve(name);
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    clear(host).append(h('div', { class: 'modal', id: 'personModal' }, h('div', {},
      h('h1', { text: 'Who are you?' }),
      h('p', { class: 'muted', text: 'Your name keeps your videos on your own computer. Videos you create are rendered only on the computers you connect under this name, never on a colleague\'s. If none of yours is on, they render on the server instead.' }),
      input, error,
      h('div', { class: 'toolbar' }, h('span'), h('button', { class: 'primary', text: 'Continue', onClick: go })))));
    setTimeout(() => input.focus(), 50);
  });
}
