// NWADB live stats API (Cloudflare Pages Functions + D1, binding name: DB)
// Reads are public. Writes need header x-pin matching the STAT_PIN environment variable.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS players (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS rosters (year TEXT, league TEXT, team_id INTEGER, team_name TEXT, players TEXT, nums TEXT, coach TEXT, PRIMARY KEY (year, league, team_id))`,
  `CREATE TABLE IF NOT EXISTS games (id INTEGER PRIMARY KEY AUTOINCREMENT, year TEXT, league TEXT, gno TEXT, label TEXT, date TEXT, team_a INTEGER, team_b INTEGER, status TEXT DEFAULT 'scheduled', test INTEGER DEFAULT 0, off_a INTEGER, off_b INTEGER, updated INTEGER, period TEXT DEFAULT '1', tos INTEGER DEFAULT 4, half_a INTEGER, half_b INTEGER, time TEXT)`,
  `CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, game_id INTEGER, team TEXT, pid INTEGER, stat TEXT, half TEXT, ts INTEGER, cid TEXT UNIQUE, del INTEGER DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS ev_game ON events (game_id)`,
  // League mode: a league's games and rosters are stored with year = 'L' + league id and never appear on nwadb.org
  `CREATE TABLE IF NOT EXISTS leagues (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, season TEXT, fmt TEXT DEFAULT 'h', tos INTEGER DEFAULT 4, carry INTEGER DEFAULT 3, created INTEGER)`
];
const isLg = y => /^L\d+$/.test(String(y || ''));
async function leagueRow(db, y) { return isLg(y) ? db.prepare('SELECT * FROM leagues WHERE id = ?').bind(+String(y).slice(1)).first() : null; }
const num0 = (v, d) => v != null && v !== '' && Number.isFinite(+v) ? Math.max(0, +v) : d;
const NEW_ID_BASE = 900000;
const STATS = ['m2', 'x2', 'm3', 'x3', 'mf', 'xf', 'or', 'dr', 'as', 'st', 'bl', 'to', 'pf', 'tf', 'tm', 'bt'];
const TEAM_STATS = ['tm', 'bt']; // timeout, bench/coach technical (pid 0)
let ready = false;

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const err = (m, s = 400) => json({ error: m }, s);

async function init(db) {
  if (ready) return;
  await db.batch(SCHEMA.map(q => db.prepare(q)));
  for (const c of ['fmt TEXT', 'checks TEXT', 'carry INTEGER DEFAULT 3', 'fb_post TEXT']) {
    try { await db.prepare('ALTER TABLE games ADD COLUMN ' + c).run(); } catch (e) { /* already there */ }
  }
  ready = true;
}

async function nextId(db, table) {
  const r = await db.prepare(`SELECT MAX(id) AS m FROM ${table}`).first();
  return Math.max(NEW_ID_BASE, (r && r.m) || 0) + 1;
}

function boxFrom(events, g) {
  const L = {};
  const team = { A: { tm: 0, bt: 0 }, B: { tm: 0, bt: 0 } };
  for (const e of events) {
    if (TEAM_STATS.includes(e.stat)) { team[e.team][e.stat]++; continue; }
    const tid = e.team === 'A' ? g.team_a : g.team_b;
    const o = L[e.pid] || (L[e.pid] = { tid, ...Object.fromEntries(STATS.map(s => [s, 0])) });
    if (o[e.stat] != null) o[e.stat]++;
  }
  const box = [], ext = {};
  for (const [pid, o] of Object.entries(L)) {
    const pts = o.m2 * 2 + o.m3 * 3 + o.mf;
    box.push([+pid, o.tid, pts, o.or + o.dr, o.as, o.st, o.bl, o.m3, o.mf, o.mf + o.xf, 0]);
    ext[pid] = { or: o.or, dr: o.dr, to: o.to, pf: o.pf, tf: o.tf, fgm: o.m2 + o.m3, fga: o.m2 + o.x2 + o.m3 + o.x3, tpa: o.m3 + o.x3 };
  }
  const score = t => box.filter(r => r[1] === t).reduce((s, r) => s + r[2], 0);
  return { box, ext, team, sa: score(g.team_a), sb: score(g.team_b) };
}

