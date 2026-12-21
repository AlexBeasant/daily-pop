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
    if (req.method !== 'POST') return bad('POST only', 405);
    let body; try { body = await req.json() } catch (e) { return bad('bad json') }
    SECRET = env.SECRET || ''; if (SECRET.length < 8) return bad('server secret not set', 500);
    const db = env.DB; if (!db) return bad('database not connected', 500);
    await init(db);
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
