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
  function draw(o, opt) {
    opt = opt || {};
    const G = o.games.slice().sort((x, y) => x.gno - y.gno), byNo = {}; G.forEach(g => (byNo[g.gno] = g));
    const days = [...new Set(G.map(g => g.d).filter(Boolean))].sort();
    const dayCol = d => (d ? DAYC[days.indexOf(d) % DAYC.length] : '#eeeeee');
    const BW = 270, BH = 66, NH = 50, NODE = BH + NH * 2, CW = 312, GAP = 16, PLW = 210, M = 18;
    const nodes = []; const pos = {};
    const place = (g, x, y) => { pos[g.gno] = { x, y }; nodes.push(g); };
    const sideLbl = s => (s[0] === 'S' ? '#' + s.slice(1) : s[0] === 'L' ? 'L' + s.slice(1) : '');
    const top = 74, secH = 34;
    const IW = 470, IH = 150; let info = null;
    let W = 0, H = 0, gbox = null; const heads = []; let standY = 0, standW = 0, standH = 0, standRows = null;
    if (o.fmt === 'rr') {
      const rr = G.filter(g => g.stage === 'R'), cols = Math.max(...rr.map(g => g.col));
      heads.push([M, top + 4, 'Round robin']);
      rr.forEach(g => { const i = rr.filter(x => x.col === g.col).indexOf(g); place(g, M + (g.col - 1) * CW, top + secH + 4 + i * (NODE + GAP)); });
      const fx = M + cols * CW + 16; const fin = G.filter(g => g.stage !== 'R');
      heads.push([fx, top + 4, 'Finals']);
      fin.forEach((g, i) => place(g, fx, top + secH + 4 + i * (NODE + GAP)));
      W = fx + BW + 14 + PLW + M; info = { x: W + 10, y: top + 8, w: IW, h: IH }; W = info.x + IW + M;
      H = top + secH + 4 + Math.max(...[...rr, ...fin].map(g => pos[g.gno].y - top - secH - 4)) + NODE + 14;
      // round robin standings
      const T = {};
      rr.forEach(g => [[g.ta, g.sa, g.sb], [g.tb, g.sb, g.sa]].forEach(([t, f, a]) => { if (t == null) return; const r = T[t] || (T[t] = { t, w: 0, l: 0, gp: 0, pf: 0, pa: 0 }); if (g.status === 'final' && f != null) { r.gp++; r.pf += f; r.pa += a; if (f > a) r.w++; else r.l++; } }));
      const R = Object.values(T).sort((x, y) => y.w - x.w || (y.gp ? y.pf / y.gp : 0) - (x.gp ? x.pf / x.gp : 0) || (y.pf - y.pa) - (x.pf - x.pa));
      if (R.length) {
        heads.push([M, H + 4, 'Round robin standings']);
        standY = H + secH + 8; standW = W - 2 * M;
        standH = 56 + R.length * 56;
        standRows = R;
        H = standY + standH + 14;
      }
    } else {
      const wb = G.filter(g => g.stage === 'W'), lb = G.filter(g => g.stage === 'L');
      const wcols = Math.max(...wb.map(g => g.col)), lcols = lb.length ? Math.max(...lb.map(g => g.col)) : 0;
      const wTop = top + secH + 4;
      for (let c = 1; c <= wcols; c++) {
        const cg = wb.filter(g => g.col === c).sort((x, y) => (x.o || x.gno) - (y.o || y.gno)); let last = -Infinity;
        cg.forEach((g, i) => {
          const src = [g.a, g.b].filter(s => s[0] === 'W' && pos[+s.slice(1)]).map(s => pos[+s.slice(1)].y);
          let y = src.length === 2 ? (src[0] + src[1]) / 2 : src.length === 1 ? src[0] + NODE * 0.55 : wTop + i * (NODE + GAP);
          y = Math.max(y, last + NODE + GAP, wTop); last = y;
          place(g, M + (c - 1) * CW, y);
        });
      }
      heads.push([M, top + 4, 'Winner’s bracket']);
      const wbBottom = Math.max(...wb.map(g => pos[g.gno].y)) + NODE;
      const lTop = wbBottom + secH + 14;
      if (lb.length) heads.push([M + CW, wbBottom + 10, 'Loser’s bracket']);
      for (let c = 1; c <= lcols; c++) {
        const cg = lb.filter(g => g.col === c).sort((x, y) => (x.o || x.gno) - (y.o || y.gno)); let last = -Infinity;
        cg.forEach((g, i) => {
          const src = [g.a, g.b].filter(s => s[0] === 'W' && byNo[+s.slice(1)] && byNo[+s.slice(1)].stage === 'L' && pos[+s.slice(1)]).map(s => pos[+s.slice(1)].y);
          let y = src.length === 2 ? (src[0] + src[1]) / 2 : src.length === 1 ? src[0] + NODE * 0.55 : lTop + i * (NODE + GAP);
          y = Math.max(y, last + NODE + GAP, lTop); last = y;
          place(g, M + c * CW, y);
        });
      }
      const fin = G.find(g => g.stage === 'F');
      const lastW = byNo[+fin.a.slice(1)], lastL = byNo[+fin.b.slice(1)];
      const fx = M + Math.max(wcols, lcols + 1) * CW + 6;
      const fy = lastW && lastL ? (pos[lastW.gno].y + pos[lastL.gno].y) / 2 : wTop;
      place(fin, fx, fy);
      W = fx + BW + 14 + PLW + M;
      H = Math.max(...nodes.map(g => pos[g.gno].y)) + NODE + 10;
      info = { x: W - IW - M, y: top + 8, w: IW, h: IH };
      {
        const occ0 = nodes.map(g => [pos[g.gno].x - 6, pos[g.gno].y - 6, BW + 12, NODE + 12]).concat([[fx + BW, fy - 6, 14 + PLW + 6, NODE + 12]]);
        nodes.forEach(g => ['a', 'b'].forEach(sd => { const sx = g[sd]; if (sx[0] !== 'W') return; const src = byNo[+sx.slice(1)]; if (!src || !pos[src.gno]) return;
          const x1 = pos[src.gno].x + BW, y1 = pos[src.gno].y + NODE / 2, x2 = pos[g.gno].x, y2 = pos[g.gno].y + (sd === 'a' ? NH : NH + BH), mx = x2 - 12;
          occ0.push([x1, y1 - 4, mx - x1, 8], [mx - 4, Math.min(y1, y2), 8, Math.abs(y2 - y1)]); }));
        if (occ0.some(([a, b, w, h]) => info.x < a + w && info.x + IW > a && info.y < b + h && info.y + IH > b)) { info.x = W; W += IW + M; }
      }
      // 3-game guarantee games: put the box in the first empty spot (fewest extra pixels), checking games, place labels and lines
      const pl = G.filter(g => g.stage === 'P');
      if (pl.length) {
        const bw = 44 + BW + 14 + PLW, bh = pl.length * (NODE + GAP) + 12;
        const occ = nodes.map(g => [pos[g.gno].x - 6, pos[g.gno].y - 6, BW + 12, NODE + 12]);
        occ.push([fx + BW, fy - 6, 14 + PLW + 6, NODE + 12]);
        nodes.forEach(g => ['a', 'b'].forEach(sd => { const sx = g[sd]; if (sx[0] !== 'W') return; const src = byNo[+sx.slice(1)]; if (!src || !pos[src.gno]) return;
          const x1 = pos[src.gno].x + BW, y1 = pos[src.gno].y + NODE / 2, x2 = pos[g.gno].x, y2 = pos[g.gno].y + (sd === 'a' ? NH : NH + BH), mx = x2 - 12;
          occ.push([x1, y1 - 4, mx - x1, 8], [mx - 4, Math.min(y1, y2), 8, Math.abs(y2 - y1)], [mx, y2 - 4, x2 - mx, 8]); }));
        heads.forEach(([x, y]) => occ.push([x, y, 200, secH]));
        if (info) occ.push([info.x - 10, info.y - 10, info.w + 20, info.h + 20]);
        const hit = (x, y) => occ.some(([a, b, w, h]) => x < a + w && x + bw > a && y < b + h && y + bh > b);
        let best = null;
        for (let x = M; x <= W; x += 20) for (let y = top + 4; y <= H + 10; y += 10) {
          if (hit(x, y)) continue;
          const area = Math.max(W, x + bw + M) * Math.max(H, y + bh + 10);
          if (!best || area < best.area - 1 || (area <= best.area + 1 && y < best.y)) best = { x, y, area };
          break;
        }
        gbox = { x: best.x, y: best.y, w: bw, h: bh };
        pl.forEach((g, i) => place(g, best.x + 44, best.y + 8 + i * (NODE + GAP)));
        W = Math.max(W, best.x + bw + M); H = Math.max(H, best.y + bh + 10);
      }
    }
    // Stretch the bracket down so it fills a landscape page instead of leaving the bottom blank.
    const aspect = opt.aspect || 1.32;
    const f = Math.max(1, Math.min(o.fmt === 'rr' ? 1.6 : 2.4, (W / aspect - top) / Math.max(1, H - top)));
    if (f > 1) {
      const sy = y => top + (y - top) * f;
      const gy0 = gbox ? gbox.y : 0;
      nodes.forEach(g => { if (g.stage === 'P' && gbox) pos[g.gno].y = sy(gy0) + (pos[g.gno].y - gy0); else pos[g.gno].y = sy(pos[g.gno].y); });
      if (gbox) gbox.y = sy(gy0);
      heads.forEach(h => { h[1] = sy(h[1]); });
      if (standRows) standY = sy(standY);
      H = Math.max(top + (H - top) * f, gbox ? gbox.y + gbox.h + 10 : 0, standRows ? standY + standH + 14 : 0);
    }
    // lines
    const lines = [];
    nodes.forEach(g => {
      ['a', 'b'].forEach(sd => {
        const s = g[sd]; if (s[0] !== 'W') return; const src = byNo[+s.slice(1)]; if (!src || !pos[src.gno]) return;
        if (src.stage === g.stage || g.stage === 'F') {
          const x1 = pos[src.gno].x + BW, y1 = pos[src.gno].y + NODE / 2, x2 = pos[g.gno].x, y2 = pos[g.gno].y + (sd === 'a' ? NH : NH + BH), mx = x2 - 12;
          lines.push(`M${x1} ${y1}H${mx}V${y2}H${x2}`);
        }
      });
    });
    const nm = id => (id != null ? o.name(id) : '');
    const team = (g, sd) => {
      const s = g[sd], id = sd === 'a' ? g.ta : g.tb, sc = sd === 'a' ? g.sa : g.sb, fin = g.status === 'final';
      const win = fin && sc != null && (sd === 'a' ? g.sa > g.sb : g.sb > g.sa);
      const tag = sideLbl(s);
      const label = id != null ? esc(nm(id)) : `<i>${esc(s[0] === 'W' ? 'Winner of G' + s.slice(1) : s[0] === 'L' ? 'Loser of G' + s.slice(1) : s[0] === 'R' ? ord(+s.slice(1)) + ' in round robin' : slotText(s))}</i>`;
      return `<div class="bt ${sd} ${fin && sc != null && !win ? 'lose' : ''}">${tag ? `<span class="tg ${s[0] === 'S' ? 'sd' : ''}">${esc(tag)}</span>` : ''}<span class="nm">${label}</span>${sc != null && (fin || g.status === 'live') ? `<span class="sc${fin ? '' : ' lv'}">${sc}</span>` : ''}</div>`;
    };
    const res = g => {
      if (!g.place || !g.place.w) return '';
      const fin = g.status === 'final' && g.sa != null; const aw = fin && g.sa > g.sb;
      const w = fin ? nm(aw ? g.ta : g.tb) : '', l = fin ? nm(aw ? g.tb : g.ta) : '';
      const x = pos[g.gno].x + BW + 12, y = pos[g.gno].y;
      return `<div class="pl" style="left:${x}px;top:${y + 2}px"><b>${esc(w || ' ')}</b><span>${g.place.w === 1 ? 'Champion' : ord(g.place.w) + ' place'}</span></div>` +
        (g.place.l ? `<div class="pl" style="left:${x}px;top:${y + NODE / 2 + 2}px"><b>${esc(l || ' ')}</b><span>${ord(g.place.l)} place</span></div>` : '');
    };
    const lplace = g => { if (!g.place || g.place.w || !g.place.l) return ''; const fin = g.status === 'final' && g.sa != null; const l = fin ? nm(g.sa > g.sb ? g.tb : g.ta) : ''; return `<span class="lp">${l ? esc(l) + ': ' : 'Loser: '}${ord(g.place.l)} place</span>`; };
    const box = g => `<div class="bg" style="left:${pos[g.gno].x}px;top:${pos[g.gno].y}px">${team(g, 'a')}<div class="bb${g.status === 'live' ? ' live' : ''}" style="background:${dayCol(g.d)}"><b>Game ${g.gno}${g.time ? ' · ' + esc(t12(g.time)) : ''}${g.status === 'live' ? ' · LIVE' : ''}</b>${g.court ? `<span class="ct">${esc(g.court)}</span>` : ''}${lplace(g)}</div>${team(g, 'b')}</div>`;
    let extra = heads.map(([x, y, t]) => `<div class="hd" style="left:${x}px;top:${y}px">${esc(t)}</div>`).join('');
    if (gbox) extra += `<div class="gbox" style="left:${gbox.x}px;top:${gbox.y}px;width:${gbox.w}px;height:${gbox.h}px"><span>3-game guarantee</span></div>`;
    if (standRows) {
      const avg = r => (r.gp ? (r.pf / r.gp).toFixed(1) : '–');
      extra += `<table class="st" style="left:${M}px;top:${standY}px;width:${standW}px"><thead><tr><th></th><th>Team</th><th>W</th><th>L</th><th>Pts for</th><th>Pts against</th><th>Avg pts</th></tr></thead><tbody>${standRows.map((r, i) => `<tr><td>${ord(i + 1)}</td><td>${esc(nm(r.t))}</td><td>${r.w}</td><td>${r.l}</td><td>${r.pf}</td><td>${r.pa}</td><td>${avg(r)}</td></tr>`).join('')}</tbody></table>`;
    }
    if (o.fmt === 'rr' && o.rule) { const ry = standRows ? standY + standH + 12 : H; extra += `<div class="rule" style="left:${M}px;top:${ry}px">${esc(o.rule)}</div>`; H = Math.max(H, ry + 34); }
    W = Math.max(W, 700);
    const logo = opt.logo || '/logo.png';
    const wmW = Math.min(W * 0.42, (H - top) * 1.25);
    extra = `<img class="wm" src="${esc(logo)}" alt="" style="left:${(W - wmW) / 2}px;top:${top + (H - top - wmW * 0.655) / 2}px;width:${wmW}px">` + extra;
    if (info) extra += `<div class="info" style="left:${info.x}px;top:${info.y}px;width:${info.w}px;height:${info.h}px"><div class="lgo"><img src="${esc(logo)}" alt="NWADB"></div><div class="itx"><b>${esc(o.edition || o.title || '')}</b>${o.dates ? `<span class="dt">${esc(o.dates)}</span>` : ''}${(o.venue || []).filter(Boolean).map(v => `<span>${esc(v)}</span>`).join('')}</div></div>`;
    const legend = days.map(d => `<span style="background:${dayCol(d)}">${esc(new Date(d + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long' }))}</span>`).join('');
    const sub = esc('Northwest Association of Deaf Basketball');
    const head = `<div class="tt"><b>${esc(o.title || '')}</b><span>${sub}</span><em>${legend}</em></div>`;
    return `<div class="nwbk" style="width:${W}px;height:${H}px">${head}<svg width="${W}" height="${H}" aria-hidden="true"><path d="${lines.join('')}" /></svg>${extra}${nodes.map(box).join('')}${nodes.map(res).join('')}</div>`;
  }
  const CSS = `.nwbk{position:relative;font-family:Archivo,Inter,Arial,sans-serif;color:#111;background:#fff}
.nwbk svg{position:absolute;left:0;top:0}.nwbk path{fill:none;stroke:#111;stroke-width:3}
.nwbk .bg{position:absolute;width:270px}
.nwbk .bt{height:50px;display:flex;align-items:flex-end;gap:6px;border-bottom:3px solid #111;font-weight:800;font-size:22px;line-height:1;padding:0 3px 4px}
.nwbk .bt .nm{flex:1;min-width:0;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}.nwbk .bt .nm i{font-weight:700;font-style:normal;color:#6f6f6f;font-size:19px}
.nwbk .bt .tg{font-weight:800;color:#111;font-size:20px}.nwbk .bt .tg.sd{color:#e2620f}
.nwbk .bt .sc{color:#e03131;font-weight:800;font-size:25px}.nwbk .bt .sc.lv{color:#e2620f}
.nwbk .bt.lose .nm{color:#8a8a8a}
.nwbk .bb{height:66px;border-left:3px solid #111;border-right:3px solid #111;display:grid;place-content:center;text-align:center;font:600 17px/1.25 Inter,Arial,sans-serif;padding:0 6px}
.nwbk .bb .ct{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:256px}.nwbk .bb b{font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:256px}.nwbk .bb .lp{font-weight:800;font-size:15px;color:#c2410c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:256px}.nwbk .bb.live{outline:5px solid #f2661c}
.nwbk .hd{position:absolute;font-weight:800;font-size:26px;color:#e2620f;text-transform:uppercase;letter-spacing:.03em}
.nwbk .pl{position:absolute;width:210px;text-align:center;font-weight:800;font-size:22px;line-height:1.05}
.nwbk .pl b{display:block;border-bottom:3px solid #111;min-height:26px;padding-bottom:2px}.nwbk .pl span{display:block;font-size:18px;padding-top:3px}
.nwbk .gbox{position:absolute;border:3px solid #111;background:#f6f6f6}.nwbk .gbox span{position:absolute;left:16px;top:50%;transform:translate(-50%,-50%) rotate(-90deg);font-weight:800;font-size:20px;color:#e2620f;white-space:nowrap;text-transform:uppercase;letter-spacing:.04em}
.nwbk .tt{position:absolute;left:0;right:0;top:0;height:60px;background:#111;color:#fff;display:flex;align-items:center;gap:18px;padding:0 20px;font:600 19px Inter,Arial,sans-serif;white-space:nowrap;overflow:hidden}
.nwbk .tt b{font:800 32px Archivo,Inter,Arial,sans-serif;color:#f2661c}.nwbk .tt span{flex:1;white-space:normal;line-height:1.15;overflow:hidden;max-height:46px}
.nwbk .tt em{font-style:normal;display:flex;gap:8px}.nwbk .tt em span{flex:none;color:#111;font:800 17px Inter,Arial,sans-serif;padding:6px 14px;border-radius:6px}
.nwbk .st{position:absolute;border-collapse:collapse;font:600 24px Inter,Arial,sans-serif}.nwbk .st th{font-size:18px;color:#555;text-align:right;padding:10px 16px;border-bottom:3px solid #111}.nwbk .st td{padding:11px 16px;text-align:right;border-bottom:1px solid #ddd}.nwbk .st td:nth-child(2),.nwbk .st th:nth-child(2){text-align:left;font-weight:800}.nwbk .st td:first-child{color:#e2620f;font-weight:800;text-align:left}
.nwbk .wm{position:absolute;opacity:.07;pointer-events:none}
.nwbk svg,.nwbk .bg,.nwbk .pl,.nwbk .hd,.nwbk .gbox,.nwbk .st,.nwbk .info{z-index:1}
.nwbk .info{position:absolute;display:flex;gap:16px;align-items:center;background:#fff;border:3px solid #111;border-radius:14px;padding:12px 16px;box-sizing:border-box}
.nwbk .info .lgo{flex:none;width:150px;height:118px;background:#111;border-radius:10px;display:grid;place-items:center}.nwbk .info .lgo img{width:136px}
.nwbk .info .itx{display:flex;flex-direction:column;gap:3px;min-width:0}.nwbk .info b{font:800 24px/1.1 Archivo,Inter,Arial,sans-serif;color:#e2620f}.nwbk .info span{font:600 18px/1.2 Inter,Arial,sans-serif}.nwbk .info .dt{font-weight:800;font-size:20px}
.nwbk .rule{position:absolute;font:600 19px Inter,Arial,sans-serif;color:#555}`;
  // Build draw() options from an /api/live answer.
  function fromLive(L, y, l, test, name) {
    const b = (L.brackets || []).find(x => x.y === y && x.l === l && !!x.test === !!test); if (!b) return null;
    const games = (L.games || []).filter(g => g.y === y && g.l === l && !!g.test === !!test && g.sl).map(g => ({ id: g.id, gno: +g.g, o: g.bo, a: g.sl[0], b: g.sl[1], stage: g.stage, col: g.col, place: g.place, ta: g.tm[0][0], tb: g.tm[1][0], sa: g.status === 'scheduled' ? null : g.tm[0][1], sb: g.status === 'scheduled' ? null : g.tm[1][1], status: g.status, d: g.d, time: g.time, court: g.court }));
    const ed = l === 'Women' ? +y - 1992 : +y - 1955, info = b.info || {};
    const rule = b.fmt !== 'rr' ? '' : b.seeds.length === 3 ? 'Each team plays the other two twice. The two teams with the most wins (then highest average points per game) play for the championship.' : 'The teams with the most wins (then highest average points per game) play for the championship. The other two teams play for 3rd place.';
    return { games, seeds: b.seeds, fmt: b.fmt, name, title: (test ? 'PRACTICE · ' : '') + ord(ed).toUpperCase() + ' ANNUAL ' + (l === 'Women' ? 'WOMEN' : 'MEN'), edition: ord(ed) + ' Annual ' + (l === 'Women' ? 'Women’s' : 'Men’s') + ' Tournament', dates: info.dates || '', venue: info.venue || [], rule, info };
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
