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
  // Brackets (bylaws 16.3.2): bracket games carry slots such as S3 (3rd seed), W5 (winner of game 5), L5, R1 (round robin rank)
  `CREATE TABLE IF NOT EXISTS brackets (year TEXT, league TEXT, test INTEGER DEFAULT 0, fmt TEXT, seeds TEXT, info TEXT, created INTEGER, PRIMARY KEY (year, league, test))`,
  // Awards (bylaws 12.1): coaches nominate their team's players for the All-Star ballot and vote on it; the VP tallies.
  // The board votes on Coach of the Tournament and Team Sportsmanship. Each coach and board member has a private link code.
  `CREATE TABLE IF NOT EXISTS aw_cfg (year TEXT, league TEXT, status TEXT DEFAULT 'setup', opts TEXT, PRIMARY KEY (year, league))`,
  `CREATE TABLE IF NOT EXISTS aw_keys (code TEXT PRIMARY KEY, year TEXT, league TEXT, role TEXT, team_id INTEGER, name TEXT, created INTEGER)`,
  `CREATE TABLE IF NOT EXISTS aw_noms (year TEXT, league TEXT, team_id INTEGER, pid INTEGER, PRIMARY KEY (year, league, team_id, pid))`,
  `CREATE TABLE IF NOT EXISTS aw_votes (code TEXT, award TEXT, choice INTEGER, PRIMARY KEY (code, award, choice))`,
  // Committee decisions made in the closed-door meeting (mvp, mop, def, as1 = 1st Team All-Stars, as2 = 2nd Team)
  `CREATE TABLE IF NOT EXISTS aw_final (year TEXT, league TEXT, award TEXT, rank INTEGER, choice INTEGER, PRIMARY KEY (year, league, award, rank))`,
  // Stat corrections log: plays removed, plays added after a game was sent, jersey changes, sends and reopens.
  // after = 1 when the game had already been sent to nwadb.org (a correction to public stats). who = the name the stat keeper signed in with.
  `CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, game_id INTEGER, ts INTEGER, who TEXT, act TEXT, after INTEGER DEFAULT 0, detail TEXT)`,
  `CREATE INDEX IF NOT EXISTS audit_game ON audit (game_id)`,
  // "Follow my team" web push: one row per browser; teams = JSON list of team ids. kv holds the server's VAPID keys (made on first use).
  `CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, p256dh TEXT, auth TEXT, teams TEXT, created INTEGER, last INTEGER)`,
  `CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)`,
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
  // keepers: JSON list of stat keepers' names for the game; potg: Player of the Game (player id)
  for (const c of ['fmt TEXT', 'checks TEXT', 'carry INTEGER DEFAULT 3', 'fb_post TEXT', 'slot_a TEXT', 'slot_b TEXT', 'stage TEXT', 'col INTEGER', 'place TEXT', 'court TEXT', 'bo INTEGER', 'keepers TEXT', 'potg INTEGER', 'pushed TEXT']) {
    try { await db.prepare('ALTER TABLE games ADD COLUMN ' + c).run(); } catch (e) { /* already there */ }
  }
  // coda: JSON list of the roster's CODA/SODA players (bylaws 15.2, 17.2.3), for the CODA of the Tournament award
  try { await db.prepare('ALTER TABLE rosters ADD COLUMN coda TEXT').run(); } catch (e) { /* already there */ }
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
  if (g.slot_a) Object.assign(o, { sl: [g.slot_a, g.slot_b], stage: g.stage, col: g.col, bo: g.bo, place: g.place ? JSON.parse(g.place) : null, court: g.court || null });
  if (g.potg) o.potg = g.potg;
  if (withEvents) { o.events = ev; o.keepers = JSON.parse(g.keepers || '[]'); }
  return o;
}

// Fill bracket games with the teams their slots point to, from seeds and from games already sent.
// A game that already has stats entered is never changed; it is reported instead.
async function resolveBracket(db, year, league, test) {
  const b = await db.prepare('SELECT * FROM brackets WHERE year = ? AND league = ? AND test = ?').bind(String(year), league, test ? 1 : 0).first();
  if (!b) return [];
  const seeds = JSON.parse(b.seeds || '[]');
  const gs = (await db.prepare('SELECT g.*, (SELECT COUNT(*) FROM events e WHERE e.game_id = g.id AND e.del = 0) AS nev FROM games g WHERE year = ? AND league = ? AND test = ? AND slot_a IS NOT NULL').bind(String(year), league, test ? 1 : 0).all()).results;
  const byNo = {}; gs.forEach(g => { byNo[g.gno] = g; });
  const res = g => (g && g.status === 'final' && g.off_a != null && g.off_b != null && g.off_a !== g.off_b) ? (g.off_a > g.off_b ? [g.team_a, g.team_b] : [g.team_b, g.team_a]) : null;
  // round robin ranking: wins, then average points per game, then point difference
  const rr = gs.filter(g => g.stage === 'R');
  let ranks = null;
  if (rr.length && rr.every(g => res(g))) {
    const T = {};
    rr.forEach(g => [[g.team_a, g.off_a, g.off_b], [g.team_b, g.off_b, g.off_a]].forEach(([t, f, a]) => { const o = T[t] || (T[t] = { t, w: 0, gp: 0, pf: 0, pa: 0 }); o.gp++; o.pf += f; o.pa += a; if (f > a) o.w++; }));
    ranks = Object.values(T).sort((x, y) => y.w - x.w || y.pf / y.gp - x.pf / x.gp || (y.pf - y.pa) - (x.pf - x.pa)).map(o => o.t);
  }
  const val = s => {
    if (!s) return null; const n = +s.slice(1);
    if (s[0] === 'S') return seeds[n - 1] ?? null;
    if (s[0] === 'R') return ranks ? ranks[n - 1] ?? null : null;
    const r = res(byNo[n]); return r ? (s[0] === 'W' ? r[0] : r[1]) : null;
  };
  const stmts = [], warn = [];
  for (const g of gs) {
    const ta = val(g.slot_a), tb = val(g.slot_b);
    if (ta === g.team_a && tb === g.team_b) continue;
    if (g.nev || g.status !== 'scheduled') { warn.push(`Game ${g.gno} already has stats, so its teams were not changed. Check it.`); continue; }
    stmts.push(db.prepare('UPDATE games SET team_a = ?, team_b = ?, updated = ? WHERE id = ?').bind(ta, tb, Date.now(), g.id));
  }
  if (stmts.length) await db.batch(stmts);
  return warn;
}

