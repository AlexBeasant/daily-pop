// Daily Pop API: Cloudflare Worker + D1 (binding name: DB)
// Holds each day's pop point on the server, so it can't be read from the game's code.
// Endpoints (all POST, JSON): /api/play /api/pump /api/bank /api/league/create /api/league/join /api/league/leave /api/league/info /api/league
// Tables are created automatically on first request.
// Setup: bind a D1 database as DB, and add a secret variable named SECRET (any long random text).

let SECRET = ''; // set from the Worker's private SECRET variable (Settings > Variables and Secrets). Never put it in this file.
const LAUNCH_UTC = Date.UTC(2026, 11, 21);
const MAX_PLAYS_PER_IP_PER_DAY = 40;
const MAX_LEAGUE_MEMBERS = 200;

const value = k => k * 10 + Math.floor(k * k / 2);

function seedFrom(str) { let h = 1779033703 ^ str.length; for (let i = 0; i < str.length; i++) { h = Math.imul(h ^ str.charCodeAt(i), 3432918353); h = h << 13 | h >>> 19 } h = Math.imul(h ^ h >>> 16, 2246822507); h = Math.imul(h ^ h >>> 13, 3266489909); return (h ^ h >>> 16) >>> 0 }
function rng(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 } }
function popAtFor(date) {
  const r = rng(seedFrom(SECRET + '|' + date)); r();
  const z = Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  return Math.max(4, Math.min(80, Math.round(Math.exp(Math.log(20) + .55 * z))));
}

const HEADERS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST,GET,OPTIONS', 'access-control-allow-headers': 'content-type', 'content-type': 'application/json', 'cache-control': 'no-store' };
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: HEADERS });
const bad = (msg, s = 400) => J({ error: msg }, s);

const okDate = d => {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const t = Date.parse(d + 'T00:00:00Z'); if (isNaN(t)) return false;
  const todayUtc = Math.floor(Date.now() / 864e5) * 864e5;
  return Math.abs(t - todayUtc) <= 864e5 && t >= LAUNCH_UTC - 864e5; // players' local dates are within a day of UTC
};
const okDev = d => typeof d === 'string' && /^[a-z0-9]{12,40}$/.test(d);
const okCode = c => typeof c === 'string' && /^[A-Z0-9]{6}$/.test(c);
const cleanName = s => String(s || '').replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 20);

