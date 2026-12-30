// Looking for a Team (LFT): players without a team sign up; coaches and teams can see the list.
// Public reads never include contact details or CODA/SODA status. Officer views need header x-pin
// (ADMIN_PIN, or STAT_PIN until ADMIN_PIN is set), same as the stats API.
// Kept separate from /api/[[path]].js on purpose.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lft (id INTEGER PRIMARY KEY AUTOINCREMENT, season TEXT, created INTEGER, name TEXT, league TEXT, city TEXT, state TEXT, region TEXT, position TEXT, height TEXT, teams TEXT, note TEXT, role TEXT, contact_method TEXT, contact TEXT, coda TEXT, status TEXT DEFAULT 'open', team TEXT, updated INTEGER)`,
  `CREATE TABLE IF NOT EXISTS lft_interest (id INTEGER PRIMARY KEY AUTOINCREMENT, lft_id INTEGER, created INTEGER, name TEXT, team TEXT, contact TEXT, msg TEXT, done INTEGER DEFAULT 0)`
];
let ready = false;
const isEmail = v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const err = (m, s = 400) => json({ error: m }, s);
const cut = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const IN_REGION = ['AK', 'WA', 'ID', 'MT', 'OR', 'UT', 'NorCal']; // Article 3 (Reno NV and Fresno CA also count; see region field)
const ROLES = ['player', 'player-coach', 'player-manager', 'coach-only'];
const STATUSES = ['open', 'taken', 'hidden'];

function season() { const d = new Date(); const y = d.getUTCFullYear(); return String(d.getUTCMonth() >= 6 ? y + 1 : y); }
function publicRow(r) {
  return { id: r.id, name: r.name, league: r.league, city: r.city, state: r.state, region: r.region, position: r.position, height: r.height, teams: r.teams, note: r.note, role: r.role, status: r.status, team: r.status === 'taken' ? r.team : '', created: r.created };
}

