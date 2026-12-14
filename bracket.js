// NWADB tournament bracket: build (bylaws Section 16.3.2) and draw.
// Shared by the stat keeper (/statkeeper/), the Results page (/) and the printable bracket (/bracket/).
// Slots: S3 = 3rd seed, W5 = winner of game 5, L5 = loser of game 5, R2 = 2nd place in the round robin.
(function (root) {
  const ord = n => { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); };
  const seedOrder = P => { let o = [1]; while (o.length < P) { const m = o.length * 2 + 1; o = o.flatMap(s => [s, m - s]); } return o; };

  // ---------- generate ----------
  // Returns {fmt, games:[{gno, a, b, stage, col, lbl, place}], warn}
  // stage: W winner's bracket, L loser's bracket, F championship, P placement (3-game guarantee), R round robin, T 3rd place after round robin
  // place: {w: place of winner, l: place of loser} when the game decides places
  function generate(N) {
    if (N < 3) return { error: 'A bracket needs at least 3 teams.' };
    return N <= 4 ? genRR(N) : genDE(N);
  }

  function genRR(N) {
    // Round robin (double round robin for 3 teams), then the championship (and a 3rd place game for 4 teams).
    const ids = Array.from({ length: N % 2 ? N + 1 : N }, (_, i) => i + 1);
    const rounds = [];
    let a = ids.slice();
    for (let r = 0; r < a.length - 1; r++) {
      const pr = [];
      for (let i = 0; i < a.length / 2; i++) { const x = a[i], y = a[a.length - 1 - i]; if (x <= N && y <= N) pr.push([x, y]); }
      rounds.push(pr);
      a = [a[0], a[a.length - 1], ...a.slice(1, -1)];
    }
    const all = N === 3 ? [...rounds, ...rounds.map(r => r.map(([x, y]) => [y, x]))] : rounds;
    const games = [];
    all.forEach((r, ri) => r.forEach(([x, y]) => games.push({ a: 'S' + x, b: 'S' + y, stage: 'R', col: ri + 1, lbl: 'Round robin' })));
    if (N === 4) games.push({ a: 'R3', b: 'R4', stage: 'T', col: all.length + 1, lbl: '3rd place', place: { w: 3, l: 4 } });
    games.push({ a: 'R1', b: 'R2', stage: 'F', col: all.length + 1, lbl: 'Championship', place: { w: 1, l: 2 } });
    if (N === 3) games[games.length - 1].note = '3rd place: 3rd in the round robin';
    games.forEach((g, i) => { g.gno = i + 1; g.o = i + 1; });
    return { fmt: 'rr', n: N, games, rule: 'Most wins, then highest average points per game, then point difference.' };
  }

  function genDE(N) {
    let P = 1; while (P < N) P *= 2;
    const G = []; let k = 0;
    const mk = (a, b, stage, extra) => { const g = { k: ++k, a, b, stage, ...extra }; G.push(g); return g; };
    const byK = {};
    // Winner's bracket with byes for the top seeds; seeds 1 and 4 in the top half, 2 and 3 in the bottom half.
    let ents = seedOrder(P).map(s => (s <= N ? 'S' + s : null));
    const lvl = {}; const srcL = e => (e && e[0] !== 'S' ? lvl[+e.slice(1)] : 0);
    let r = 0;
    while (ents.length > 1) {
      r++; const nx = [];
      for (let i = 0; i < ents.length; i += 2) {
        const x = ents[i], y = ents[i + 1];
        if (x && y) { const g = mk(x, y, 'W', { col: r }); byK[g.k] = g; lvl[g.k] = 1 + Math.max(srcL(x), srcL(y)); nx.push('W' + g.k); }
        else nx.push(x || y);
      }
      ents = nx;
    }
    const wbWin = ents[0];
    const maxL = Math.max(...G.map(g => lvl[g.k]));
    const byLevel = [];
    for (let L = 1; L <= maxL; L++) byLevel.push(G.filter(g => lvl[g.k] === L).map(g => 'L' + g.k));
    // Loser's bracket: teams that lost their first game meet first; later losers drop in round by round.
    let pool = [], step = 0; const elim = [];
    const lbRound = pairs => {
      const out = [], lost = [];
      if (pairs.some(([x, y]) => x && y)) step++;
      pairs.forEach(([x, y]) => {
        if (x && y) { const g = mk(x, y, 'L', { col: step }); byK[g.k] = g; out.push('W' + g.k); lost.push('L' + g.k); }
        else out.push(x || y);
      });
      if (lost.length) elim.push(lost);
      return out;
    };
    const reduce = () => { const p = pool.slice(), pr = []; while (p.length > 1) pr.push([p.shift(), p.pop()]); if (p.length) pr.push([p[0], null]); pool = lbRound(pr); };
    byLevel.forEach((inc, i) => {
      if (i === 0) { pool = inc.slice(); return; }
      while (pool.length > inc.length) reduce();
      const rv = inc.slice().reverse(), pr = [];
      for (let j = 0; j < Math.max(pool.length, rv.length); j++) pr.push([pool[j] || null, rv[j] || null]);
      pool = lbRound(pr);
    });
    while (pool.length > 1) reduce();
    const fin = mk(wbWin, pool[0], 'F', { col: 0, lbl: 'Championship', place: { w: 1, l: 2 } }); byK[fin.k] = fin;
    // Fewest games a team could have played by the end of game k (for the 3-game guarantee).
    const minG = {}; const ms = e => (e[0] === 'S' ? 0 : minG[+e.slice(1)]);
    G.forEach(g => { minG[g.k] = 1 + Math.min(ms(g.a), ms(g.b)); });
    // 3-game guarantee: teams knocked out in the same loser's bracket round play each other for places.
    // The last two teams knocked out finish 3rd and 4th without another game when they already have 3 games.
    const units = []; let carry = []; const warn = [];
    elim.forEach((grp, gi) => {
      const top = gi >= elim.length - 2;
      let mem = carry.concat(grp); carry = [];
      if (top && mem.length === 1 && minG[+mem[0].slice(1)] >= 3) { units.push({ gi, single: mem[0] }); return; }
      while (mem.length >= 2) { const x = mem.shift(), y = mem.shift(); units.push({ gi, pair: [x, y] }); }
      if (mem.length) carry = mem;
    });
    carry.forEach(c => { units.push({ gi: elim.length, single: c }); if (minG[+c.slice(1)] < 3) warn.push(`The loser of game ${c.slice(1)} may finish with only 2 games.`); });
    units.sort((x, y) => y.gi - x.gi);
    let p = 3;
    units.forEach(u => {
      if (u.single) { const g = byK[+u.single.slice(1)]; g.place = { ...(g.place || {}), l: p }; p++; }
      else { const g = mk(u.pair[0], u.pair[1], 'P', { col: 0, place: { w: p, l: p + 1 } }); g.lbl = ord(p) + ' place'; byK[g.k] = g; p += 2; }
    });
    // Number games in playing order: a game always comes after the games that feed it.
    const t = {}; const ts = e => (e[0] === 'S' ? 0 : t[+e.slice(1)]);
    G.forEach(g => { t[g.k] = 1 + Math.max(ts(g.a), ts(g.b)); });
    const rank = { W: 0, L: 1, F: 2, P: 3 };
    const ord2 = G.slice().sort((x, y) => (x.stage === 'P') - (y.stage === 'P') || (x.stage === 'P' ? x.place.w - y.place.w : 0) || (x.stage === 'F') - (y.stage === 'F') || t[x.k] - t[y.k] || rank[x.stage] - rank[y.stage] || x.k - y.k);
    const no = {}; ord2.forEach((g, i) => { no[g.k] = i + 1; });
    const ren = e => (e[0] === 'S' ? e : e[0] + no[+e.slice(1)]);
    const games = ord2.map(g => ({ o: g.k, gno: no[g.k], a: ren(g.a), b: ren(g.b), stage: g.stage, col: g.col, lbl: g.lbl || (g.stage === 'W' ? 'Winner’s bracket' : g.stage === 'L' ? 'Loser’s bracket' : ''), place: g.place || null }));
    return { fmt: 'de', n: N, games, warn };
  }

  // Bylaws seeding: last year's champion #1, 4th place #4 (top half), 2nd #2, 3rd #3 (bottom half); the rest by random draw.
  function randomDraw(ids) { const a = ids.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

  // ---------- resolve (same rules as the server; used to preview) ----------
  function slotText(s) {
    if (!s) return '';
    const n = +s.slice(1);
    return s[0] === 'S' ? '#' + n + ' seed' : s[0] === 'W' ? 'Winner of Game ' + n : s[0] === 'L' ? 'Loser of Game ' + n : ord(n) + ' in round robin';
  }

  // ---------- draw ----------
  // opts: {games:[{gno,a,b,stage,col,lbl,place,ta,tb,sa,sb,status,d,time,court}], name:id=>team name, seeds:[team ids], title, sub, dates, venue:[lines], fmt, rule}
  const DAYC = ['#e4e4e4', '#d3ebee', '#f6df9c', '#e6dcf3', '#dfeedd'];
  function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function t12(t) { if (!t) return ''; const m = String(t).match(/^(\d{1,2}):(\d{2})/); if (!m) return t; let h = +m[1]; const ap = h >= 12 ? 'pm' : 'am'; h = h % 12 || 12; return h + ':' + m[2] + ' ' + ap; }
  function draw(o) {
    const G = o.games.slice().sort((x, y) => x.gno - y.gno), byNo = {}; G.forEach(g => (byNo[g.gno] = g));
    const days = [...new Set(G.map(g => g.d).filter(Boolean))].sort();
    const dayCol = d => (d ? DAYC[days.indexOf(d) % DAYC.length] : '#eeeeee');
    const seedOf = {}; (o.seeds || []).forEach((t, i) => (seedOf['S' + (i + 1)] = i + 1));
    const BW = 236, BH = 54, NH = 26, NODE = BH + NH * 2, CW = 276, GAP = 18;
    const nodes = []; const pos = {};
    const place = (g, x, y) => { pos[g.gno] = { x, y }; nodes.push(g); };
    let W = 0, H = 0;
    const sideLbl = (g, s) => (s[0] === 'S' ? '#' + s.slice(1) : s[0] === 'L' ? 'L' + s.slice(1) : '');
    const titleH = 150;
    if (o.fmt === 'rr') {
      const rr = G.filter(g => g.stage === 'R'), cols = Math.max(...rr.map(g => g.col));
      rr.forEach(g => { const i = rr.filter(x => x.col === g.col).indexOf(g); place(g, 20 + (g.col - 1) * CW, titleH + i * (NODE + GAP)); });
      const fx = 20 + cols * CW + 60; const fin = G.filter(g => g.stage !== 'R');
      fin.forEach((g, i) => place(g, fx, titleH + i * (NODE + GAP)));
      W = fx + BW + 200; H = titleH + Math.max(2, fin.length) * (NODE + GAP) + 80;
    } else {
      const wb = G.filter(g => g.stage === 'W'), lb = G.filter(g => g.stage === 'L');
      const wcols = Math.max(...wb.map(g => g.col)), lcols = lb.length ? Math.max(...lb.map(g => g.col)) : 0;
      // winner's bracket: first column stacked, later columns centred on the games that feed them
      const colY = {};
      for (let c = 1; c <= wcols; c++) {
        const cg = wb.filter(g => g.col === c).sort((x, y) => (x.o || x.gno) - (y.o || y.gno)); let last = -Infinity;
        cg.forEach((g, i) => {
          const src = [g.a, g.b].filter(s => s[0] === 'W' && pos[+s.slice(1)]).map(s => pos[+s.slice(1)].y);
          let y = src.length === 2 ? (src[0] + src[1]) / 2 : src.length === 1 ? src[0] + NODE * 0.55 : titleH + i * (NODE + GAP);
          if (c > 1 && !src.length) y = (colY[c] ?? titleH) + 0;
          y = Math.max(y, last + NODE + GAP); last = y; colY[c] = y + NODE + GAP;
          place(g, 20 + (c - 1) * CW, y);
        });
      }
      // a column whose games have no fed-in games (byes) should sit between neighbours: re-pack columns top to bottom
      const wbBottom = Math.max(...wb.map(g => pos[g.gno].y)) + NODE;
      const lTop = wbBottom + 70; let lb0 = 1;
      for (let c = 1; c <= lcols; c++) {
        const cg = lb.filter(g => g.col === c).sort((x, y) => (x.o || x.gno) - (y.o || y.gno)); let last = -Infinity;
        cg.forEach((g, i) => {
          const src = [g.a, g.b].filter(s => s[0] === 'W' && byNo[+s.slice(1)] && byNo[+s.slice(1)].stage === 'L' && pos[+s.slice(1)]).map(s => pos[+s.slice(1)].y);
          let y = src.length === 2 ? (src[0] + src[1]) / 2 : src.length === 1 ? src[0] + NODE * 0.55 : lTop + i * (NODE + GAP);
          y = Math.max(y, last + NODE + GAP, lTop); last = y;
          place(g, 20 + (c + lb0 - 1) * CW, y);
        });
      }
      const fin = G.find(g => g.stage === 'F');
      const lastW = byNo[+fin.a.slice(1)], lastL = byNo[+fin.b.slice(1)];
      const fx = 20 + Math.max(wcols, lcols + lb0) * CW + 20;
      const fy = lastW && lastL ? (pos[lastW.gno].y + pos[lastL.gno].y) / 2 : titleH;
      place(fin, fx, fy);
      const pl = G.filter(g => g.stage === 'P');
      const lbBottom = lb.length ? Math.max(...lb.map(g => pos[g.gno].y)) + NODE : lTop;
      const lfy = lastL ? pos[lastL.gno].y + NODE + 50 : 0;
      const py0 = Math.max(fy + NODE + 160, lfy, lTop);
      pl.forEach((g, i) => place(g, fx, py0 + 30 + i * (NODE + GAP)));
      W = fx + BW + 210; H = Math.max(lbBottom, py0 + 30 + pl.length * (NODE + GAP)) + 90;
    }
    W = Math.max(W, 900);
    // lines
    const lines = [];
    const inY = (g, side) => pos[g.gno].y + (side === 'a' ? NH : NH + BH);
    nodes.forEach(g => {
      ['a', 'b'].forEach(sd => {
        const s = g[sd]; if (s[0] !== 'W') return; const src = byNo[+s.slice(1)]; if (!src || !pos[src.gno]) return;
        if (src.stage === 'W' && g.stage === 'F' || src.stage === g.stage || (src.stage === 'L' && g.stage === 'F')) {
          const x1 = pos[src.gno].x + BW, y1 = pos[src.gno].y + NODE / 2, x2 = pos[g.gno].x, y2 = inY(g, sd), mx = x2 - 16;
          lines.push(`M${x1} ${y1}H${mx}V${y2}H${x2}`);
        }
      });
    });
    const nm = id => (id != null ? o.name(id) : '');
    const team = (g, sd) => {
      const s = g[sd], id = sd === 'a' ? g.ta : g.tb, sc = sd === 'a' ? g.sa : g.sb, fin = g.status === 'final';
      const win = fin && sc != null && (sd === 'a' ? g.sa > g.sb : g.sb > g.sa);
      const tag = sideLbl(g, s);
      const label = id != null ? esc(nm(id)) : `<i>${esc(s[0] === 'W' ? 'Winner of Game ' + s.slice(1) : s[0] === 'L' ? 'Loser of Game ' + s.slice(1) : s[0] === 'R' ? ord(+s.slice(1)) + ' in round robin' : slotText(s))}</i>`;
      return `<div class="bt ${sd} ${fin && sc != null && !win ? 'lose' : ''}">${tag ? `<span class="tg ${s[0] === 'S' ? 'sd' : ''}">${esc(tag)}</span>` : ''}<span class="nm">${label}</span>${fin && sc != null ? `<span class="sc">${sc}</span>` : g.status === 'live' && sc != null ? `<span class="sc lv">${sc}</span>` : ''}</div>`;
    };
    const res = (g) => {
      if (!g.place || !g.place.w) return '';
      const fin = g.status === 'final' && g.sa != null; const aw = fin && g.sa > g.sb;
      const w = fin ? nm(aw ? g.ta : g.tb) : '', l = fin ? nm(aw ? g.tb : g.ta) : '';
      const x = pos[g.gno].x + BW + 14, y = pos[g.gno].y;
      let h = '';
      if (g.place.w) h += `<div class="pl" style="left:${x}px;top:${y - 2}px"><b>${esc(w || ' ')}</b><span>${g.place.w === 1 ? 'CHAMPION' : ord(g.place.w) + ' Place'}</span></div>`;
      if (g.place.l) h += `<div class="pl" style="left:${x}px;top:${y + NODE / 2 + 6}px"><b>${esc(l || ' ')}</b><span>${ord(g.place.l)} Place</span></div>`;
      return h;
    };
    const lplace = g => { if (!g.place || g.place.w || !g.place.l) return ''; const fin = g.status === 'final' && g.sa != null; const l = fin ? nm(g.sa > g.sb ? g.tb : g.ta) : ''; return `<span class="lp">${l ? esc(l) + ': ' : 'Loser: '}${ord(g.place.l)} Place</span>`; };
    const box = g => `<div class="bg" style="left:${pos[g.gno].x}px;top:${pos[g.gno].y}px">${team(g, 'a')}<div class="bb${g.status === 'live' ? ' live' : ''}" style="background:${dayCol(g.d)}"><b>Game ${g.gno}${g.time ? ' - ' + esc(t12(g.time)) : ''}</b>${g.court ? `<span>${esc(g.court)}</span>` : g.status === 'live' ? '<span>LIVE</span>' : ''}${lplace(g)}</div>${team(g, 'b')}</div>`;
    let extra = '';
    if (o.fmt === 'de') {
      const wb = G.filter(g => g.stage === 'W'), lb = G.filter(g => g.stage === 'L'), pl = G.filter(g => g.stage === 'P');
      const wy = Math.min(...wb.map(g => pos[g.gno].y)), ly = lb.length ? Math.min(...lb.map(g => pos[g.gno].y)) : 0;
      extra += `<div class="hd" style="left:${20 + CW}px;top:${wy - 34}px">Winner’s Bracket</div>`;
      if (lb.length) extra += `<div class="hd" style="left:${20 + CW}px;top:${ly - 40}px">Loser’s Bracket</div>`;
      if (pl.length) { const px = pos[pl[0].gno].x - 44, py = pos[pl[0].gno].y - 24, ph = pl.length * (NODE + GAP) + 18; extra += `<div class="gbox" style="left:${px}px;top:${py}px;width:${BW + 230}px;height:${ph}px"><span>3-Game Guarantee</span></div>`; }
    } else if (o.rule) {
      extra += `<div class="rule" style="left:20px;top:${H - 70}px">${esc(o.rule)}</div>`;
    }
    const legend = days.map(d => `<span style="background:${dayCol(d)}">${esc(new Date(d + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long' }).toUpperCase())} GAMES</span>`).join('');
    const head = `<div class="tt"><div class="t1">${esc(o.title || '')}</div><div class="t2">NORTHWEST ASSOCIATION OF DEAF BASKETBALL</div>${o.dates ? `<div class="t3">${esc(o.dates)}</div>` : ''}</div>${(o.venue || []).filter(Boolean).length ? `<div class="vn">${o.venue.filter(Boolean).map((v, i) => i ? esc(v) : `<b>${esc(v)}</b>`).join('<br>')}</div>` : ''}`;
    return `<div class="nwbk" style="width:${W}px;height:${H + 40}px">${head}<svg width="${W}" height="${H + 40}" aria-hidden="true"><path d="${lines.join('')}" /></svg>${extra}${nodes.map(box).join('')}${nodes.map(res).join('')}<div class="lg" style="top:${H}px">${legend}</div></div>`;
  }
  const CSS = `.nwbk{position:relative;font-family:Archivo,Inter,Arial,sans-serif;color:#111;background:#fff}
.nwbk svg{position:absolute;left:0;top:0}.nwbk path{fill:none;stroke:#111;stroke-width:2.5}
.nwbk .bg{position:absolute;width:236px}
.nwbk .bt{height:26px;display:flex;align-items:flex-end;gap:6px;border-bottom:2.5px solid #111;font-weight:800;font-size:14.5px;line-height:1.05;padding:0 2px 2px}
.nwbk .bt .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.nwbk .bt .nm i{font-weight:600;font-style:normal;color:#777;font-size:13px}
.nwbk .bt .tg{font-weight:800;color:#111}.nwbk .bt .tg.sd{color:#e2620f}
.nwbk .bt .sc{color:#e03131;font-weight:800}.nwbk .bt .sc.lv{color:#e2620f}
.nwbk .bt.lose .nm{color:#8a8a8a}
.nwbk .bb{height:54px;border-left:2.5px solid #111;border-right:2.5px solid #111;display:grid;place-content:center;text-align:center;font:500 12.5px/1.35 Inter,Arial,sans-serif}
.nwbk .bb b{font-weight:600}.nwbk .bb .lp{font-weight:700;font-size:11.5px;color:#c2410c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:226px}.nwbk .bb.live{outline:3px solid #f2661c}
.nwbk .hd{position:absolute;font-weight:800;font-size:24px;color:#e2620f}
.nwbk .pl{position:absolute;width:190px;text-align:center;font-weight:800;font-size:15px;line-height:1.2}
.nwbk .pl b{display:block;border-bottom:2px solid #111;min-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.nwbk .pl span{display:block;font-size:14px;padding-top:2px}
.nwbk .gbox{position:absolute;border:2.5px solid #111;background:#f6f6f6}.nwbk .gbox span{position:absolute;left:-2px;top:50%;transform:translate(-30%,-50%) rotate(-90deg);font-weight:800;font-size:20px;color:#e2620f;white-space:nowrap}
.nwbk .tt{position:absolute;right:240px;top:8px;text-align:center}.nwbk .t1{font-size:40px;font-weight:800;color:#6b6b6b;letter-spacing:.5px}.nwbk .t2{font-size:19px;font-weight:800;color:#6b6b6b}.nwbk .t3{font-size:24px;font-weight:800;color:#6b6b6b}
.nwbk .vn{position:absolute;right:16px;top:10px;text-align:right;font:500 15px/1.35 Inter,Arial,sans-serif}
.nwbk .lg{position:absolute;left:20px;right:20px;display:flex;gap:8px}.nwbk .lg span{flex:1;font:600 12px Inter,Arial,sans-serif;padding:6px}
.nwbk .rule{position:absolute;right:20px;font:600 15px Inter,Arial,sans-serif;color:#555}`;
  // Build draw() options from an /api/live answer.
  function fromLive(L, y, l, test, name) {
    const b = (L.brackets || []).find(x => x.y === y && x.l === l && !!x.test === !!test); if (!b) return null;
    const games = (L.games || []).filter(g => g.y === y && g.l === l && !!g.test === !!test && g.sl).map(g => ({ id: g.id, gno: +g.g, o: g.bo, a: g.sl[0], b: g.sl[1], stage: g.stage, col: g.col, place: g.place, ta: g.tm[0][0], tb: g.tm[1][0], sa: g.status === 'scheduled' ? null : g.tm[0][1], sb: g.status === 'scheduled' ? null : g.tm[1][1], status: g.status, d: g.d, time: g.time, court: g.court }));
    const ed = l === 'Women' ? +y - 1992 : +y - 1955, info = b.info || {};
    const rule = b.fmt !== 'rr' ? '' : b.seeds.length === 3 ? 'Each team plays the other two twice. The two teams with the most wins (then highest average points per game) play for the championship.' : 'The teams with the most wins (then highest average points per game) play for the championship. The other two teams play for 3rd place.';
    return { games, seeds: b.seeds, fmt: b.fmt, name, title: (test ? 'PRACTICE · ' : '') + ord(ed).toUpperCase() + ' ANNUAL ' + (l === 'Women' ? 'WOMEN' : 'MEN'), dates: info.dates || '', venue: info.venue || [], rule, info };
  }
  // Shrink a drawn bracket to its box's width (never below minK; the box scrolls past that).
  function fit(wrap, minK) {
    const b = wrap && wrap.querySelector('.nwbk'); if (!b) return;
    const W = b.offsetWidth, H = b.offsetHeight, k = Math.max(minK || 0.5, Math.min(1, (wrap.clientWidth - 2) / W));
    b.style.transform = `scale(${k})`; b.style.marginRight = (W * k - W) + 'px'; b.style.marginBottom = (H * k - H) + 'px';
  }
  const api = { generate, randomDraw, slotText, draw, CSS, ord, seedOrder, fromLive, fit };
  if (typeof module !== 'undefined') module.exports = api; else root.NWBracket = api;
})(typeof window !== 'undefined' ? window : globalThis);