async function gameOut(db, g, withEvents) {
  const ev = (await db.prepare('SELECT id, team, pid, stat, half, ts, cid FROM events WHERE game_id = ? AND del = 0 ORDER BY id').bind(g.id).all()).results;
  const b = boxFrom(ev, g);
  const o = { id: g.id, y: g.year, l: g.league, g: g.gno, lbl: g.label, d: g.date, status: g.status, test: !!g.test,
    tm: [[g.team_a, b.sa], [g.team_b, b.sb]], box: b.box, ext: b.ext, team: b.team, off: [g.off_a, g.off_b], half: [g.half_a, g.half_b], period: g.period || (g.fmt === 'q' ? 'Q1' : '1'), fmt: g.fmt || (g.league === 'Women' ? 'q' : 'h'), tos: g.tos ?? 4, carry: g.carry ?? 3, checks: JSON.parse(g.checks || '{}'), time: g.time, updated: g.updated, fb: g.fb_post || null };
  if (withEvents) o.events = ev;
  return o;
}

async function rosterFor(db, year, league, tid) {
  const r = await db.prepare('SELECT * FROM rosters WHERE year = ? AND league = ? AND team_id = ?').bind(year, league, tid).first();
  return r ? { t: r.team_id, name: r.team_name, pl: JSON.parse(r.players || '[]'), nums: JSON.parse(r.nums || '{}'), c: r.coach ? [r.coach] : [] } : null;
}