// ---- anonymous play counter, shared by all the games ----
// Keeps one running total per day, game, event and source, plus a separate total per country (worked out by Cloudflare).
// No visitor ID, no cookie, no IP address, no city, no times of day.
const GAMES = { padel: 'Padel Rush', downhill: 'Daft Downhill' };
const EVENTS = ['open', 'solo', 'blitz', 'live', 'tutorial', 'finish'];
const CLIP_ROBOT = 'dailypopcliprobot0001';
async function tally(db, b, country) {
  if (!Object.hasOwn(GAMES, b.game) || !EVENTS.includes(b.event)) return bad('bad event');
  const day = new Date().toISOString().slice(0, 10);
  let src = String(b.src || 'direct').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16) || 'direct';
  if (b.event !== 'open') src = 'all'; // where people came from is only counted when the game opens
  else { const known = (await db.prepare(`SELECT DISTINCT src FROM tally WHERE day=? AND game=? AND event='open'`).bind(day, b.game).all()).results.map(r => r.src); if (known.length >= 30 && !known.includes(src)) src = 'other' }
  const add = db.prepare('INSERT INTO tally(day, game, event, src, n) VALUES(?,?,?,?,1) ON CONFLICT(day, game, event, src) DO UPDATE SET n=n+1');
  const todo = [add.bind(day, b.game, b.event, src)];
  if (b.event === 'open') todo.push(add.bind(day, b.game, 'country', /^[A-Z]{2}$/.test(country || '') ? country : 'XX'));
  await db.batch(todo);
  return J({ ok: true });
}
async function stats(db) {
  const from = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10), out = {};
  const rows = (await db.prepare('SELECT day, game, event, src, n FROM tally WHERE day>=? ORDER BY day DESC').bind(from).all()).results;
  for (const g in GAMES) {
    const days = {}, sources = {}, countries = {};
    for (const r of rows) { if (r.game !== g) continue; if (r.event === 'country') { countries[r.src] = (countries[r.src] || 0) + r.n; continue } const d = days[r.day] ??= { opens: 0, matches: 0, finished: 0 };
      if (r.event === 'open') { d.opens += r.n; sources[r.src] = (sources[r.src] || 0) + r.n } else if (r.event === 'finish') d.finished += r.n; else if (r.event !== 'tutorial') d.matches += r.n }
    if (Object.keys(days).length) out[g] = { name: GAMES[g], days, sources, countries };
  }
  const pop = (await db.prepare(`SELECT date, COUNT(*) n FROM plays WHERE status!='play' AND dev!=? AND date>=? GROUP BY date ORDER BY date DESC`).bind(CLIP_ROBOT, from).all()).results;
  return { games: out, dailyPop: Object.fromEntries(pop.map(r => [r.date, r.n])) };
}
function statsPage(s) {
  const nice = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const table = (head, rows) => `<table><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`;
  const names = new Intl.DisplayNames(['en-GB'], { type: 'region' }), land = c => { if (c === 'XX' || c === 'T1') return 'Unknown'; try { return names.of(c) } catch (e) { return c } };
  const sum = (o, k) => Object.values(o).reduce((a, d) => a + d[k], 0);
  const games = Object.values(s.games).map(g => `<section><h2>${g.name}</h2><p class="big"><b>${sum(g.days, 'matches')}</b> matches from <b>${sum(g.days, 'opens')}</b> visits</p>
    ${table(['Day', 'Visits', 'Matches', 'Finished'], Object.entries(g.days).map(([d, v]) => [nice(d), v.opens, v.matches, v.finished]))}
    <h3>Where visits came from</h3>${table(['Source', 'Visits'], Object.entries(g.sources).sort((a, b) => b[1] - a[1]))}
    <h3>Countries</h3>${table(['Country', 'Visits'], Object.entries(g.countries).sort((a, b) => b[1] - a[1]).map(([c, n]) => [land(c), n]))}</section>`).join('') || '<section><h2>Padel Rush</h2><p>Nothing counted yet. Open the game once, then refresh this page.</p></section>';
  const pop = Object.entries(s.dailyPop);
  return `<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Game stats</title><style>
  body{margin:0;background:#0b7f92;color:#1b1440;font:17px/1.45 system-ui,sans-serif}main{max-width:620px;margin:auto;padding:24px 16px}h1{color:#fff;font-size:34px;margin:0 0 4px}main>p{color:#fff;margin:0 0 18px}section{background:#fff;border-radius:18px;padding:18px;margin-bottom:16px}h2{margin:0 0 6px;font-size:24px}h3{margin:18px 0 4px;font-size:17px}.big{margin:0 0 10px}.big b{font-size:26px;color:#c0142a}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{text-align:right;padding:7px 4px;border-top:1px solid #dfe5ee}th{border:0;font-size:14px}th:first-child,td:first-child{text-align:left}</style>
  <main><h1>Game stats</h1><p>Last 30 days, days run midnight to midnight UK winter time. Totals only: nobody is identified.</p>${games}
  <section><h2>Daily Pop</h2>${pop.length ? table(['Day', 'Players finished'], pop.map(([d, n]) => [nice(d), n])) : '<p>No players in the last 30 days.</p>'}</section></main></html>`;
}

