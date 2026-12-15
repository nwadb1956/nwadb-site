// NWADB scores banner: the day's tournament games (upcoming, live, final), each linking to its live game page.
// Usage: <div id="ticker" hidden></div> + this script. Reads /api/live (public).
(function () {
  const el = document.getElementById('ticker'); if (!el) return;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const t12 = t => { const m = String(t || '').match(/^(\d{1,2}):(\d{2})/); if (!m) return ''; let h = +m[1]; const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12; return h + ':' + m[2] + ' ' + ap; };
  const per = p => p === '1' ? '1st half' : p === '2' ? '2nd half' : /^Q\d/.test(p) ? 'Q' + p[1] : 'OT' + (+String(p).slice(2) > 1 ? String(p).slice(2) : '');
  const local = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const dayName = d => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  let L = null, day = null, chosen = false;
  const st = document.createElement('style');
  st.textContent = `#ticker{background:#1d1d1d;color:#fff;font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;border-bottom:1px solid #333}
#ticker .tk{display:flex;align-items:stretch;gap:0;max-width:100%;overflow-x:auto;scrollbar-width:thin}
#ticker .tkd{display:flex;flex-direction:column;justify-content:center;gap:4px;padding:6px 10px;border-right:1px solid #333;flex:none;position:sticky;left:0;background:#1d1d1d;z-index:1}
#ticker .tkd b{font:800 12px/1 Archivo,Inter,sans-serif;letter-spacing:.06em;color:#f2661c;text-transform:uppercase}
#ticker .tkd select{font:700 13px Inter,sans-serif;background:#2b2b2b;color:#fff;border:1px solid #444;border-radius:6px;padding:4px 6px;min-height:30px}
#ticker a.tg{display:grid;grid-template-columns:1fr auto;gap:1px 10px;align-content:center;min-width:184px;max-width:220px;padding:7px 12px;color:#fff;text-decoration:none;border-right:1px solid #333;flex:none;font-size:13.5px;line-height:1.25}
#ticker a.tg:hover,#ticker a.tg:focus-visible{background:#2b2b2b;outline:none}
#ticker .s{grid-column:1/-1;font-size:11.5px;font-weight:700;color:#bdbdbd;text-transform:uppercase;letter-spacing:.03em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#ticker .s.live{color:#ff6b3d}#ticker .s.live::before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:#ff3b30;margin-right:5px;vertical-align:1px;animation:tkp 1.4s infinite}
@keyframes tkp{50%{opacity:.3}}
#ticker .n{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:600}#ticker .n.l{color:#9a9a9a}#ticker .n.w{font-weight:800}
#ticker .p{text-align:right;font-weight:800;font-variant-numeric:tabular-nums}#ticker .p.l{color:#9a9a9a}
#ticker .all{display:flex;align-items:center;padding:0 14px;color:#f2661c;font-weight:800;font-size:13px;text-decoration:none;flex:none;white-space:nowrap}
@media (prefers-reduced-motion:reduce){#ticker .s.live::before{animation:none}}`;
  document.head.appendChild(st);
  function pick(gs) {
    const days = [...new Set(gs.map(g => g.d).filter(Boolean))].sort();
    if (!days.length) return null;
    const today = local();
    if (gs.some(g => g.status === 'live' && g.d)) return gs.find(g => g.status === 'live' && g.d).d;
    if (days.includes(today)) return today;
    return days.find(d => d > today) || days[days.length - 1];
  }
  function name(g, i) {
    const t = g.tm[i][0];
    if (t != null) return (L.teams && L.teams[t]) || 'Team';
    const s = (g.sl || [])[i]; if (!s) return 'To be decided';
    return s[0] === 'W' ? 'Winner G' + s.slice(1) : s[0] === 'L' ? 'Loser G' + s.slice(1) : s[0] === 'S' ? '#' + s.slice(1) + ' seed' : 'To be decided';
  }
  function render() {
    if (!L) return;
    // the latest tournament year that has dated games
    const yrs = [...new Set(L.games.filter(g => g.d && !/^L/.test(g.y)).map(g => g.y))].sort();
    const y = yrs[yrs.length - 1]; if (!y) { el.hidden = true; return; }
    const gs = L.games.filter(g => g.y === y && g.d);
    const days = [...new Set(gs.map(g => g.d))].sort();
    if (!chosen || !days.includes(day)) day = pick(gs);
    const list = gs.filter(g => g.d === day).sort((a, b) => (a.status === 'live' ? -1 : 0) - (b.status === 'live' ? -1 : 0) || String(a.time || '').localeCompare(String(b.time || '')) || (+a.g || 0) - (+b.g || 0));
    const card = g => {
      const fin = g.status === 'final', live = g.status === 'live';
      const sa = g.tm[0][1], sb = g.tm[1][1], aw = fin && sa > sb, bw = fin && sb > sa;
      const head = live ? `<span class="s live">Live · ${esc(per(g.period))}</span>` : fin ? `<span class="s">Final · ${g.l === 'Women' ? 'W' : 'M'}${g.g ? ' · G' + esc(g.g) : ''}</span>` : `<span class="s">${esc(t12(g.time) || 'TBD')}${g.court ? ' · ' + esc(g.court) : ''} · ${g.l === 'Women' ? 'W' : 'M'}${g.g ? ' · G' + esc(g.g) : ''}</span>`;
      const row = (i, w, l, sc) => `<span class="n ${w ? 'w' : l ? 'l' : ''}">${esc(name(g, i))}</span><span class="p ${l ? 'l' : ''}">${fin || live ? sc : ''}</span>`;
      return `<a class="tg" href="/game/?id=${g.id}" aria-label="${esc(name(g, 0) + ' vs ' + name(g, 1))}">${head}${row(0, aw, bw, sa)}${row(1, bw, aw, sb)}</a>`;
    };
    el.innerHTML = `<div class="tk"><div class="tkd"><b>${esc(y)} scores</b>${days.length > 1 ? `<select aria-label="Day">${days.map(d => `<option value="${d}"${d === day ? ' selected' : ''}>${esc(dayName(d))}</option>`).join('')}</select>` : `<span style="font-size:13px;font-weight:700">${esc(dayName(day))}</span>`}</div>${list.map(card).join('')}<a class="all" href="/follow/">🔔 Team alerts</a><a class="all" href="/#results">All results ›</a></div>`;
    const sel = el.querySelector('select'); if (sel) sel.onchange = () => { day = sel.value; chosen = true; render(); };
    el.hidden = false;
  }
  async function load() { try { L = await fetch('/api/live', { cache: 'no-store' }).then(r => r.json()); render(); } catch (e) { } }
  load(); setInterval(() => { if (!document.hidden) load(); }, 20000);
})();