const AW_COACH = ['mvp', 'mop', 'def', 'allstar'], AW_BOARD = ['coach', 'sport'], AW_BOARD_P = ['coda'], AW_FINAL = ['mvp', 'mop', 'def', 'as1', 'as2'], AW_OUT = ['xmvp', 'xmop', 'xdef', 'xas']; // x…: players the committee crossed out
const awCode = () => { const a = 'abcdefghjkmnpqrstuvwxyz23456789'; let s = ''; const r = crypto.getRandomValues(new Uint8Array(10)); for (const x of r) s += a[x % a.length]; return s; };
async function awState(db, year, league) {
  const cfg = await db.prepare('SELECT * FROM aw_cfg WHERE year = ? AND league = ?').bind(year, league).first();
  if (!cfg) return null;
  const keys = (await db.prepare('SELECT * FROM aw_keys WHERE year = ? AND league = ? ORDER BY role, name').bind(year, league).all()).results;
  const noms = (await db.prepare('SELECT team_id, pid FROM aw_noms WHERE year = ? AND league = ?').bind(year, league).all()).results;
  const votes = keys.length ? (await db.prepare(`SELECT code, award, choice FROM aw_votes WHERE code IN (${keys.map(() => '?').join(',')})`).bind(...keys.map(k => k.code)).all()).results : [];
  const rosters = (await db.prepare('SELECT team_id, team_name, coach, players, nums, coda FROM rosters WHERE year = ? AND league = ?').bind(year, league).all()).results.map(r => ({ t: r.team_id, name: r.team_name, coach: r.coach || '', pl: JSON.parse(r.players || '[]'), nums: JSON.parse(r.nums || '{}'), cd: JSON.parse(r.coda || '[]') }));
  const finals = (await db.prepare('SELECT award, rank, choice FROM aw_final WHERE year = ? AND league = ? ORDER BY award, rank').bind(year, league).all()).results;
  const ids = [...new Set(rosters.flatMap(r => r.pl))];
  const names = ids.length ? Object.fromEntries((await db.prepare(`SELECT id, name FROM players WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all()).results.map(r => [r.id, r.name])) : {};
  return { cfg: { status: cfg.status, opts: JSON.parse(cfg.opts || '{}') }, keys, noms, votes, rosters, names, finals };
}

async function rosterFor(db, year, league, tid) {
  const r = await db.prepare('SELECT * FROM rosters WHERE year = ? AND league = ? AND team_id = ?').bind(year, league, tid).first();
  return r ? { t: r.team_id, name: r.team_name, pl: JSON.parse(r.players || '[]'), nums: JSON.parse(r.nums || '{}'), c: r.coach ? [r.coach] : [] } : null;
}

// ---------- web push (RFC 8030 / 8291 aes128gcm, VAPID RFC 8292) ----------
const b64u = buf => { let s = ''; new Uint8Array(buf).forEach(c => { s += String.fromCharCode(c); }); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = str => { const s = atob(String(str).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str).length + 3) % 4)); return Uint8Array.from(s, c => c.charCodeAt(0)); };
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; a.forEach(x => { o.set(x, i); i += x.length; }); return o; };
const enc = s => new TextEncoder().encode(s);
async function vapid(db) {
  const r = await db.prepare("SELECT v FROM kv WHERE k = 'vapid'").first();
  if (r) return JSON.parse(r.v);
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const v = { jwk: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)) };
  await db.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES ('vapid', ?)").bind(JSON.stringify(v)).run();
  return JSON.parse((await db.prepare("SELECT v FROM kv WHERE k = 'vapid'").first()).v);
}
async function hkdf(salt, ikm, info, n) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, n * 8));
}
async function pushOne(V, sub, payload) {
  const ua = unb64u(sub.p256dh), auth = unb64u(sub.auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(auth, ecdh, cat(enc('WebPush: info\0'), ua, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc('Content-Encoding: aes128gcm\0'), 16), nonce = await hkdf(salt, ikm, enc('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc(JSON.stringify(payload)), new Uint8Array([2]))));
  const body = cat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([65]), asPub, ct);
  // VAPID: a short-lived signed token for the push service
  const aud = new URL(sub.endpoint).origin;
  const head = b64u(enc(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))), claim = b64u(enc(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:nwadbofficial@gmail.com' })));
  const sk = await crypto.subtle.importKey('jwk', V.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, sk, enc(head + '.' + claim));
  return fetch(sub.endpoint, { method: 'POST', body, headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '7200', Urgency: 'high', Authorization: `vapid t=${head}.${claim}.${b64u(sig)}, k=${V.pub}` } });
}
// send one alert to everyone following any of the given teams; gone subscriptions are removed
async function pushTeams(db, teams, payload) {
  const ids = teams.filter(Boolean).map(Number); if (!ids.length) return 0;
  const subs = (await db.prepare('SELECT * FROM push_subs').all()).results.filter(r => JSON.parse(r.teams || '[]').some(t => ids.includes(t)));
  if (!subs.length) return 0;
  const V = await vapid(db); let n = 0;
  await Promise.all(subs.map(async sb => {
    try { const r = await pushOne(V, sb, payload); if (r.status === 404 || r.status === 410) await db.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(sb.endpoint).run(); else if (r.ok) n++; } catch (e) { /* one bad subscription never stops the rest */ }
  }));
  return n;
}
// alerts for tournament games only (never practice, test or league games)
async function gameAlert(db, gid, kind) {
  const g = await db.prepare('SELECT * FROM games WHERE id = ?').bind(gid).first();
  if (!g || g.test || isLg(g.year) || g.year === 'TEST' || !g.team_a || !g.team_b) return;
  const done = JSON.parse(g.pushed || '{}'); if (done[kind]) return;
  done[kind] = Date.now(); await db.prepare('UPDATE games SET pushed = ? WHERE id = ?').bind(JSON.stringify(done), gid).run();
  const tr = (await db.prepare('SELECT id, name FROM teams WHERE id IN (?, ?)').bind(g.team_a, g.team_b).all()).results; const tn = t => (tr.find(r => r.id === t) || {}).name || 'Team';
  const lg = `${g.league === 'Women' ? 'Women’s' : 'Men’s'}${g.gno ? ' Game ' + g.gno : ''}`, url = '/game/?id=' + gid;
  if (kind === 'live') return pushTeams(db, [g.team_a, g.team_b], { title: `${tn(g.team_a)} vs ${tn(g.team_b)} has started`, body: `${lg}${g.court ? ' · ' + g.court : ''}. Tap to follow it live.`, url, tag: 'g' + gid });
  const w = g.off_a > g.off_b ? [g.team_a, g.off_a, g.team_b, g.off_b] : [g.team_b, g.off_b, g.team_a, g.off_a];
  // each team's next game, if the bracket has placed them
  const nx = async t => { const r = await db.prepare("SELECT gno, date, time, court FROM games WHERE year = ? AND league = ? AND test = 0 AND status = 'scheduled' AND (team_a = ? OR team_b = ?) ORDER BY date, time LIMIT 1").bind(g.year, g.league, t, t).first();
    if (!r) return ''; const d = r.date ? new Date(r.date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }) : ''; const m = String(r.time || '').match(/^(\d+):(\d+)/); const tm = m ? `${(+m[1] % 12) || 12}:${m[2]} ${+m[1] >= 12 ? 'PM' : 'AM'}` : '';
    return ` Next for ${tn(t)}: Game ${r.gno}${d || tm ? ', ' + [d, tm].filter(Boolean).join(' ') : ''}${r.court ? ', ' + r.court : ''}.`; };
  const body = `${lg}${g.label ? ' · ' + g.label : ''}.` + await nx(w[0]) + await nx(w[2]);
  return pushTeams(db, [g.team_a, g.team_b], { title: `Final: ${tn(w[0])} ${w[1]}, ${tn(w[2])} ${w[3]}`, body, url, tag: 'g' + gid });
}

export async function onRequest(ctx) {
  const { request, env, params } = ctx;
  if (!env.DB) return err('The stats database is not connected yet.', 503);
  const db = env.DB;
  await init(db);
  const path = (params.path || []).join('/');
  const url = new URL(request.url);
  const m = request.method;
  // Awards ballots use the voter's private link code instead of the stat PIN.
  const write = m !== 'GET' && !(m === 'POST' && (path === 'aw/nominate' || path === 'aw/vote' || path === 'push/sub' || path === 'push/unsub' || path === 'push/mine'));
  const body = m !== 'GET' ? await request.json().catch(() => ({})) : {};
  // Two logins: STAT_PIN for volunteers (score games, practice games) and ADMIN_PIN for officers (everything).
  // Until ADMIN_PIN is set, STAT_PIN has officer access so nothing changes.
  // Spaces or a line break pasted into a Cloudflare secret or typed on a tablet don't count.
  const pin = String(request.headers.get('x-pin') || '').trim(), adminPin = String(env.ADMIN_PIN || '').trim(), volPin = String(env.STAT_PIN || '').trim();
  const role = adminPin && pin === adminPin ? 'officer' : volPin && pin === volPin ? (adminPin ? 'volunteer' : 'officer') : null;
  if (write) {
    if (!volPin && !adminPin) return err('No stat-keeper PIN has been set up yet.', 503);
    if (!role) return err('Wrong PIN.', 401);
    const volOk = path === 'check' || /^game\/\d+\/(events|undo|nums|final|period|settings|keeper)$/.test(path)
      || ((path === 'roster' || path === 'games') && String(body.year) === 'TEST') || path === 'test/clear';
    if (role === 'volunteer' && !volOk) return err('Only NWADB officers can do this. Sign in with the officer PIN.', 403);
  }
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
      const rosters = (await db.prepare(rq).bind(...ra).all()).results.map(r => ({ y: r.year, l: r.league, t: r.team_id, name: r.team_name, pl: JSON.parse(r.players || '[]'), nums: JSON.parse(r.nums || '{}'), c: r.coach ? [r.coach] : [], ...(r.coda && r.coda !== '[]' ? { cd: JSON.parse(r.coda) } : {}) }));
      let bq = 'SELECT * FROM brackets WHERE test = ?'; const ba = [test ? 1 : 0];
      if (year) { bq += ' AND year = ?'; ba.push(year); } else bq += " AND year NOT LIKE 'L%' AND year <> 'TEST'";
      const brackets = (await db.prepare(bq).bind(...ba).all()).results.map(b => ({ y: b.year, l: b.league, test: !!b.test, fmt: b.fmt, seeds: JSON.parse(b.seeds || '[]'), info: JSON.parse(b.info || '{}') }));
      return json({ games: out, teams, players, rosters, brackets });
    }
    if (m === 'GET' && path === 'leagues') {
      const r = (await db.prepare("SELECT l.*, (SELECT COUNT(*) FROM games g WHERE g.year = 'L' || l.id) AS games FROM leagues l ORDER BY l.id DESC").all()).results;
      return json({ leagues: r.map(x => ({ id: x.id, key: 'L' + x.id, name: x.name, season: x.season || '', fmt: x.fmt || 'h', tos: x.tos ?? 4, carry: x.carry ?? 3, games: x.games })) });
    }
    if (m === 'GET' && path === 'aw/me') {
      const k = await db.prepare('SELECT * FROM aw_keys WHERE code = ?').bind(String(url.searchParams.get('k') || '')).first();
      if (!k) return err('This awards link isn’t valid. Ask the Vice President for a new one.', 404);
      const s = await awState(db, k.year, k.league); if (!s) return err('Awards aren’t set up yet.', 404);
      // a voter sees only their own votes, never the tally
      return json({ me: { role: k.role, team: k.team_id, name: k.name, y: k.year, l: k.league }, status: s.cfg.status, opts: s.cfg.opts, rosters: s.rosters, names: s.names,
        noms: s.noms, myVotes: s.votes.filter(v => v.code === k.code).map(v => ({ award: v.award, choice: v.choice })) });
    }
    if (m === 'POST' && (path === 'aw/nominate' || path === 'aw/vote')) {
      const k = await db.prepare('SELECT * FROM aw_keys WHERE code = ?').bind(String(body.k || '')).first();
      if (!k) return err('This awards link isn’t valid.', 404);
      const cfg = await db.prepare('SELECT * FROM aw_cfg WHERE year = ? AND league = ?').bind(k.year, k.league).first();
      const opts = JSON.parse((cfg && cfg.opts) || '{}');
      if (path === 'aw/nominate') {
        if (k.role !== 'coach') return err('Only coaches nominate players.', 403);
        if (!cfg || cfg.status !== 'nominate') return err('Nominations aren’t open.', 409);
        const r = await db.prepare('SELECT players FROM rosters WHERE year = ? AND league = ? AND team_id = ?').bind(k.year, k.league, k.team_id).first();
        const mine = new Set(JSON.parse((r && r.players) || '[]'));
        const pids = [...new Set((body.pids || []).map(Number))].filter(p => mine.has(p));
        const max = +opts.maxNoms || 3;
        if (pids.length > max) return err(`Nominate up to ${max} players.`);
        await db.batch([db.prepare('DELETE FROM aw_noms WHERE year = ? AND league = ? AND team_id = ?').bind(k.year, k.league, k.team_id),
          ...pids.map(p => db.prepare('INSERT INTO aw_noms (year, league, team_id, pid) VALUES (?, ?, ?, ?)').bind(k.year, k.league, k.team_id, p))]);
        return json({ ok: true });
      }
      if (!cfg || cfg.status !== 'vote') return err('Voting isn’t open.', 409);
      const v = body.votes || {}; const st = [db.prepare('DELETE FROM aw_votes WHERE code = ?').bind(k.code)];
      if (k.role === 'coach') {
        if (opts.mode === 'meeting') return err('The committee picks these awards in the meeting, so there’s no online vote this year.', 409);
        const noms = (await db.prepare('SELECT team_id, pid FROM aw_noms WHERE year = ? AND league = ?').bind(k.year, k.league).all()).results;
        const ok = new Map(noms.map(n => [n.pid, n.team_id]));
        const allowed = p => ok.has(p) && (opts.ownVote || ok.get(p) !== k.team_id);
        const why = p => (!ok.has(p) ? 'One of your picks isn’t on the ballot.' : 'Coaches can’t vote for their own team’s players.');
        for (const a of ['mvp', 'mop', 'def']) if (v[a] != null) { const p = +v[a]; if (!allowed(p)) return err(why(p)); st.push(db.prepare('INSERT INTO aw_votes (code, award, choice) VALUES (?, ?, ?)').bind(k.code, a, p)); }
        const as = [...new Set((v.allstar || []).map(Number))];
        const n = +opts.allStars || 10;
        if (as.length > n) return err(`Pick up to ${n} All-Stars.`);
        for (const p of as) { if (!allowed(p)) return err(why(p)); st.push(db.prepare('INSERT INTO aw_votes (code, award, choice) VALUES (?, ?, ?)').bind(k.code, 'allstar', p)); }
      } else {
        const RR = (await db.prepare('SELECT team_id, coda FROM rosters WHERE year = ? AND league = ?').bind(k.year, k.league).all()).results;
        const teams = new Set(RR.map(r => r.team_id)), codas = new Set(RR.flatMap(r => JSON.parse(r.coda || '[]')));
        for (const a of AW_BOARD) if (v[a] != null) { const t = +v[a]; if (!teams.has(t)) return err('Pick a team in this tournament.'); st.push(db.prepare('INSERT INTO aw_votes (code, award, choice) VALUES (?, ?, ?)').bind(k.code, a, t)); }
        for (const a of AW_BOARD_P) if (v[a] != null) { const p = +v[a]; if (!codas.has(p)) return err('Pick a player marked CODA/SODA on a team roster.'); st.push(db.prepare('INSERT INTO aw_votes (code, award, choice) VALUES (?, ?, ?)').bind(k.code, a, p)); }
      }
      await db.batch(st);
      return json({ ok: true });
    }
    if (m === 'GET' && path === 'push/key') return json({ key: (await vapid(db)).pub });
    if (m === 'POST' && path === 'push/sub') {
      // body: {sub: PushSubscription JSON, teams: [team ids]}; anyone can follow teams from their own browser
      const sb = body.sub || {}, k = sb.keys || {};
      const okUrl = /^https:\/\//.test(sb.endpoint || '') || (env.PUSH_ALLOW_HTTP && /^http:\/\/127\.0\.0\.1/.test(sb.endpoint || ''));
      if (!okUrl || !k.p256dh || !k.auth || String(sb.endpoint).length > 1000) return err('That alert subscription isn’t valid.');
      const teams = [...new Set((body.teams || []).map(Number).filter(Number.isFinite))].slice(0, 40);
      if (!teams.length) { await db.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(sb.endpoint).run(); return json({ ok: true, teams: [] }); }
      await db.prepare('INSERT INTO push_subs (endpoint, p256dh, auth, teams, created, last) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, teams = excluded.teams, last = excluded.last')
        .bind(sb.endpoint, String(k.p256dh), String(k.auth), JSON.stringify(teams), Date.now(), Date.now()).run();
      return json({ ok: true, teams });
    }
    if (m === 'POST' && path === 'push/unsub') { await db.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(String(body.endpoint || '')).run(); return json({ ok: true }); }
    if (m === 'POST' && path === 'push/mine') { const r = await db.prepare('SELECT teams FROM push_subs WHERE endpoint = ?').bind(String(body.endpoint || '')).first(); return json({ teams: r ? JSON.parse(r.teams || '[]') : [] }); }
    if (m === 'GET' && path === 'fb/status') return json({ connected: !!(env.FB_PAGE_ID && env.FB_PAGE_TOKEN) });
    let mm;
    if (m === 'GET' && (mm = path.match(/^game\/(\d+)$/))) {
      const g = await db.prepare('SELECT * FROM games WHERE id = ?').bind(+mm[1]).first();
      if (!g) return err('Game not found.', 404);
      const o = await gameOut(db, g, true);
      o.rosters = { A: await rosterFor(db, g.year, g.league, g.team_a), B: await rosterFor(db, g.year, g.league, g.team_b) };
      // names for the public game page
      const ids = [...(o.rosters.A ? o.rosters.A.pl : []), ...(o.rosters.B ? o.rosters.B.pl : [])];
      const pn = ids.length ? (await db.prepare(`SELECT id, name FROM players WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all()).results : [];
      o.names = { players: Object.fromEntries(pn.map(r => [r.id, r.name])), teams: [o.rosters.A ? o.rosters.A.name : null, o.rosters.B ? o.rosters.B.name : null] };
      const fx = await db.prepare("SELECT COUNT(*) AS n, MAX(ts) AS last FROM audit WHERE game_id = ? AND after = 1 AND act IN ('add','del')").bind(g.id).first();
      if (fx && fx.n) o.fixed = { n: fx.n, last: fx.last };
      if (!o.names.teams[0] || !o.names.teams[1]) { const tr = (await db.prepare('SELECT id, name FROM teams WHERE id IN (?, ?)').bind(g.team_a || 0, g.team_b || 0).all()).results; tr.forEach(r => { if (r.id === g.team_a && !o.names.teams[0]) o.names.teams[0] = r.name; if (r.id === g.team_b && !o.names.teams[1]) o.names.teams[1] = r.name; }); }
      return json(o);
    }
    // ---------- writes ----------
    if (m === 'POST' && path === 'check') return json({ ok: true, role });
    if (m === 'POST' && path === 'push/admin') {
      // body: {act:'stats'} or {act:'send', title, body, teams?:[ids] (all followers when empty)}
      const subs = (await db.prepare('SELECT teams FROM push_subs').all()).results;
      if (body.act === 'send') {
        const title = String(body.title || '').trim().slice(0, 80), text = String(body.body || '').trim().slice(0, 200);
        if (!title) return err('Write a title for the alert.');
        const teams = (body.teams && body.teams.length) ? body.teams : [...new Set(subs.flatMap(r => JSON.parse(r.teams || '[]')))];
        const n = await pushTeams(db, teams, { title, body: text, url: String(body.url || '/'), tag: 'ann' + Date.now() });
        return json({ ok: true, sent: n });
      }
      const per = {}; subs.forEach(r => JSON.parse(r.teams || '[]').forEach(t => { per[t] = (per[t] || 0) + 1; }));
      return json({ devices: subs.length, per });
    }
    if (m === 'POST' && path === 'audit') {
      // body: {game} for one game's full log, or {year, after:true} for corrections across a tournament
      let q = 'SELECT a.*, g.year, g.league, g.gno, g.team_a, g.team_b, g.test FROM audit a JOIN games g ON g.id = a.game_id', w = [], v = [];
      if (body.game) { w.push('a.game_id = ?'); v.push(+body.game); }
      if (body.year) { w.push('g.year = ?'); v.push(String(body.year)); }
      if (body.after) w.push("(a.after = 1 AND a.act IN ('add','del','nums','reopen','final'))");
      if (!body.game && !body.year) return err('Pick a game or a year.');
      const rows = (await db.prepare(q + ' WHERE ' + w.join(' AND ') + ' ORDER BY a.ts DESC, a.id DESC LIMIT 500').bind(...v).all()).results;
      return json({ log: rows.map(r => ({ id: r.id, game: r.game_id, ts: r.ts, who: r.who, act: r.act, after: !!r.after, d: JSON.parse(r.detail || '{}'), y: r.year, l: r.league, g: r.gno, ta: r.team_a, tb: r.team_b, test: !!r.test })) });
    }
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
    // ---------- brackets ----------
    if (m === 'POST' && path === 'bracket') {
      // body: {year, league, test, fmt, seeds:[team ids], info:{dates, venue:[...]}, games:[{gno, a, b, stage, col, lbl, place}], tos}
      const { year, league } = body; const test = body.test ? 1 : 0;
      if (!year || !league || !Array.isArray(body.games) || !body.games.length || !Array.isArray(body.seeds)) return err('Missing bracket details.');
      if (await db.prepare('SELECT 1 FROM brackets WHERE year = ? AND league = ? AND test = ?').bind(String(year), league, test).first()) return err('There is already a bracket for this league. Delete it first.', 409);
      const clash = await db.prepare('SELECT gno FROM games WHERE year = ? AND league = ? AND test = ? AND gno IS NOT NULL').bind(String(year), league, test).all();
      const used = new Set(clash.results.map(r => String(r.gno)));
      if (body.games.some(g => used.has(String(g.gno)))) return err('Some game numbers are already used by other games in this league. Delete those games first.', 409);
      const fmt = body.fmtGame === 'q' || body.fmtGame === 'h' ? body.fmtGame : (league === 'Women' ? 'q' : 'h');
      const st = [db.prepare('INSERT INTO brackets (year, league, test, fmt, seeds, info, created) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(String(year), league, test, body.fmt === 'rr' ? 'rr' : 'de', JSON.stringify(body.seeds.map(Number)), JSON.stringify(body.info || {}), now)];
      for (const g of body.games) st.push(db.prepare('INSERT INTO games (year, league, gno, label, team_a, team_b, status, test, tos, carry, fmt, period, updated, slot_a, slot_b, stage, col, place, bo) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, 3, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(String(year), league, String(g.gno), g.lbl || null, 'scheduled', test, num0(body.tos, 4), fmt, fmt === 'q' ? 'Q1' : '1', now, String(g.a), String(g.b), String(g.stage), +g.col || 0, g.place ? JSON.stringify(g.place) : null, +g.o || +g.gno));
      await db.batch(st);
      const warn = await resolveBracket(db, year, league, test);
      return json({ ok: true, warn });
    }
    if (m === 'POST' && path === 'bracket/times') {
      // body: {year, league, test, rows:[{gno, date, time, court}]}
      const test = body.test ? 1 : 0; const rows = (body.rows || []).filter(r => r && r.gno);
      if (!rows.length) return err('No game times to save.');
      await db.batch(rows.map(r => db.prepare('UPDATE games SET date = COALESCE(?, date), time = COALESCE(?, time), court = COALESCE(?, court), updated = ? WHERE year = ? AND league = ? AND test = ? AND gno = ?')
        .bind(r.date || null, r.time || null, r.court || null, now, String(body.year), body.league, test, String(r.gno))));
      return json({ ok: true, saved: rows.length });
    }
    if (m === 'POST' && path === 'bracket/info') {
      const test = body.test ? 1 : 0;
      await db.prepare('UPDATE brackets SET info = ? WHERE year = ? AND league = ? AND test = ?').bind(JSON.stringify(body.info || {}), String(body.year), body.league, test).run();
      return json({ ok: true });
    }
    if (m === 'POST' && path === 'bracket/delete') {
      const test = body.test ? 1 : 0; const y = String(body.year);
      const n = await db.prepare("SELECT COUNT(*) AS n FROM events e JOIN games g ON g.id = e.game_id WHERE g.year = ? AND g.league = ? AND g.test = ? AND g.slot_a IS NOT NULL AND e.del = 0").bind(y, body.league, test).first();
      if (n.n) return err('Some bracket games already have stats, so the bracket can’t be deleted.', 409);
      await db.batch([db.prepare('DELETE FROM games WHERE year = ? AND league = ? AND test = ? AND slot_a IS NOT NULL').bind(y, body.league, test), db.prepare('DELETE FROM brackets WHERE year = ? AND league = ? AND test = ?').bind(y, body.league, test), db.prepare('DELETE FROM audit WHERE game_id NOT IN (SELECT id FROM games)')]);
      return json({ ok: true });
    }
    // Test games (made-up teams from the stat keeper's "Start test game") are stored with year = 'TEST'
    if (m === 'POST' && path === 'aw/admin') {
      // body: {year, league, act: 'get'|'setup'|'status'|'board'|'newlink', ...}
      const y = String(body.year || ''), lg = body.league; if (!y || !lg) return err('Pick a tournament and league.');
      if (body.act === 'setup') {
        const opts = { maxNoms: Math.max(1, Math.min(15, +body.maxNoms || 3)), ownVote: !!body.ownVote, mode: ['ballot', 'both', 'meeting'].includes(body.mode) ? body.mode : 'both' };
        const teams = await db.prepare('SELECT COUNT(*) AS n FROM rosters WHERE year = ? AND league = ?').bind(y, lg).first();
        opts.allStars = teams.n >= 4 ? 10 : 5;
        await db.prepare("INSERT INTO aw_cfg (year, league, status, opts) VALUES (?, ?, 'setup', ?) ON CONFLICT(year, league) DO UPDATE SET opts = excluded.opts").bind(y, lg, JSON.stringify(opts)).run();
        // one link per team coach (new teams get one; existing links stay)
        const R = (await db.prepare('SELECT team_id, team_name, coach FROM rosters WHERE year = ? AND league = ?').bind(y, lg).all()).results;
        const have = new Set((await db.prepare("SELECT team_id FROM aw_keys WHERE year = ? AND league = ? AND role = 'coach'").bind(y, lg).all()).results.map(r => r.team_id));
        const st = R.filter(r => !have.has(r.team_id)).map(r => db.prepare('INSERT INTO aw_keys (code, year, league, role, team_id, name, created) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(awCode(), y, lg, 'coach', r.team_id, r.coach ? `${r.coach} (${r.team_name})` : `${r.team_name} coach`, now));
        if (st.length) await db.batch(st);
      } else if (body.act === 'board') {
        const names = (body.names || []).map(s => String(s).trim()).filter(Boolean).slice(0, 15);
        const old = (await db.prepare("SELECT code, name FROM aw_keys WHERE year = ? AND league = ? AND role = 'board'").bind(y, lg).all()).results;
        const keep = new Set(names); const st = [];
        old.filter(o => !keep.has(o.name)).forEach(o => { st.push(db.prepare('DELETE FROM aw_votes WHERE code = ?').bind(o.code), db.prepare('DELETE FROM aw_keys WHERE code = ?').bind(o.code)); });
        const oldN = new Set(old.map(o => o.name));
        names.filter(n => !oldN.has(n)).forEach(n => st.push(db.prepare('INSERT INTO aw_keys (code, year, league, role, team_id, name, created) VALUES (?, ?, ?, ?, NULL, ?, ?)').bind(awCode(), y, lg, 'board', n, now)));
        if (st.length) await db.batch(st);
      } else if (body.act === 'status') {
        if (!['setup', 'nominate', 'vote', 'closed'].includes(body.status)) return err('Unknown step.');
        await db.prepare('UPDATE aw_cfg SET status = ? WHERE year = ? AND league = ?').bind(body.status, y, lg).run();
      } else if (body.act === 'newlink') {
        const k = await db.prepare('SELECT * FROM aw_keys WHERE code = ?').bind(String(body.code || '')).first();
        if (!k) return err('Link not found.', 404);
        const c = awCode();
        await db.batch([db.prepare('UPDATE aw_keys SET code = ? WHERE code = ?').bind(c, k.code), db.prepare('UPDATE aw_votes SET code = ? WHERE code = ?').bind(c, k.code)]);
      } else if (body.act === 'final') {
        // committee decision from the meeting screen: picks replace that award's decision
        const a = body.award; if (!AW_FINAL.includes(a) && !AW_OUT.includes(a)) return err('Unknown award.');
        const cfg = await db.prepare('SELECT opts FROM aw_cfg WHERE year = ? AND league = ?').bind(y, lg).first(); if (!cfg) return err('Set up awards first.', 404);
        const o = JSON.parse(cfg.opts || '{}');
        const picks = [...new Set((body.picks || []).map(Number))];
        const max = a[0] === 'x' ? 500 : a === 'as1' ? 5 : a === 'as2' ? (o.allStars === 10 ? 5 : 0) : 1;
        if (picks.length > max) return err(a === 'as2' && !max ? 'Only 1st Team All-Stars with fewer than 4 teams.' : `Pick up to ${max}.`);
        const ok = new Set((await db.prepare('SELECT pid FROM aw_noms WHERE year = ? AND league = ?').bind(y, lg).all()).results.map(r => r.pid));
        if (picks.some(p => !ok.has(p))) return err('Pick a nominated player.');
        await db.batch([db.prepare('DELETE FROM aw_final WHERE year = ? AND league = ? AND award = ?').bind(y, lg, a),
          ...picks.map((p, i) => db.prepare('INSERT INTO aw_final (year, league, award, rank, choice) VALUES (?, ?, ?, ?, ?)').bind(y, lg, a, i + 1, p))]);
      } else if (body.act === 'nom') {
        // the VP adds or removes a nominee for a team (e.g. a coach nominates in the room)
        const tid = +body.team_id, p = +body.pid;
        const r = await db.prepare('SELECT players FROM rosters WHERE year = ? AND league = ? AND team_id = ?').bind(y, lg, tid).first();
        if (!r || !JSON.parse(r.players || '[]').includes(p)) return err('That player isn’t on this team’s roster.');
        if (body.on) await db.prepare('INSERT OR IGNORE INTO aw_noms (year, league, team_id, pid) VALUES (?, ?, ?, ?)').bind(y, lg, tid, p).run();
        else await db.batch([db.prepare('DELETE FROM aw_noms WHERE year = ? AND league = ? AND team_id = ? AND pid = ?').bind(y, lg, tid, p), db.prepare('DELETE FROM aw_final WHERE year = ? AND league = ? AND choice = ?').bind(y, lg, p)]);
      } else if (body.act === 'reset') {
        const ks = (await db.prepare('SELECT code FROM aw_keys WHERE year = ? AND league = ?').bind(y, lg).all()).results;
        await db.batch([...ks.map(k => db.prepare('DELETE FROM aw_votes WHERE code = ?').bind(k.code)), db.prepare('DELETE FROM aw_noms WHERE year = ? AND league = ?').bind(y, lg), db.prepare('DELETE FROM aw_final WHERE year = ? AND league = ?').bind(y, lg), db.prepare('DELETE FROM aw_keys WHERE year = ? AND league = ?').bind(y, lg), db.prepare('DELETE FROM aw_cfg WHERE year = ? AND league = ?').bind(y, lg)]);
        return json({ ok: true, state: null });
      }
      return json({ ok: true, state: await awState(db, y, lg) });
    }
    if (m === 'POST' && path === 'reset') {
      // Clears testing data: practice games and brackets (every year) and test games with made-up teams.
      // body.year + body.all: also clears that tournament year's real games and brackets (rosters stay).
      const y = body.all && body.year && !isLg(body.year) && body.year !== 'TEST' ? String(body.year) : null;
      const W = "(test = 1 OR year = 'TEST'" + (y ? ' OR year = ?' : '') + ')';
      const bind = st => (y ? st.bind(y) : st);
      const c = await bind(db.prepare(`SELECT COUNT(*) AS g, SUM(year = 'TEST') AS t FROM games WHERE ${W}`)).first();
      const b = await bind(db.prepare(`SELECT COUNT(*) AS n FROM brackets WHERE (test = 1${y ? ' OR year = ?' : ''})`)).first();
      const counts = { games: c.g || 0, testGames: c.t || 0, brackets: b.n || 0 };
      if (body.dry) return json({ ok: true, counts });
      const R = (await db.prepare("SELECT team_id, players FROM rosters WHERE year = 'TEST'").all()).results;
      const st = [
        bind(db.prepare(`DELETE FROM events WHERE game_id IN (SELECT id FROM games WHERE ${W})`)),
        bind(db.prepare(`DELETE FROM games WHERE ${W}`)),
        bind(db.prepare(`DELETE FROM brackets WHERE (test = 1${y ? ' OR year = ?' : ''})`)),
        db.prepare("DELETE FROM rosters WHERE year = 'TEST'")
      ];
      for (const r of R) {
        st.push(db.prepare("DELETE FROM teams WHERE id = ? AND NOT EXISTS (SELECT 1 FROM rosters WHERE team_id = ? AND year <> 'TEST')").bind(r.team_id, r.team_id));
        for (const p of JSON.parse(r.players || '[]')) if (p >= NEW_ID_BASE) st.push(db.prepare('DELETE FROM players WHERE id = ?').bind(p));
      }
      st.push(db.prepare('DELETE FROM audit WHERE game_id NOT IN (SELECT id FROM games)'));
      await db.batch(st);
      return json({ ok: true, counts });
    }
    if (m === 'POST' && path === 'test/clear') {
      const R = (await db.prepare("SELECT team_id, players FROM rosters WHERE year = 'TEST'").all()).results;
      const tids = R.map(r => r.team_id), pids = R.flatMap(r => JSON.parse(r.players || '[]')).filter(p => p >= NEW_ID_BASE);
      const st = [db.prepare("DELETE FROM events WHERE game_id IN (SELECT id FROM games WHERE year = 'TEST')"), db.prepare("DELETE FROM games WHERE year = 'TEST'"), db.prepare("DELETE FROM rosters WHERE year = 'TEST'")];
      st.push(db.prepare('DELETE FROM audit WHERE game_id NOT IN (SELECT id FROM games)'));
      for (const t of tids) st.push(db.prepare("DELETE FROM teams WHERE id = ? AND NOT EXISTS (SELECT 1 FROM rosters WHERE team_id = ? AND year <> 'TEST')").bind(t, t));
      for (const p of pids) st.push(db.prepare('DELETE FROM players WHERE id = ?').bind(p));
      await db.batch(st);
      return json({ ok: true, teams: tids.length });
    }
    // Any write that names a league year must point at a league that exists
    const LG = isLg(body.year) ? await leagueRow(db, body.year) : null;
    if (isLg(body.year) && !LG) return err('League not found.', 404);
    if (m === 'POST' && path === 'roster/delete') {
      // body: {year, league, team_id}. Refused while the team has games or a bracket seed in that year and league.
      const y = String(body.year || ''), lg = body.league, tid = +body.team_id;
      if (!y || !lg || !tid) return err('Missing roster details.');
      const g = await db.prepare('SELECT COUNT(*) AS n FROM games WHERE year = ? AND league = ? AND (team_a = ? OR team_b = ?)').bind(y, lg, tid, tid).first();
      if (g.n) return err(`This team has ${g.n} game${g.n > 1 ? 's' : ''} set up. Delete ${g.n > 1 ? 'those games' : 'that game'} (or the bracket) first.`, 409);
      const bs = (await db.prepare('SELECT seeds FROM brackets WHERE year = ? AND league = ?').bind(y, lg).all()).results;
      if (bs.some(b => JSON.parse(b.seeds || '[]').includes(tid))) return err('This team is seeded in a bracket. Delete the bracket first.', 409);
      await db.prepare('DELETE FROM rosters WHERE year = ? AND league = ? AND team_id = ?').bind(y, lg, tid).run();
      return json({ ok: true });
    }
    if (m === 'POST' && path === 'roster') {
      // body: {year, league, team_id?, team_name, coach, players:[[pid|null, name, num?]]}
      const { year, league, team_name, coach } = body;
      if (!year || !league || !team_name || !Array.isArray(body.players)) return err('Missing roster details.');
      let tid = body.team_id;
      const stmts = [];
      if (!tid) { tid = await nextId(db, 'teams'); }
      stmts.push(db.prepare('INSERT OR REPLACE INTO teams (id, name) VALUES (?, ?)').bind(tid, team_name));
      let pidNext = await nextId(db, 'players');
      const pl = [], nums = {}, coda = [];
      for (const [pid0, name, num, cd] of body.players) {
        if (!name) continue;
        let pid = pid0;
        if (!pid) { pid = pidNext++; }
        stmts.push(db.prepare('INSERT OR REPLACE INTO players (id, name) VALUES (?, ?)').bind(pid, String(name).trim()));
        pl.push(pid);
        if (cd) coda.push(pid);
        if (num !== undefined && num !== null && num !== '') nums[pid] = String(num);
      }
      stmts.push(db.prepare('INSERT OR REPLACE INTO rosters (year, league, team_id, team_name, players, nums, coach, coda) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(String(year), league, tid, team_name, JSON.stringify(pl), JSON.stringify(nums), coach || null, coda.length ? JSON.stringify(coda) : null));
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
    if ((mm = path.match(/^game\/(\d+)\/(events|undo|nums|final|reopen|delete|period|settings|facebook|potg|keeper)$/))) {
      const id = +mm[1], act = mm[2];
      const g = await db.prepare('SELECT * FROM games WHERE id = ?').bind(id).first();
      if (!g) return err('Game not found.', 404);
      let who = String(request.headers.get('x-who') || ''); try { who = decodeURIComponent(who); } catch (e) { /* keep as sent */ } who = who.trim().slice(0, 40) || null;
      const sent = g.off_a != null ? 1 : 0;
      const log = (a, d, after = sent) => db.prepare('INSERT INTO audit (game_id, ts, who, act, after, detail) VALUES (?, ?, ?, ?, ?, ?)').bind(id, now, who, a, after, JSON.stringify(d || {}));
      if (act === 'events') {
        if (!g.team_a || !g.team_b) return err('This bracket game is waiting for its teams.', 409);
        if (g.status === 'final') return err('This game has already been submitted. Reopen it to make changes.', 409);
        const evs = (body.events || []).filter(e => e && e.cid && STATS.includes(e.stat) && (e.team === 'A' || e.team === 'B') && (TEAM_STATS.includes(e.stat) || +e.pid > 0));
        if (evs.length) {
          // plays added after the game was sent and reopened are corrections; log the ones not already saved
          const have = sent ? new Set((await db.prepare('SELECT cid FROM events WHERE game_id = ?').bind(id).all()).results.map(r => r.cid)) : new Set();
          await db.batch([...evs.map(e => db.prepare('INSERT OR IGNORE INTO events (game_id, team, pid, stat, half, ts, cid) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .bind(id, e.team, +e.pid, e.stat, String(e.half || '1'), +e.ts || now, String(e.cid))),
            ...(sent ? evs.filter(e => !have.has(String(e.cid))).map(e => log('add', { team: e.team, pid: +e.pid, stat: e.stat, half: String(e.half || '1') })) : [])]);
        }
        await db.prepare("UPDATE games SET status = CASE WHEN status = 'scheduled' THEN 'live' ELSE status END, updated = ? WHERE id = ?").bind(now, id).run();
        if (g.status === 'scheduled' && evs.length) ctx.waitUntil(gameAlert(db, id, 'live').catch(() => {}));
        return json({ ok: true, saved: evs.map(e => e.cid) });
      }
      if (act === 'keeper') {
        // the stat keeper's name, asked when a game is opened for scoring
        if (!who) return err('Enter your name.');
        const k = JSON.parse(g.keepers || '[]'); if (!k.includes(who)) { k.push(who); await db.prepare('UPDATE games SET keepers = ? WHERE id = ?').bind(JSON.stringify(k.slice(-10)), id).run(); }
        return json({ ok: true, keepers: k });
      }
      if (act === 'potg') {
        const p = body.pid == null ? null : +body.pid;
        if (p != null) { const o = await gameOut(db, g, false); if (!o.box.some(r => r[0] === p)) return err('Pick a player who played in this game.'); }
        await db.prepare('UPDATE games SET potg = ?, updated = ? WHERE id = ?').bind(p, now, id).run();
        return json({ ok: true });
      }
      if (act === 'undo') {
        if (g.status === 'final') return err('This game has already been submitted. Reopen it to make changes.', 409);
        const ev = await db.prepare('SELECT * FROM events WHERE game_id = ? AND cid = ?').bind(id, String(body.cid)).first();
        await db.prepare('UPDATE events SET del = 1 WHERE game_id = ? AND cid = ?').bind(id, String(body.cid)).run();
        if (ev && !ev.del) await log('del', { team: ev.team, pid: ev.pid, stat: ev.stat, half: ev.half, at: ev.ts }).run();
        await db.prepare('UPDATE games SET updated = ? WHERE id = ?').bind(now, id).run();
        return json({ ok: true });
      }
      if (act === 'nums') {
        const tid = body.team === 'A' ? g.team_a : g.team_b;
        const r = await db.prepare('SELECT nums FROM rosters WHERE year = ? AND league = ? AND team_id = ?').bind(g.year, g.league, tid).first();
        if (!r) return err('Roster not found.', 404);
        const nums = JSON.parse(r.nums || '{}');
        const v = String(body.num || '').replace(/\D/g, '').slice(0, 2);
        const was = nums[body.pid] || '';
        if (v) nums[body.pid] = v; else delete nums[body.pid];
        if (was !== v) await log('nums', { team: body.team, pid: +body.pid, from: was, to: v }).run();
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
        await log('final', { a: offA, b: offB, prev: sent ? [g.off_a, g.off_b] : null }).run();
        const warn = g.slot_a ? await resolveBracket(db, g.year, g.league, g.test) : [];
        ctx.waitUntil(gameAlert(db, id, 'final').catch(() => {}));
        return json({ ok: true, warn });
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
        await log('reopen', { a: g.off_a, b: g.off_b, why: String(body.why || '').trim().slice(0, 200) }, 1).run();
        const warn = g.slot_a ? await resolveBracket(db, g.year, g.league, g.test) : [];
        return json({ ok: true, warn });
      }
      if (act === 'delete') {
        if (g.slot_a) return err('This game is part of a bracket. Delete the whole bracket instead.', 409);
        if (!g.test && g.status === 'final') return err('Submitted games can’t be deleted. Reopen it first.', 409);
        await db.batch([db.prepare('DELETE FROM events WHERE game_id = ?').bind(id), db.prepare('DELETE FROM audit WHERE game_id = ?').bind(id), db.prepare('DELETE FROM games WHERE id = ?').bind(id)]);
        return json({ ok: true });
      }
    }
    return err('Not found.', 404);
  } catch (e) {
    return err('Server error: ' + (e && e.message || e), 500);
  }
}