let ready = false;
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS plays(date TEXT NOT NULL, dev TEXT NOT NULL, ip TEXT, k INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'play', score INTEGER NOT NULL DEFAULT 0, ts INTEGER, PRIMARY KEY(date, dev))`),
    db.prepare(`CREATE INDEX IF NOT EXISTS plays_by_date ON plays(date, status, score)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS plays_by_ip ON plays(date, ip)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS leagues(code TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS members(code TEXT NOT NULL, dev TEXT NOT NULL, name TEXT NOT NULL, joined INTEGER, PRIMARY KEY(code, dev))`),
    db.prepare(`CREATE INDEX IF NOT EXISTS members_by_dev ON members(dev)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS tally(day TEXT NOT NULL, game TEXT NOT NULL, event TEXT NOT NULL, src TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(day, game, event, src))`),
  ]);
  ready = true;
}

async function ipHash(req) {
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SECRET + ip));
  return [...new Uint8Array(buf)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}

const getPlay = (db, date, dev) => db.prepare('SELECT k, status, score FROM plays WHERE date=? AND dev=?').bind(date, dev).first();

async function world(db, date, me) {
  const popAt = popAtFor(date);
  const r = await db.prepare(`SELECT COUNT(*) n,
      SUM(CASE WHEN status='pop' THEN 1 ELSE 0 END) popped,
      SUM(CASE WHEN status='bank' AND k=?1 THEN 1 ELSE 0 END) perfect,
      SUM(CASE WHEN score < ?2 THEN 1 ELSE 0 END) below,
      SUM(CASE WHEN status='bank' AND score<200 THEN 1 ELSE 0 END) b1,
      SUM(CASE WHEN score>=200 AND score<400 THEN 1 ELSE 0 END) b2,
      SUM(CASE WHEN score>=400 AND score<600 THEN 1 ELSE 0 END) b3,
      SUM(CASE WHEN score>=600 AND score<900 THEN 1 ELSE 0 END) b4,
      SUM(CASE WHEN score>=900 THEN 1 ELSE 0 END) b5,
      MAX(score) best
    FROM plays WHERE date=?3 AND status!='play'`).bind(popAt - 1, me.score, date).first();
  const n = r.n || 0, others = Math.max(0, n - 1);
  return {
    players: n, popped: r.popped || 0, perfect: r.perfect || 0, best: r.best || 0,
    beat: me.status === 'pop' ? 0 : (others ? Math.round(100 * (r.below || 0) / others) : 100),
    hist: [r.popped || 0, r.b1 || 0, r.b2 || 0, r.b3 || 0, r.b4 || 0, r.b5 || 0],
  };
}

async function finished(db, date, p) {
  return { k: p.k, status: p.status, score: p.score, popAt: popAtFor(date), world: await world(db, date, p) };
}

function weekDates(date) {
  const t = Date.parse(date + 'T00:00:00Z'); const dow = (new Date(t).getUTCDay() + 6) % 7; // Monday = 0
  const mon = t - dow * 864e5; const out = [];
  for (let i = -7; i < 7; i++) out.push(new Date(mon + i * 864e5).toISOString().slice(0, 10));
  return { last: out.slice(0, 7), this: out.slice(7) };
}

async function leagueTable(db, code, dev, date) {
  const lg = await db.prepare('SELECT name FROM leagues WHERE code=?').bind(code).first();
  if (!lg) return null;
  const w = weekDates(date);
  const all = [...w.last, ...w.this];
  const mem = await db.prepare('SELECT dev, name FROM members WHERE code=? ORDER BY joined LIMIT ?').bind(code, MAX_LEAGUE_MEMBERS).all();
  const devs = mem.results.map(m => m.dev);
  const rows = devs.length ? (await db.prepare(`SELECT p.dev, p.date, p.status, p.score FROM plays p JOIN members m ON m.dev=p.dev AND m.code=?1
      WHERE p.date IN (${all.map((_, i) => '?' + (i + 2)).join(',')}) AND p.status!='play'`).bind(code, ...all).all()).results : [];
  const me = await getPlay(db, date, dev);
  const iPlayed = !!(me && me.status !== 'play');
  const table = mem.results.map(m => {
    let week = 0, days = 0, last = 0, today = null;
    for (const r of rows) {
      if (r.dev !== m.dev) continue;
      if (w.this.includes(r.date)) {
        if (r.date === date) { today = iPlayed ? { status: r.status, score: r.score } : { status: 'hidden' }; if (!iPlayed) continue }
        if (r.date <= date) { week += r.score; days++ }
      } else last += r.score;
    }
    return { name: m.name, me: m.dev === dev, week, days, today, last };
  });
  table.sort((a, b) => b.week - a.week || b.days - a.days || a.name.localeCompare(b.name));
  const lastTop = [...table].sort((a, b) => b.last - a.last)[0];
  return { code, name: lg.name, iPlayed, rows: table.map(({ last, ...r }) => r), champ: lastTop && lastTop.last > 0 ? lastTop.name : null };
}

function newCode() { const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; const b = crypto.getRandomValues(new Uint8Array(6)); return [...b].map(x => A[x % A.length]).join('') }

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: HEADERS });
    const url = new URL(req.url);
    if (url.pathname === '/api/health') return J({ ok: true });
    if (req.method === 'GET' && (url.pathname === '/stats' || url.pathname === '/api/stats')) {
      if (!env.DB) return bad('database not connected', 500);
      try { await init(env.DB); const s = await stats(env.DB); return url.pathname === '/stats' ? new Response(statsPage(s), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } }) : J(s) }
      catch (e) { return bad('server error: ' + (e && e.message || e), 500) }
    }
    if (req.method !== 'POST') return bad('POST only', 405);
    let body; try { body = await req.json() } catch (e) { return bad('bad json') }
    SECRET = env.SECRET || ''; if (SECRET.length < 8) return bad('server secret not set', 500);
    const db = env.DB; if (!db) return bad('database not connected', 500);
    await init(db);
    if (url.pathname === '/api/tally') { try { return await tally(db, body || {}, (req.cf && req.cf.country) || req.headers.get('cf-ipcountry')) } catch (e) { return bad('server error', 500) } }
    const { date, dev } = body;
    if (!okDev(dev)) return bad('bad device');
    try {
      switch (url.pathname) {
        case '/api/play': {
          if (!okDate(date)) return bad('bad date');
          const p = await getPlay(db, date, dev);
          if (!p) return J({ k: 0, status: 'new' });
          if (p.status === 'play') return J({ k: p.k, status: 'play' });
          return J(await finished(db, date, p));
        }
        case '/api/pump': {
          if (!okDate(date)) return bad('bad date');
          let p = await getPlay(db, date, dev);
          if (!p) {
            const ip = await ipHash(req);
            const c = await db.prepare('SELECT COUNT(*) n FROM plays WHERE date=? AND ip=?').bind(date, ip).first();
            if (c.n >= MAX_PLAYS_PER_IP_PER_DAY) return bad('Too many balloons from this connection today', 429);
            await db.prepare(`INSERT OR IGNORE INTO plays(date, dev, ip, k, status, score, ts) VALUES(?,?,?,0,'play',0,?)`).bind(date, dev, ip, Date.now()).run();
            p = await getPlay(db, date, dev);
          }
          if (p.status !== 'play') return J(await finished(db, date, p));
          const nk = p.k + 1;
          if (nk >= popAtFor(date)) {
            const u = await db.prepare(`UPDATE plays SET k=?, status='pop', score=0, ts=? WHERE date=? AND dev=? AND status='play' AND k=?`).bind(nk, Date.now(), date, dev, p.k).run();
            if (!u.meta.changes) { const q = await getPlay(db, date, dev); return J(q.status === 'play' ? { k: q.k, status: 'play' } : await finished(db, date, q)) }
            return J(await finished(db, date, { k: nk, status: 'pop', score: 0 }));
          }
          const u = await db.prepare('UPDATE plays SET k=?, ts=? WHERE date=? AND dev=? AND status=\'play\' AND k=?').bind(nk, Date.now(), date, dev, p.k).run();
          if (!u.meta.changes) { const q = await getPlay(db, date, dev); return J(q.status === 'play' ? { k: q.k, status: 'play' } : await finished(db, date, q)) }
          return J({ k: nk, status: 'play' });
        }
        case '/api/bank': {
          if (!okDate(date)) return bad('bad date');
          const p = await getPlay(db, date, dev);
          if (!p || p.k < 1) return bad('nothing to bank');
          if (p.status === 'play') await db.prepare(`UPDATE plays SET status='bank', score=?, ts=? WHERE date=? AND dev=? AND status='play'`).bind(value(p.k), Date.now(), date, dev).run();
          return J(await finished(db, date, await getPlay(db, date, dev)));
        }
        case '/api/league/create': {
          const name = cleanName(body.league), player = cleanName(body.player);
          if (!name || !player) return bad('league and player names needed');
          const n = await db.prepare('SELECT COUNT(*) n FROM members WHERE dev=?').bind(dev).first();
          if (n.n >= 20) return bad('You are in too many leagues');
          let code; for (let i = 0; i < 5; i++) { code = newCode(); const r = await db.prepare('INSERT OR IGNORE INTO leagues(code, name, created) VALUES(?,?,?)').bind(code, name, Date.now()).run(); if (r.meta.changes) break; code = null }
          if (!code) return bad('try again', 500);
          await db.prepare('INSERT OR REPLACE INTO members(code, dev, name, joined) VALUES(?,?,?,?)').bind(code, dev, player, Date.now()).run();
          return J({ code, name });
        }
        case '/api/league/info': {
          const code = String(body.code || '').toUpperCase(); if (!okCode(code)) return bad('bad code');
          const lg = await db.prepare('SELECT name FROM leagues WHERE code=?').bind(code).first();
          if (!lg) return bad('league not found', 404);
          const c = await db.prepare('SELECT COUNT(*) n FROM members WHERE code=?').bind(code).first();
          const mine = await db.prepare('SELECT 1 x FROM members WHERE code=? AND dev=?').bind(code, dev).first();
          return J({ code, name: lg.name, members: c.n, joined: !!mine });
        }
        case '/api/league/join': {
          const code = String(body.code || '').toUpperCase(), player = cleanName(body.player);
          if (!okCode(code) || !player) return bad('code and name needed');
          const lg = await db.prepare('SELECT name FROM leagues WHERE code=?').bind(code).first();
          if (!lg) return bad('league not found', 404);
          const c = await db.prepare('SELECT COUNT(*) n FROM members WHERE code=?').bind(code).first();
          if (c.n >= MAX_LEAGUE_MEMBERS) return bad('league is full');
          await db.prepare('INSERT INTO members(code, dev, name, joined) VALUES(?,?,?,?) ON CONFLICT(code, dev) DO UPDATE SET name=excluded.name').bind(code, dev, player, Date.now()).run();
          return J({ code, name: lg.name });
        }
        case '/api/league/leave': {
          const code = String(body.code || '').toUpperCase(); if (!okCode(code)) return bad('bad code');
          await db.prepare('DELETE FROM members WHERE code=? AND dev=?').bind(code, dev).run();
          return J({ ok: true });
        }
        case '/api/league': {
          if (!okDate(date)) return bad('bad date');
          const codes = (Array.isArray(body.codes) ? body.codes : [body.code]).map(c => String(c || '').toUpperCase()).filter(okCode).slice(0, 10);
          const out = [];
          for (const c of codes) { const t = await leagueTable(db, c, dev, date); if (t) out.push(t) }
          return J({ leagues: out });
        }
      }
      return bad('not found', 404);
    } catch (e) {
      return bad('server error: ' + (e && e.message || e), 500);
    }
  },
};