export async function onRequest({ request, env, params, waitUntil }) {
  if (!env.DB) return err('The database is not connected yet.', 503);
  const db = env.DB;
  if (!ready) {
    await db.batch(SCHEMA.map(q => db.prepare(q)));
    try { await db.prepare('ALTER TABLE lft ADD COLUMN email TEXT').run(); } catch (e) { /* already added */ }
    ready = true;
  }
  const parts = [].concat(params.path || []).filter(Boolean);
  const m = request.method;
  const pin = String(request.headers.get('x-pin') || '').trim();
  const adminPin = String(env.ADMIN_PIN || env.STAT_PIN || '').trim();
  const isAdmin = !!adminPin && pin === adminPin;
  const body = async () => { try { return await request.json(); } catch (e) { return {}; } };

  // Public list
  if (m === 'GET' && parts.length === 0) {
    const s = new URL(request.url).searchParams.get('season') || season();
    const r = await db.prepare(`SELECT * FROM lft WHERE season = ? AND status IN ('open','taken') ORDER BY league, status, created`).bind(s).all();
    return json({ season: s, players: (r.results || []).map(publicRow) });
  }
  // Sign up
  if (m === 'POST' && parts.length === 0) {
    const b = await body();
    if (b.website) return json({ ok: true }); // honeypot
    const name = cut(b.name, 80), league = b.league === 'W' ? 'W' : b.league === 'M' ? 'M' : '';
    const email = cut(b.email, 120), contact = cut(b.contact, 120);
    if (!name || !league || !email) return err('Name, men’s or women’s, and email are required.');
    if (!isEmail(email)) return err('Please enter a valid email address.');
    if (!b.consent) return err('Please agree to have your name shown on the list.');
    const state = cut(b.state, 20), region = IN_REGION.includes(state) || /reno|fresno/i.test(b.city || '') ? 'in' : 'out';
    const role = ROLES.includes(b.role) ? b.role : 'player';
    const s = season();
    const dup = await db.prepare('SELECT id FROM lft WHERE season = ? AND lower(name) = lower(?) AND league = ?').bind(s, name, league).first();
    if (dup) return err('You’re already on the list for this season. Contact the NWADB Secretary to change your listing.');
    const now = Date.now();
    await db.prepare(`INSERT INTO lft (season, created, name, league, city, state, region, position, height, teams, note, role, contact_method, contact, email, coda, status, updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'open', ?)`)
      .bind(s, now, name, league, cut(b.city, 60), state, region, cut(b.position, 40), cut(b.height, 12), cut(b.teams, 160), cut(b.note, 400), role, contact ? cut(b.contact_method, 20) : '', contact, email, ['deaf', 'coda', 'soda'].includes(b.coda) ? b.coda : 'deaf', now).run();
    return json({ ok: true });
  }
  // A coach or team says they're interested in a player
  if (m === 'POST' && parts.length === 2 && parts[1] === 'interest') {
    const b = await body();
    if (b.website) return json({ ok: true });
    const id = +parts[0], name = cut(b.name, 80), contact = cut(b.contact, 120);
    if (!id || !name || !contact) return err('Your name and contact are required.');
    const row = await db.prepare('SELECT id, name, league, city, state, role, contact_method, contact, email FROM lft WHERE id = ? AND status = \'open\'').bind(id).first();
    if (!row) return err('That player is no longer available.', 404);
    const team = cut(b.team, 80), msg = cut(b.msg, 400);
    await db.prepare('INSERT INTO lft_interest (lft_id, created, name, team, contact, msg) VALUES (?,?,?,?,?,?)').bind(id, Date.now(), name, team, contact, msg).run();
    // Email the officers through a Google Apps Script web app, if one is set up
    if (env.LFT_NOTIFY_URL) {
      const send = fetch(env.LFT_NOTIFY_URL, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({
        secret: env.LFT_NOTIFY_SECRET || '', type: 'interest',
        player: { name: row.name, league: row.league === 'W' ? 'Women' : 'Men', city: row.city, state: row.state, role: row.role, contact_method: row.email ? 'Email' : row.contact_method, contact: row.email || row.contact, other: row.email && row.contact ? (row.contact_method + ': ' + row.contact) : '' },
        coach: { name, team, contact, msg } }) }).catch(() => {});
      if (waitUntil) waitUntil(send); else await send;
    }
    return json({ ok: true });
  }
  // Officer views
  if (parts[0] === 'admin') {
    if (!isAdmin) return err('Officer PIN required.', 401);
    if (m === 'GET') {
      const s = new URL(request.url).searchParams.get('season') || season();
      const p = await db.prepare('SELECT * FROM lft WHERE season = ? ORDER BY league, created').bind(s).all();
      const i = await db.prepare('SELECT x.* FROM lft_interest x JOIN lft l ON l.id = x.lft_id WHERE l.season = ? ORDER BY x.created DESC').bind(s).all();
      return json({ season: s, players: p.results || [], interest: i.results || [] });
    }
    if (m === 'POST' && parts[1] && parts[2] === 'status') {
      const b = await body(); const st = STATUSES.includes(b.status) ? b.status : null;
      if (!st) return err('Bad status.');
      await db.prepare('UPDATE lft SET status = ?, team = ?, updated = ? WHERE id = ?').bind(st, cut(b.team, 80), Date.now(), +parts[1]).run();
      return json({ ok: true });
    }
    if (m === 'POST' && parts[1] === 'interest' && parts[2] && parts[3] === 'done') {
      await db.prepare('UPDATE lft_interest SET done = 1 WHERE id = ?').bind(+parts[2]).run();
      return json({ ok: true });
    }
    if (m === 'DELETE' && parts[1]) {
      await db.batch([db.prepare('DELETE FROM lft_interest WHERE lft_id = ?').bind(+parts[1]), db.prepare('DELETE FROM lft WHERE id = ?').bind(+parts[1])]);
      return json({ ok: true });
    }
  }
  return err('Not found.', 404);
}
