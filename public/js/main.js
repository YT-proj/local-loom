import * as library from './library.js';
import * as recorder from './recorder.js';
import * as editor from './editor.js';
import { connect } from './remote.js';

let cleanup = null;
let token = 0;

async function route() {
  const mine = ++token;
  if (cleanup) {
    try {
      await cleanup();
    } catch (e) {
      console.error(e);
    }
    cleanup = null;
  }
  const app = document.getElementById('app');
  app.innerHTML = '';
  const h = location.hash || '#/';
  let m;
  let c;
  if (h.startsWith('#/record')) c = await recorder.mount(app);
  else if ((m = h.match(/^#\/edit\/([a-z0-9-]+)/))) c = await editor.mount(app, m[1]);
  else c = await library.mount(app);
  if (mine !== token) c?.();
  else cleanup = c;
}

// Commands from the menu bar app. The recorder handles start, finish and pause
// itself while it is open; anything else just navigates.
window.addEventListener('loom-command', (e) => {
  const onRecorder = location.hash.startsWith('#/record');
  if (e.detail === 'record' && !onRecorder) location.hash = '#/record';
  if (e.detail === 'library' && !onRecorder) location.hash = '#/';
});

connect();
window.addEventListener('hashchange', route);
route();
