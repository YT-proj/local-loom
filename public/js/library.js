import { api, esc, fmtDate, fmtTime, toast, $ } from './util.js';

export async function mount(root) {
  root.innerHTML = `
    <header class="topbar">
      <div class="brand"><span class="logo"></span>Local Loom</div>
      <div class="spacer"></div>
      <a class="btn rec" href="#/record"><span class="dot" style="background:#fff"></span>New recording</a>
    </header>
    <main class="library">
      <h1>Your recordings</h1>
      <p class="sub">Everything stays on this Mac.</p>
      <div id="list"><div class="spinner"></div></div>
    </main>`;

  const list = $('#list', root);

  async function load() {
    let projects;
    try {
      projects = await api('GET', '/api/projects');
    } catch (e) {
      list.innerHTML = `<p class="hint">Could not load recordings: ${esc(e.message)}</p>`;
      return;
    }
    if (!projects.length) {
      list.innerHTML = `
        <div class="empty">
          <h2>No recordings yet</h2>
          <div>Record your screen with your camera in a bubble, then trim, zoom and highlight before exporting an MP4.</div>
          <a class="btn rec big" href="#/record"><span class="dot" style="background:#fff"></span>Start your first recording</a>
        </div>`;
      return;
    }
    list.innerHTML = `<div class="grid">${projects.map(card).join('')}</div>`;
  }

  function card(p) {
    const thumb = p.poster ? `/media/${p.id}/${p.poster}` : p.thumbs?.length ? `/media/${p.id}/thumbs/${p.thumbs[Math.min(1, p.thumbs.length - 1)]}` : '';
    let badge = '';
    if (p.status === 'recording') badge = p.recoverable ? 'Unfinished' : 'Empty';
    else if (p.status !== 'ready') badge = 'Error';
    const exported = p.exports?.length ? `<button class="btn small" data-act="reveal" title="Show the latest export in Finder">MP4</button>` : '';
    return `
      <div class="card" data-id="${p.id}" data-status="${esc(p.status)}" data-recoverable="${p.recoverable ? 1 : 0}">
        <div class="thumb" style="${thumb ? `background-image:url('${thumb}')` : ''}">
          ${p.duration ? `<span class="dur num">${fmtTime(p.duration)}</span>` : ''}
          ${badge ? `<span class="badge">${badge}</span>` : ''}
        </div>
        <div class="meta">
          <div class="t">
            <div class="name">${esc(p.title)}</div>
            <div class="date">${fmtDate(p.createdAt)}</div>
          </div>
          ${p.status === 'recording' && p.recoverable ? '<button class="btn small" data-act="recover">Recover</button>' : ''}
          ${exported}
          <button class="btn small ghost danger" data-act="delete" title="Delete">Delete</button>
        </div>
      </div>`;
  }

  list.addEventListener('click', async (e) => {
    const c = e.target.closest('.card');
    if (!c) return;
    const id = c.dataset.id;
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'delete') {
      const name = c.querySelector('.name').textContent;
      if (!confirm(`Delete "${name}" and all its exports? This cannot be undone.`)) return;
      try {
        await api('DELETE', `/api/projects/${id}`);
        load();
      } catch (err) {
        toast(err.message, 'error');
      }
      return;
    }
    if (act === 'reveal') {
      const p = await api('GET', `/api/projects/${id}`);
      await api('POST', `/api/projects/${id}/reveal`, { file: p.exports[0].file }).catch((err) => toast(err.message, 'error'));
      return;
    }
    if (act === 'recover') {
      e.target.disabled = true;
      e.target.textContent = 'Recovering…';
      try {
        await api('POST', `/api/projects/${id}/finish`, {});
        location.hash = `#/edit/${id}`;
      } catch (err) {
        toast(err.message, 'error');
        load();
      }
      return;
    }
    if (c.dataset.status === 'ready') location.hash = `#/edit/${id}`;
  });

  await load();
  return () => {};
}
