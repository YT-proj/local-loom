// Link between this page and the Local Loom menu bar app (via the local server).
// The menu bar app sends commands (record, finish, pause, library); pages report
// recording state so the menu bar can show a timer.

export const clientId = (sessionStorage.loomClient ||= Math.random().toString(36).slice(2, 12));

let es = null;

export function connect() {
  if (es) return;
  es = new EventSource(`/api/remote/events?client=${clientId}`);
  es.addEventListener('command', (e) => {
    let cmd;
    try {
      cmd = JSON.parse(e.data).cmd;
    } catch {
      return;
    }
    window.dispatchEvent(new CustomEvent('loom-command', { detail: cmd }));
  });
  const active = () => post('/api/remote/active', {});
  window.addEventListener('focus', active);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) active();
  });
}

function post(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: clientId, ...body }),
    keepalive: true,
  }).catch(() => {});
}

export function reportState(state) {
  return post('/api/remote/state', state);
}
