// Thunderpop Chess server: serves the page and referees online games.
// Every move is checked here, so a tampered page cannot cheat. Games live in memory: a restart ends them.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import chess from 'chess.js';
const { Chess } = chess;

// Netlify serves everything in /public itself, so only online games reach this server.
export const config = { path: '/play' };
const PORT = process.env.PORT || 3000, GRACE = +process.env.GRACE_MS || 60000;
const PUB = path.resolve('public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.woff2': 'font/woff2' };

const server = http.createServer((q, r) => {
  let p; try { p = decodeURIComponent(q.url.split('?')[0]); } catch { r.writeHead(400); return r.end(); }
  if (p === '/') p = '/index.html';
  const f = path.join(PUB, p);
  if (!f.startsWith(PUB + path.sep) || !TYPES[path.extname(f)]) { r.writeHead(404); return r.end(); }
  fs.readFile(f, (e, d) => { r.writeHead(e ? 404 : 200, e ? {} : { 'Content-Type': TYPES[path.extname(f)] }); r.end(e ? '' : d); });
});
const wss = new WebSocketServer({ server, path: '/play', maxPayload: 1024 });
const rooms = new Map();
// Family Pack unlock codes, from the PACK_CODES setting: separate them with commas, eight characters or more each.
const CODES = new Set((process.env.PACK_CODES || '').toUpperCase().split(',').map(c => c.trim()).filter(c => c.length >= 8));
// Paddle, from three Netlify settings. The API key stays on this server and is never sent to the page.
// Pasted values often carry stray spaces, quotes or invisible characters, so those are removed.
const setting = n => String(process.env[n] || '').replace(/[^\x21-\x7e]/g, '').replace(/^["'`]+|["'`,;]+$/g, '').replace(new RegExp('^' + n + '='), '');
const TOKEN = setting('PADDLE_CLIENT_TOKEN'), PRICE = setting('PADDLE_PRICE_ID'), KEY = setting('PADDLE_API_KEY');
const PADDLE = KEY.startsWith('pdl_sdbx') ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com';
const shopOpen = () => /^(live|test)_/.test(TOKEN) && PRICE.startsWith('pri_') && !!KEY;
// Says what is wrong with each setting, never what it contains.
function health() {
  const say = (v, good, others) => !v ? 'missing' : good.test(v) ? 'ok' : Object.keys(others).find(k => v.startsWith(k)) ? 'this is the ' + others[Object.keys(others).find(k => v.startsWith(k))] : 'wrong start';
  const kinds = { pri_: 'price ID', pro_: 'product ID', live_: 'client token', test_: 'sandbox client token', pdl_: 'API key', ctkn_: 'ID of the client token, not the token', apikey_: 'ID of the API key, not the key' };
  const h = { PADDLE_PRICE_ID: say(PRICE, /^pri_/, kinds), PADDLE_CLIENT_TOKEN: say(TOKEN, /^(live|test)_/, kinds), PADDLE_API_KEY: say(KEY, /^(?!pri_|pro_|live_|test_|ctkn_|apikey_)/, kinds), PACK_CODES: CODES.size ? 'ok' : 'missing' };
  if (h.PADDLE_PRICE_ID === 'ok' && !/^pri_[a-z0-9]{26}$/.test(PRICE)) h.PADDLE_PRICE_ID = 'looks cut short or has extra characters';
  if (h.PADDLE_CLIENT_TOKEN === 'ok' && TOKEN.length < 20) h.PADDLE_CLIENT_TOKEN = 'looks cut short';
  return h;
}
async function order(id) {
  if (!shopOpen() || !/^txn_[a-z0-9]{26}$/.test(id)) return { ok: false };
  try {
    const r = await fetch(`${PADDLE}/transactions/${id}?include=adjustments`, { headers: { Authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(8000) });
    if (r.status === 404 || r.status === 400) return { ok: false };
    if (!r.ok) { console.error('Paddle answered', r.status, '- check PADDLE_API_KEY and its permissions'); return { busy: true }; }
    const { data } = await r.json();
    const ours = (data.items || []).some(i => (i.price && i.price.id || i.price_id) === PRICE);
    const refunded = (data.adjustments || []).some(a => ['refund', 'chargeback'].includes(a.action) && a.status === 'approved');
    if (ours && refunded) return { ok: false, refunded: true };
    if (ours && !['paid', 'completed'].includes(data.status)) return { busy: true };
    return { ok: ours };
  } catch (e) { console.error('Paddle could not be reached:', e.message); return { busy: true }; }
}
const LET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode = () => { let c; do c = Array.from(crypto.randomBytes(5), b => LET[b % LET.length]).join(''); while (rooms.has(c)); return c; };
const send = (p, m) => { if (p && p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(m)); };
const num = v => Math.max(0, Math.min(11, v | 0));

function start(room, side) {
  send(room[side], { t: 'start', code: room.code, color: side, opp: room[side === 'w' ? 'b' : 'w'].nick, moves: room.moves });
}
function seat(room, side, ws, m) {
  room[side] = { ws, pid: m.pid, nick: [num(m.nick && m.nick[0]), num(m.nick && m.nick[1])] };
  ws.room = room; ws.side = side;
}
function drop(room) { clearTimeout(room.timer); rooms.delete(room.code); }
function leave(ws, now) {
  const room = ws.room, side = ws.side; if (!room) return;
  ws.room = null;
  if (room[side].ws !== ws) return;              // already replaced by a reconnect
  if (!room.w || !room.b) return drop(room);     // nobody had joined yet
  if (room.over) return drop(room);
  const other = room[side === 'w' ? 'b' : 'w'];
  const end = () => { room.over = true; send(other, { t: 'resign', who: side }); drop(room); };
  if (now) return end();
  room[side].ws = null; send(other, { t: 'gone' });
  clearTimeout(room.timer); room.timer = setTimeout(end, GRACE);
}
function join(ws, room, m) {
  const side = room.w ? 'b' : 'w'; seat(room, side, ws, m); room.open = false; start(room, 'w'); start(room, 'b');
}
function host(ws, m, quick) {
  const room = { code: newCode(), open: quick, game: new Chess(), moves: [], over: false };
  rooms.set(room.code, room); seat(room, Math.random() < .5 ? 'w' : 'b', ws, m); send({ ws }, { t: 'wait', code: room.code, quick });
}

wss.on('connection', ws => {
  ws.alive = true; ws.on('pong', () => ws.alive = true);
  let tokens = 20; const refill = setInterval(() => tokens = Math.min(20, tokens + 5), 1000);
  ws.on('message', raw => {
    if (--tokens < 0) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.pid !== 'string' || m.pid.length < 8 || m.pid.length > 64) return;
    if (m.t === 'shop') return send({ ws }, shopOpen() ? { t: 'shop', token: TOKEN, price: PRICE } : { t: 'shop' });
    if (m.t === 'check') { if ((ws.orders = (ws.orders || 0) + 1) > 3) return;
      const h = health(), done = paddle => send({ ws }, { t: 'check', v: 3, settings: h, paddle });
      if (!KEY) return done('not asked');
      return fetch(PADDLE + '/transactions/txn_' + '0'.repeat(26) + '?include=adjustments', { headers: { Authorization: 'Bearer ' + KEY }, signal: AbortSignal.timeout(8000) })
        .then(r => done(r.status === 404 || r.status === 400 ? 'key accepted' : r.status === 403 || r.status === 401 ? 'key refused, or a permission is missing' : 'answered ' + r.status), () => done('not reachable')); }
    if (m.t === 'order') { if ((ws.orders = (ws.orders || 0) + 1) > 3) return; return order(String(m.id)).then(a => send({ ws }, { t: 'order', ...a })); }
    if (m.t === 'unlock') return send({ ws }, { t: 'unlock', ok: CODES.has(String(m.code).toUpperCase()) });
    const room = ws.room, err = text => send({ ws }, { t: 'error', text });
    if (['quick', 'host', 'join'].includes(m.t)) leave(ws, true);
    if (m.t === 'quick') {
      const r = [...rooms.values()].find(r => r.open && (r.w || r.b).pid !== m.pid);
      return r ? join(ws, r, m) : host(ws, m, true);
    }
    if (m.t === 'host') return host(ws, m, false);
    if (m.t === 'join') {
      const r = rooms.get(String(m.code).toUpperCase());
      return r && !(r.w && r.b) ? join(ws, r, m) : err('No open game has that code. Check it with your friend.');
    }
    if (m.t === 'resume') {
      const r = rooms.get(String(m.code)), side = r && r.w && r.b && !r.over && ['w', 'b'].find(s => r[s].pid === m.pid);
      if (!side) return err('That online game has ended.');
      clearTimeout(r.timer); const old = r[side].ws; seat(r, side, ws, m); if (old && old !== ws) old.close();
      start(r, side); return send(r[side === 'w' ? 'b' : 'w'], { t: 'back' });
    }
    if (!room) return;
    if (m.t === 'leave') return leave(ws, true);
    if (!room.w || !room.b || room.over) return;
    const other = room[ws.side === 'w' ? 'b' : 'w'];
    if (m.t === 'cheer') return send(other, { t: 'cheer', i: num(m.i) % 4 });
    if (m.t === 'resign') { room.over = true; for (const s of ['w', 'b']) send(room[s], { t: 'resign', who: ws.side }); return drop(room); }
    if (m.t === 'move') {
      const u = String(m.u);
      if (room.game.turn() !== ws.side || !room.game.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] })) return start(room, ws.side);
      room.moves.push(u.slice(0, 5)); send(other, { t: 'moves', moves: room.moves });
      if (room.game.game_over()) { room.over = true; drop(room); }
    }
  });
  ws.on('close', () => { clearInterval(refill); leave(ws, false); });
  ws.on('error', () => {});
});
setInterval(() => wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 30000).unref();
server.listen(PORT, () => console.log('Thunderpop Chess on http://localhost:' + PORT));
