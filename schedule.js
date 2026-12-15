// NWADB schedule helper: puts bracket games into day / time / gym slots.
// Used by the stat keeper (Brackets card → Schedule helper). Pure function, no page access.
(function (root) {
  const toMin = t => { const m = String(t || '').match(/^(\d{1,2}):(\d{2})$/); return m ? +m[1] * 60 + +m[2] : null; };
  const hhmm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');

  // opts: {
  //   brackets: [{l, games:[{gno, a, b, stage, status, d, time, court}]}]   (games of one bracket; a/b are slots S3, W5, L5, R1)
  //   days: [{date:'2027-03-18', start:'17:00', last:'21:00'}]             (first and last game start time each day)
  //   gyms: ['Main Gym', 'Small Gym'], slot: 90 (minutes per game), rest: 60 (minutes a team rests between games)
  //   maxPerDay: 2 (most games a team plays in one day), spread: true (spread games across the days)
  //   finalsLast: true (championship games last on the last day, one at a time in the first gym; men's last)
  // }
  // returns { rows:[{l, gno, date, time, court}], unplaced:[{l, gno}], warn:[text] }
  function plan(o) {
    const slot = Math.max(30, +o.slot || 90), rest = Math.max(0, +o.rest || 0), maxPD = Math.max(1, +o.maxPerDay || 99);
    const gyms = (o.gyms || []).map(s => String(s).trim()).filter(Boolean); if (!gyms.length) gyms.push('Gym');
    const days = (o.days || []).map((d, i) => ({ i, date: d.date, s: toMin(d.start), e: toMin(d.last) })).filter(d => d.date && d.s != null && d.e != null && d.e >= d.s);
    const warn = [];
    if (!days.length) return { rows: [], unplaced: [], warn: ['Add at least one day with a first and last game time.'] };
    // cells: every start time of every day in every gym
    const cells = [];
    days.forEach(d => { for (let t = d.s; t <= d.e; t += slot) gyms.forEach((g, gi) => cells.push({ day: d.i, date: d.date, t, abs: d.i * 1440 + t, gi, game: null })); });
    const dayOfDate = Object.fromEntries(days.map(d => [d.date, d.i]));
    // games
    const G = [];
    (o.brackets || []).forEach((b, bi) => {
      const n = b.games.length;
      b.games.slice().sort((x, y) => +x.gno - +y.gno).forEach((g, k) => G.push({ ...g, l: b.l, bi, prog: (k + 1) / n, key: b.l + '#' + g.gno }));
    });
    const byKey = Object.fromEntries(G.map(g => [g.key, g]));
    // height: the longest chain of games still to come after this one (critical path); long chains go first
    const next = {}; G.forEach(g => [g.a, g.b].forEach(s => { if (s && (s[0] === 'W' || s[0] === 'L')) (next[g.l + '#' + s.slice(1)] = next[g.l + '#' + s.slice(1)] || []).push(g); if (s && s[0] === 'R') G.filter(x => x.bi === g.bi && x.stage === 'R').forEach(x => (next[x.key] = next[x.key] || []).push(g)); }));
    const hgt = g => g.h != null ? g.h : (g.h = 1 + Math.max(0, ...(next[g.key] || []).map(hgt)));
    G.forEach(hgt);
    // round robin: each team plays its rounds in order, so earlier rounds sit further from the championship
    const maxCol = {}; G.filter(g => g.stage === 'R').forEach(g => { maxCol[g.bi] = Math.max(maxCol[g.bi] || 0, g.col || 1); });
    G.filter(g => g.stage === 'R').forEach(g => { g.h += maxCol[g.bi] - (g.col || 1); });
    // games already played (or being played) keep their time
    G.forEach(g => {
      if (g.status && g.status !== 'scheduled') {
        g.fixed = true; const di = dayOfDate[g.d], t = toMin(g.time);
        g.abs = di != null && t != null ? di * 1440 + t : -1e9; g.day = di ?? -1;
        const c = cells.find(c => c.abs === g.abs && gyms[c.gi] === g.court && !c.game); if (c) c.game = g;
      }
    });
    const isFinal = g => o.finalsLast !== false && g.stage === 'F';
    // reserve the last start times of the last day in the first gym for the championships (men's last)
    const finals = G.filter(g => isFinal(g) && !g.fixed).sort((x, y) => (x.l === 'Men') - (y.l === 'Men') || x.bi - y.bi);
    const lastDay = days[days.length - 1].i;
    const resv = cells.filter(c => c.day === lastDay && c.gi === 0 && !c.game).sort((x, y) => x.t - y.t).slice(-finals.length || cells.length);
    if (finals.length) resv.forEach(c => (c.resv = true));
    // deadline: the latest a game can start and still leave rest before each later game, counted back from its championship
    const endAbs = Math.max(...cells.map(c => c.abs));
    const fAt = {}; finals.forEach((g, i) => { if (resv[i]) fAt[g.bi] = resv[i].abs; });
    G.forEach(g => { g.dl = (fAt[g.bi] ?? endAbs) - (g.h - 1) * (slot + rest); });
    // team tracking: seeds by bracket, round-robin ranks wait for every round robin game
    const seedLast = {}, seedDay = {}; // key bi:S3 -> end minute ; bi:S3:day -> games that day
    G.filter(g => g.fixed).forEach(g => [g.a, g.b].forEach(s => { if (s && s[0] === 'S') { const k = g.bi + ':' + s; seedLast[k] = Math.max(seedLast[k] ?? -1e9, g.abs + slot); seedDay[k + ':' + g.day] = (seedDay[k + ':' + g.day] || 0) + 1; } }));
    G.filter(g => g.fixed).forEach(g => { g.cnt = 1; });
    const dep = (g, s) => (s && (s[0] === 'W' || s[0] === 'L')) ? byKey[g.l + '#' + s.slice(1)] : null;
    function ready(g, c) {
      // earliest start and same-day game count for each side
      let cnt = 0;
      for (const s of [g.a, g.b]) {
        if (!s) continue;
        if (s[0] === 'S') {
          const k = g.bi + ':' + s; if ((seedLast[k] ?? -1e9) + rest > c.abs) return null;
          cnt = Math.max(cnt, seedDay[k + ':' + c.day] || 0);
        } else if (s[0] === 'R') {
          const rr = G.filter(x => x.bi === g.bi && x.stage === 'R');
          if (rr.some(x => x.abs == null)) return null;
          if (Math.max(...rr.map(x => x.abs)) + slot + rest > c.abs) return null;
          cnt = Math.max(cnt, ...rr.filter(x => x.day === c.day).map(() => 1), 0);
          const sd = Object.keys(seedDay).filter(k => k.startsWith(g.bi + ':S') && k.endsWith(':' + c.day)).map(k => seedDay[k]);
          cnt = Math.max(cnt, ...sd, 0);
        } else {
          const d = dep(g, s); if (!d) continue;
          if (d.abs == null || d.abs + slot + rest > c.abs) return null;
          if (d.day === c.day) cnt = Math.max(cnt, d.cnt || 1);
        }
      }
      return cnt + 1;
    }
    function place(g, c, cnt) {
      c.game = g; g.abs = c.abs; g.day = c.day; g.cnt = cnt; g.cell = c;
      [g.a, g.b].forEach(s => { if (s && s[0] === 'S') { const k = g.bi + ':' + s; seedLast[k] = c.abs + slot; seedDay[k + ':' + c.day] = (seedDay[k + ':' + c.day] || 0) + 1; } });
    }
    // spread: cap how many non-final games go on each day, in proportion to that day's open cells
    const todo = G.filter(g => !g.fixed && !isFinal(g));
    const open = days.map(d => cells.filter(c => c.day === d.i && !c.game && !c.resv).length), openSum = open.reduce((a, b) => a + b, 0) || 1;
    const cap = days.map((d, k) => o.spread === false || k === days.length - 1 ? Infinity : Math.ceil(todo.length * open[k] / openSum));
    const perDay = {};
    const free = cells.filter(c => !c.game && !c.resv).sort((x, y) => x.abs - y.abs || x.gi - y.gi);
    for (const c of free) {
      if ((perDay[c.day] || 0) >= cap[days.findIndex(d => d.i === c.day)]) continue;
      // pick the ready game furthest behind in its bracket; strict team-per-day limit first
      const cand = todo.filter(g => g.abs == null).map(g => [g, ready(g, c)]).filter(([, n]) => n != null && n <= maxPD).sort((x, y) => x[0].dl - y[0].dl || x[0].prog - y[0].prog || +x[0].gno - +y[0].gno);
      if (!cand.length) continue;
      place(cand[0][0], c, cand[0][1]); perDay[c.day] = (perDay[c.day] || 0) + 1;
    }
    // anything still waiting: try again without the per-day spread cap
    let left = todo.filter(g => g.abs == null);
    if (left.length) for (const c of free.filter(c => !c.game)) {
      const cand = left.filter(g => g.abs == null).map(g => [g, ready(g, c)]).filter(([, n]) => n != null).sort((x, y) => x[1] - y[1] || x[0].dl - y[0].dl || x[0].prog - y[0].prog || +x[0].gno - +y[0].gno);
      if (!cand.length) continue;
      const [g, n] = cand[0]; place(g, c, n);
      if (n > maxPD) warn.push(`${g.l}’s game ${g.gno}: a team plays ${n} games that day.`);
    }
    // championships in the reserved slots
    finals.forEach((g, i) => {
      const c = resv[i]; if (!c) return;
      const n = ready(g, c);
      if (n == null) warn.push(`${g.l}’s championship (game ${g.gno}) comes too soon after the games before it. Add time on the last day.`);
      place(g, c, n || 1);
    });
    G.filter(g => !g.fixed && g.abs == null && isFinal(g)).forEach(g => {
      const c = cells.filter(c => !c.game).sort((x, y) => x.abs - y.abs).find(c => ready(g, c) != null); if (c) place(g, c, ready(g, c));
    });
    const unplaced = G.filter(g => !g.fixed && g.abs == null).map(g => ({ l: g.l, gno: g.gno }));
    if (unplaced.length) warn.unshift(`${unplaced.length} game${unplaced.length > 1 ? 's' : ''} didn’t fit. Add a gym, start earlier, end later or shorten the time per game.`);
    const rows = G.filter(g => !g.fixed && g.cell).map(g => ({ l: g.l, gno: g.gno, date: g.cell.date, time: hhmm(g.cell.t), court: gyms[g.cell.gi], stage: g.stage, a: g.a, b: g.b }))
      .sort((x, y) => x.date.localeCompare(y.date) || x.time.localeCompare(y.time) || gyms.indexOf(x.court) - gyms.indexOf(y.court));
    return { rows, unplaced, warn };
  }
  root.NWSchedule = { plan, toMin, hhmm };
})(typeof window !== 'undefined' ? window : globalThis);
