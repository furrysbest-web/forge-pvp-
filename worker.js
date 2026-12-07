// FORGE 1대1 PvP 서버 (Cloudflare Workers + Durable Object)
// 서버가 포인트·체력·승패를 판정합니다. 클라이언트는 "공격 시도"만 보냅니다.
const RELAY = new Set(['pvpRoar']);
const BAD = /^(__proto__|constructor|prototype)$/;
const send = (ws, m) => { try { ws.send(JSON.stringify(m)); } catch {} };
function clean(o) {
  const r = {}; let n = 0;
  if (!o || typeof o !== 'object' || Array.isArray(o)) return r;
  for (const k of Object.keys(o)) {
    if (++n > 40 || k.length > 20 || BAD.test(k)) continue;
    const v = o[k];
    if ((typeof v === 'number' && isFinite(v)) || typeof v === 'boolean') r[k] = v;
    else if (typeof v === 'string') r[k] = v.slice(0, 24);
  }
  return r;
}

export default {
  fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname !== '/ws') return new Response('FORGE PvP server');
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('websocket only', { status: 426 });
    return env.HUB.get(env.HUB.idFromName('main')).fetch(req);
  },
};

export class Hub {
  constructor(ctx) {
    this.ctx = ctx; this.rooms = new Map(); this.byToken = new Map(); this.n = 0;
    setInterval(() => this.tick(), 66);
  }
  async fetch(req) {
    const u = new URL(req.url), token = u.searchParams.get('token') || '';
    if (!/^[\w-]{16,64}$/.test(token)) return new Response('bad token', { status: 400 });
    const code = (u.searchParams.get('room') || 'pvp-random').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24) || 'pvp-random';
    const nick = (u.searchParams.get('nick') || '용사').slice(0, 10);
    const pair = new WebSocketPair(), client = pair[0], ws = pair[1];
    ws.accept();
    this.join(ws, token, code, nick);
    return new Response(null, { status: 101, webSocket: client });
  }
  async wallet(t) { return (await this.ctx.storage.get('w:' + t)) ?? 100; }
  async addWallet(t, d) { const w = Math.max(0, (await this.wallet(t)) + d); await this.ctx.storage.put('w:' + t, w); return w; }
  make(name, random) { const r = { name, random, players: [], state: 'wait', hp: {}, timer: null, dirty: false }; this.rooms.set(name, r); return r; }
  pick(code) {
    if (code === 'pvp-random') {
      for (const r of this.rooms.values()) if (r.random && r.state === 'wait' && r.players.length === 1) return r;
      return this.make('pvp-random-' + (++this.n), true);
    }
    const r = this.rooms.get(code) || this.make(code, false);
    return r.players.length >= 2 ? null : r;
  }
  async join(ws, token, code, nick) {
    const old = this.byToken.get(token);
    if (old) { this.leave(old); try { old.ws.close(1000, 'dup'); } catch {} }
    const c = { ws, token, nick, id: 'p' + (++this.n), room: null, pres: {}, lastHit: 0, msgs: 0, win: Date.now(), ready: false };
    ws.addEventListener('message', e => this.msg(c, e.data));
    ws.addEventListener('close', () => this.leave(c));
    ws.addEventListener('error', () => this.leave(c));
    const room = this.pick(code);
    if (!room) { send(ws, { t: 'full' }); try { ws.close(1000, 'full'); } catch {} return; }
    this.byToken.set(token, c); c.room = room; room.players.push(c);
    send(ws, { t: 'hello', id: c.id, wallet: await this.wallet(token) });
    c.ready = true;
    if (room.players.length === 2) this.tryStart(room);
  }
  leave(c) {
    if (c.gone) return; c.gone = true;
    if (this.byToken.get(c.token) === c) this.byToken.delete(c.token);
    const r = c.room; if (!r) return;
    r.players = r.players.filter(p => p !== c);
    if (r.state === 'play' && r.players[0]) this.finish(r, r.players[0]); // 도중에 나가면 몰수패
    if (!r.players.length) { clearTimeout(r.timer); this.rooms.delete(r.name); }
  }
  async tryStart(r) {
    if (r.state !== 'wait' || r.players.length < 2) return;
    r.state = 'starting';
    const [a, b] = r.players, wa = await this.wallet(a.token), wb = await this.wallet(b.token);
    if (a.gone || b.gone) { r.state = 'wait'; return; }
    if (wa < 10 || wb < 10) {
      for (const p of r.players) send(p.ws, { t: 'nofunds' });
      r.state = 'wait'; clearTimeout(r.timer); r.timer = setTimeout(() => this.tryStart(r), 5000); return;
    }
    await this.ctx.storage.put({ ['w:' + a.token]: wa - 10, ['w:' + b.token]: wb - 10 });
    if (a.gone || b.gone) { // 저장 도중 이탈: 참가비 환불
      await this.ctx.storage.put({ ['w:' + a.token]: wa, ['w:' + b.token]: wb }); r.state = 'wait'; return;
    }
    r.hp = { [a.id]: 10, [b.id]: 10 }; r.state = 'play'; r.dirty = true;
    send(a.ws, { t: 'start', wallet: wa - 10 }); send(b.ws, { t: 'start', wallet: wb - 10 });
  }
  async finish(r, w) {
    if (r.state !== 'play') return;
    r.state = 'end';
    const nw = await this.addWallet(w.token, 20);
    for (const p of r.players) send(p.ws, { t: 'end', won: p === w, winner: w.nick, wallet: p === w ? nw : await this.wallet(p.token) });
    clearTimeout(r.timer);
    r.timer = setTimeout(() => { if (r.state === 'end') { r.state = 'wait'; this.tryStart(r); } }, 5000);
  }
  hit(r, c) {
    if (r.state !== 'play') return;
    const v = r.players.find(p => p !== c); if (!v) return;
    const now = Date.now(); if (now - c.lastHit < 350) return;          // 공격 속도 제한
    const a = c.pres, b = v.pres;
    if (![a.x, a.z, a.f, b.x, b.z].every(Number.isFinite)) return;
    const dx = b.x - a.x, dz = b.z - a.z, d = Math.hypot(dx, dz) || 1;
    if (d > 3.6 || (dx * Math.sin(a.f) + dz * Math.cos(a.f)) / d < Math.cos(1.5)) return; // 사거리·방향 검증
    c.lastHit = now;
    const old = r.hp[v.id], dr = Math.min(1, Math.max(0.1, Number.isFinite(b.dr) ? b.dr : 1));
    const hp = Math.max(0, Math.round((old - dr) * 10) / 10);
    r.hp[v.id] = hp; r.dirty = true;
    send(v.ws, { t: 'hit', hp, old, by: c.nick });
    if (hp <= 0) this.finish(r, c);
  }
  msg(c, raw) {
    if (c.gone || !c.ready || typeof raw !== 'string' || raw.length > 2048) return;
    const now = Date.now(); if (now - c.win > 1000) { c.win = now; c.msgs = 0; }
    if (++c.msgs > 80) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const r = c.room; if (!r) return;
    if (m.t === 'p') { c.pres = clean(m.d); r.dirty = true; }
    else if (m.t === 'e' && m.k === 'pvpHit') this.hit(r, c);
    else if (m.t === 'e' && RELAY.has(m.k)) { const o = r.players.find(p => p !== c); if (o) send(o.ws, { t: 'e', k: m.k, d: clean(m.d), f: c.id }); }
  }
  tick() {
    for (const r of this.rooms.values()) {
      if (!r.dirty) continue; r.dirty = false;
      for (const p of r.players) {
        const s = {};
        for (const o of r.players) if (o !== p) s[o.id] = { ...o.pres, pvp: 1, pvpHp: r.hp[o.id] ?? 10 };
        send(p.ws, { t: 's', s });
      }
    }
  }
}