export async function onRequest(ctx) {
  const { request, env, params } = ctx;
  if (!env.DB) return err('The stats database is not connected yet.', 503);
  const db = env.DB;
  await init(db);
  const path = (params.path || []).join('/');
  const url = new URL(request.url);
  const m = request.method;
  const write = m !== 'GET';
  if (write) {
    if (!env.STAT_PIN) return err('No stat-keeper PIN has been set up yet.', 503);
    if (request.headers.get('x-pin') !== String(env.STAT_PIN)) return err('Wrong PIN.', 401);
  }
  const body = write ? await request.json().catch(() => ({})) : {};
  const now = Date.now();
  try {
    // ---------- reads ----------
    if (m === 'GET' && path === 'live') {
      const test = url.searchParams.get('test') === '1';
      const year = url.searchParams.get('year');
      let q = 'SELECT * FROM games WHERE test = ?';const a = [test ? 1 : 0];
      if (year) { q += ' AND year = ?'; a.push(year); } else q += " AND year NOT LIKE 'L%' AND year <> 'TEST'";
      const games = (await db.prepare(q + ' ORDER BY date, id').bind(...a).all()).results;
      const out = [];
      for (const g of games) out.push(await gameOut(db, g, false));
      const teams = Object.fromEntries((await db.prepare('SELECT id, name FROM teams').all()).results.map(r => [r.id, r.name]));
      const players = Object.fromEntries((await db.prepare('SELECT id, name FROM players').all()).results.map(r => [r.id, r.name]));
      let rq = 'SELECT * FROM rosters';const ra = [];
      if (year) { rq += ' WHERE year = ?'; ra.push(year); } else rq += " WHERE year NOT LIKE 'L%' AND year <> 'TEST'";
      const rosters = (await db.prepare(rq).bind(...ra).all()).results.map(r => ({ y: r.year, l: r.league, t: r.team_id, name: r.team_name, pl: JSON.parse(r.players || '[]'), nums: JSON.parse(r.nums || '{}'), c: r.coach ? [r.coach] : [] }));
      return json({ games: out, teams, players, rosters });
    }
    if (m === 'GET' && path === 'leagues') {
      const r = (await db.prepare("SELECT l.*, (SELECT COUNT(*) FROM games g WHERE g.year = 'L' || l.id) AS games FROM leagues l ORDER BY l.id DESC").all()).results;
      return json({ leagues: r.map(x => ({ id: x.id, key: 'L' + x.id, name: x.name, season: x.season || '', fmt: x.fmt || 'h', tos: x.tos ?? 4, carry: x.carry ?? 3, games: x.games })) });
    }
    if (m === 'GET' && path === 'fb/status') return json({ connected: !!(env.FB_PAGE_ID && env.FB_PAGE_TOKEN) });
    let mm;
    if (m === 'GET' && (mm = path.match(/^game\/(\d+)$/))) {
      const g = await db.prepare('SELECT * FROM games WHERE id = ?').bind(+mm[1]).first();
      if (!g) return err('Game not found.', 404);
      const o = await gameOut(db, g, true);
      o.rosters = { A: await rosterFor(db, g.year, g.league, g.team_a), B: await rosterFor(db, g.year, g.league, g.team_b) };
      return json(o);
    }
    // ---------- writes ----------
    if (m === 'POST' && path === 'check') return json({ ok: true });
    if (m === 'POST' && path === 'leagues') {
      const name = String(body.name || '').trim().slice(0, 80);
      if (!name) return err('Give the league a name.');
      const fmt = body.fmt === 'q' ? 'q' : 'h';
      const r = await db.prepare('INSERT INTO leagues (name, season, fmt, tos, carry, created) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(name, String(body.season || '').trim().slice(0, 40) || null, fmt, num0(body.tos, 4), num0(body.carry, 3), now).run();
      return json({ ok: true, id: r.meta.last_row_id, key: 'L' + r.meta.last_row_id });
    }
    if ((mm = path.match(/^league\/(\d+)\/(settings|delete)$/))) {
      const lg = await db.prepare('SELECT * FROM leagues WHERE id = ?').bind(+mm[1]).first();
      if (!lg) return err('League not found.', 404);
      const key = 'L' + lg.id;
      if (mm[2] === 'settings') {
        const name = String(body.name ?? lg.name).trim().slice(0, 80);
        if (!name) return err('Give the league a name.');
        await db.prepare('UPDATE leagues SET name = ?, season = ?, tos = ?, carry = ? WHERE id = ?')
          .bind(name, body.season != null ? (String(body.season).trim().slice(0, 40) || null) : lg.season, num0(body.tos, lg.tos ?? 4), num0(body.carry, lg.carry ?? 3), lg.id).run();
        return json({ ok: true });
      }
      const n = await db.prepare('SELECT COUNT(*) AS n FROM games WHERE year = ?').bind(key).first();
      if (n.n) return err('Only a league with no games can be deleted. Delete its games first.', 409);
      await db.batch([db.prepare('DELETE FROM rosters WHERE year = ?').bind(key), db.prepare('DELETE FROM leagues WHERE id = ?').bind(lg.id)]);
      return json({ ok: true });
    }
    // AI game recap for the Facebook caption. Needs the ANTHROPIC_API_KEY secret; without it the page writes its own recap.
    if (m === 'POST' && path === 'recap') {
      if (!env.ANTHROPIC_API_KEY) return json({ text: null });
      const facts = JSON.stringify(body.facts || {}).slice(0, 12000);
      const r = await fetch((env.ANTHROPIC_API_URL || 'https://api.anthropic.com') + '/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: env.RECAP_MODEL || 'claude-haiku-5-5', max_tokens: 400,
          system: 'You write short game recaps for the Facebook Page of the Northwest Association of Deaf Basketball (NWADB). Write 2 to 4 sentences, under 80 words, in an upbeat sports-recap voice like GameChanger. Lead with the result, then the story of the game (comebacks, runs, lead changes, a period that decided it), then the standout players with their numbers. Use only the facts given: never invent plays, times, quotes, nicknames or stats, and never guess at anything the facts do not show. No hashtags, no emojis, no score line at the top (the post already has one). Reply with the recap text only.',
          messages: [{ role: 'user', content: 'Game facts (JSON):\n' + facts }]
        })
      }).catch(() => null);
      const j = r ? await r.json().catch(() => ({})) : {};
      const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
      return json({ text: r && r.ok && text ? text : null });
    }
    // Test games (made-up teams from the stat keeper's "Start test game") are stored with year = 'TEST'
    if (m === 'POST' && path === 'test/clear') {
      const R = (await db.prepare("SELECT team_id, players FROM rosters WHERE year = 'TEST'").all()).results;
      const tids = R.map(r => r.team_id), pids = R.flatMap(r => JSON.parse(r.players || '[]')).filter(p => p >= NEW_ID_BASE);
      const st = [db.prepare("DELETE FROM events WHERE game_id IN (SELECT id FROM games WHERE year = 'TEST')"), db.prepare("DELETE FROM games WHERE year = 'TEST'"), db.prepare("DELETE FROM rosters WHERE year = 'TEST'")];
      for (const t of tids) st.push(db.prepare("DELETE FROM teams WHERE id = ? AND NOT EXISTS (SELECT 1 FROM rosters WHERE team_id = ? AND year <> 'TEST')").bind(t, t));
      for (const p of pids) st.push(db.prepare('DELETE FROM players WHERE id = ?').bind(p));
      await db.batch(st);
      return json({ ok: true, teams: tids.length });
    }
    // Any write that names a league year must point at a league that exists
    const LG = isLg(body.year) ? await leagueRow(db, body.year) : null;
    if (isLg(body.year) && !LG) return err('League not found.', 404);
    if (m === 'POST' && path === 'roster') {
      // body: {year, league, team_id?, team_name, coach, players:[[pid|null, name, num?]]}
      const { year, league, team_name, coach } = body;
      if (!year || !league || !team_name || !Array.isArray(body.players)) return err('Missing roster details.');
      let tid = body.team_id;
      const stmts = [];
      if (!tid) { tid = await nextId(db, 'teams'); }
      stmts.push(db.prepare('INSERT OR REPLACE INTO teams (id, name) VALUES (?, ?)').bind(tid, team_name));
      let pidNext = await nextId(db, 'players');
      const pl = [], nums = {};
      for (const [pid0, name, num] of body.players) {
        if (!name) continue;
        let pid = pid0;
        if (!pid) { pid = pidNext++; }
        stmts.push(db.prepare('INSERT OR REPLACE INTO players (id, name) VALUES (?, ?)').bind(pid, String(name).trim()));
        pl.push(pid);
        if (num !== undefined && num !== null && num !== '') nums[pid] = String(num);
      }
      stmts.push(db.prepare('INSERT OR REPLACE INTO rosters (year, league, team_id, team_name, players, nums, coach) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(String(year), league, tid, team_name, JSON.stringify(pl), JSON.stringify(nums), coach || null));
      await db.batch(stmts);
      return json({ ok: true, team_id: tid, players: pl });
    }
    if (m === 'POST' && path === 'games') {
      const { year, league, gno, label, date, time, team_a, team_b, test, tos, fmt } = body;
      if (!year || !league || !team_a || !team_b) return err('Missing game details.');
      const f = fmt === 'q' || fmt === 'h' ? fmt : LG ? (LG.fmt || 'h') : (league === 'Women' ? 'q' : 'h');
      const r = await db.prepare('INSERT INTO games (year, league, gno, label, date, time, team_a, team_b, status, test, tos, carry, fmt, period, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(String(year), league, gno ? String(gno) : null, label || null, date || null, time || null, team_a, team_b, 'scheduled', String(year) === 'TEST' ? 1 : test && !LG ? 1 : 0, num0(tos, LG ? LG.tos ?? 4 : 4), LG ? LG.carry ?? 3 : 3, f, f === 'q' ? 'Q1' : '1', now).run();
      return json({ ok: true, id: r.meta.last_row_id });
    }
    if (m === 'POST' && path === 'schedule') {
      // body: {year, test, games:[{league, gno, label, date, time, team_a, team_b, tos}]}
      const L = (body.games || []).filter(x => x && x.league && x.team_a && x.team_b);
      if (!L.length) return err('No games to add.');
      await db.batch(L.map(x => { const f = LG ? (LG.fmt || 'h') : x.league === 'Women' ? 'q' : 'h'; return db.prepare('INSERT INTO games (year, league, gno, label, date, time, team_a, team_b, status, test, tos, carry, fmt, period, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(String(body.year), x.league, x.gno ? String(x.gno) : null, x.label || null, x.date || null, x.time || null, +x.team_a, +x.team_b, 'scheduled', body.test && !LG ? 1 : 0, num0(x.tos, LG ? LG.tos ?? 4 : 4), LG ? LG.carry ?? 3 : 3, f, f === 'q' ? 'Q1' : '1', now); }));
      return json({ ok: true, added: L.length });
    }
    if ((mm = path.match(/^game\/(\d+)\/(events|undo|nums|final|reopen|delete|period|settings|facebook)$/))) {
      const id = +mm[1], act = mm[2];
      const g = await db.prepare('SELECT * FROM games WHERE id = ?').bind(id).first();
      if (!g) return err('Game not found.', 404);
      if (act === 'events') {
        if (g.status === 'final') return err('This game has already been submitted. Reopen it to make changes.', 409);
        const evs = (body.events || []).filter(e => e && e.cid && STATS.includes(e.stat) && (e.team === 'A' || e.team === 'B') && (TEAM_STATS.includes(e.stat) || +e.pid > 0));
        if (evs.length) await db.batch(evs.map(e => db.prepare('INSERT OR IGNORE INTO events (game_id, team, pid, stat, half, ts, cid) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .bind(id, e.team, +e.pid, e.stat, String(e.half || '1'), +e.ts || now, String(e.cid))));
        await db.prepare("UPDATE games SET status = CASE WHEN status = 'scheduled' THEN 'live' ELSE status END, updated = ? WHERE id = ?").bind(now, id).run();
        return json({ ok: true, saved: evs.map(e => e.cid) });
      }
      if (act === 'undo') {
        if (g.status === 'final') return err('This game has already been submitted. Reopen it to make changes.', 409);
        await db.prepare('UPDATE events SET del = 1 WHERE game_id = ? AND cid = ?').bind(id, String(body.cid)).run();
        await db.prepare('UPDATE games SET updated = ? WHERE id = ?').bind(now, id).run();
        return json({ ok: true });
      }
      if (act === 'nums') {
        const tid = body.team === 'A' ? g.team_a : g.team_b;
        const r = await db.prepare('SELECT nums FROM rosters WHERE year = ? AND league = ? AND team_id = ?').bind(g.year, g.league, tid).first();
        if (!r) return err('Roster not found.', 404);
        const nums = JSON.parse(r.nums || '{}');
        const v = String(body.num || '').replace(/\D/g, '').slice(0, 2);
        if (v) nums[body.pid] = v; else delete nums[body.pid];
        await db.prepare('UPDATE rosters SET nums = ? WHERE year = ? AND league = ? AND team_id = ?').bind(JSON.stringify(nums), g.year, g.league, tid).run();
        await db.prepare('UPDATE games SET updated = ? WHERE id = ?').bind(now, id).run();
        return json({ ok: true });
      }
      if (act === 'final') {
        const o = await gameOut(db, g, false);
        const offA = parseInt(body.off_a, 10), offB = parseInt(body.off_b, 10);
        if (isNaN(offA) || isNaN(offB)) return err('Enter both official final scores.');
        if (o.tm[0][1] !== offA || o.tm[1][1] !== offB) return err(`Player points add up to ${o.tm[0][1]}–${o.tm[1][1]}, but the official score is ${offA}–${offB}. Fix the play log first.`, 409);
        await db.prepare("UPDATE games SET status = 'final', off_a = ?, off_b = ?, updated = ? WHERE id = ?").bind(offA, offB, now, id).run();
        return json({ ok: true });
      }
      if (act === 'period') {
        // body: {period: next period, ended: period just ended, a, b (scoreboard score when it ended)}
        const p = String(body.period || '1');
        if (body.ended && body.a != null && body.b != null) {
          const ck = JSON.parse(g.checks || '{}'); ck[String(body.ended)] = [+body.a, +body.b];
          await db.prepare('UPDATE games SET checks = ? WHERE id = ?').bind(JSON.stringify(ck), id).run();
          if (String(body.ended) === '1' || String(body.ended) === 'Q2') await db.prepare('UPDATE games SET half_a = ?, half_b = ? WHERE id = ?').bind(+body.a, +body.b, id).run();
        }
        await db.prepare('UPDATE games SET period = ?, updated = ? WHERE id = ?').bind(p, now, id).run();
        return json({ ok: true });
      }
      if (act === 'settings') {
        if (body.tos != null) await db.prepare('UPDATE games SET tos = ?, updated = ? WHERE id = ?').bind(Math.max(0, +body.tos || 0), now, id).run();
        if (body.carry != null) await db.prepare('UPDATE games SET carry = ?, updated = ? WHERE id = ?').bind(Math.max(0, +body.carry || 0), now, id).run();
        if (body.fmt === 'h' || body.fmt === 'q') {
          const ev = await db.prepare('SELECT COUNT(*) AS n FROM events WHERE game_id = ? AND del = 0').bind(id).first();
          if (ev.n) return err('The game format can only be changed before the first play is entered.', 409);
          await db.prepare('UPDATE games SET fmt = ?, period = ?, updated = ? WHERE id = ?').bind(body.fmt, body.fmt === 'q' ? 'Q1' : '1', now, id).run();
        }
        return json({ ok: true });
      }
      if (act === 'facebook') {
        // Posts the approved caption plus the box-score image to the NWADB Facebook Page.
        // Needs Cloudflare secrets FB_PAGE_ID and FB_PAGE_TOKEN (a Page access token with pages_manage_posts).
        if (!env.FB_PAGE_ID || !env.FB_PAGE_TOKEN) return err('Facebook isn’t connected yet.', 503);
        if (g.status !== 'final') return err('Send the game to nwadb.org before posting it.', 409);
        if (g.test || isLg(g.year) || g.year === 'TEST') return err('Only tournament games are posted to the NWADB Facebook Page.', 409);
        if (g.fb_post && !body.again) return json({ error: 'This game is already on Facebook.', url: 'https://www.facebook.com/' + g.fb_post }, 409);
        const msg = String(body.message || '').trim();
        if (!msg) return err('The post is empty.');
        const G = env.FB_GRAPH_URL || 'https://graph.facebook.com';
        const imgs = (Array.isArray(body.images) ? body.images : body.image ? [body.image] : []).slice(0, 4)
          .map(u => String(u || '').match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/)).filter(Boolean);
        // FB_PAGE_TOKEN may be a Page token or a system-user token. A system-user token is swapped for the Page's own token first.
        let tok = env.FB_PAGE_TOKEN;
        try {
          const pr = await fetch(`${G}/${env.FB_PAGE_ID}?fields=access_token&access_token=${encodeURIComponent(env.FB_PAGE_TOKEN)}`);
          const pj = await pr.json().catch(() => ({}));
          if (pr.ok && pj.access_token) tok = pj.access_token;
        } catch (e) { /* use the token as given */ }
        const call = async (url, fd) => {
          fd.append('access_token', tok);
          const r = await fetch(url, { method: 'POST', body: fd });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || j.error) throw new Error('Facebook said: ' + ((j.error && j.error.message) || ('error ' + r.status)));
          return j;
        };
        let j;
        try {
          // Each photo is uploaded unpublished, then one post carries the text and all the photos.
          const ids = [];
          for (const [i, mt] of imgs.entries()) {
            const fd = new FormData();
            fd.append('source', new Blob([Uint8Array.from(atob(mt[1]), c => c.charCodeAt(0))], { type: 'image/png' }), `nwadb-${id}-${i + 1}.png`);
            fd.append('published', 'false');
            ids.push((await call(`${G}/${env.FB_PAGE_ID}/photos`, fd)).id);
          }
          const fd = new FormData();
          fd.append('message', msg);
          ids.forEach((m, i) => fd.append(`attached_media[${i}]`, JSON.stringify({ media_fbid: m })));
          j = await call(`${G}/${env.FB_PAGE_ID}/feed`, fd);
        } catch (e) { return err(e.message, 502); }
        const pid = j.post_id || j.id;
        await db.prepare('UPDATE games SET fb_post = ? WHERE id = ?').bind(String(pid), id).run();
        return json({ ok: true, url: 'https://www.facebook.com/' + pid });
      }
      if (act === 'reopen') {
        await db.prepare("UPDATE games SET status = 'live', updated = ? WHERE id = ?").bind(now, id).run();
        return json({ ok: true });
      }
      if (act === 'delete') {
        if (!g.test && g.status === 'final') return err('Submitted games can’t be deleted. Reopen it first.', 409);
        await db.batch([db.prepare('DELETE FROM events WHERE game_id = ?').bind(id), db.prepare('DELETE FROM games WHERE id = ?').bind(id)]);
        return json({ ok: true });
      }
    }
    return err('Not found.', 404);
  } catch (e) {
    return err('Server error: ' + (e && e.message || e), 500);
  }
}
