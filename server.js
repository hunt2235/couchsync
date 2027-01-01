'use strict';
/* Couchsync server: static files + one WebSocket endpoint. Only dependency: ws. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC = path.join(__dirname, 'public');
const YT_KEY = process.env.YOUTUBE_API_KEY || '';
const ROOM_TTL_MS = Number(process.env.ROOM_TTL_DAYS || 30) * 864e5;
let ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
try { if (process.env.ICE_SERVERS) ICE = JSON.parse(process.env.ICE_SERVERS); } catch { console.warn('ICE_SERVERS is not valid JSON; using the default STUN server.'); }

const MAX_USERS = 50, MAX_PLAYLIST = 200, MAX_CHAT = 50, MAX_CALL = 8;
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
const RATE_PROVIDERS = new Set(['youtube', 'vimeo', 'file']);
const COLORS = ['#f2a65a', '#6cc5b0', '#ef8f8f', '#8fa8ff', '#d9c45a', '#c79af5', '#6bbbe8', '#f09cc0'];

/* ---------- helpers ---------- */
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
function newId(n = 8) {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s = '';
  for (const b of crypto.randomBytes(n)) s += abc[b % abc.length];
  return s;
}
const hash = s => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };

/* ---------- link parsing ---------- */
function parseStart(v) {
  if (!v) return 0;
  if (/^\d+$/.test(v)) return Number(v);
  const m = v.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  return m ? (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) : 0;
}
function parseMedia(raw) {
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const h = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  const url = u.href.slice(0, 2000);
  let m, id;
  if (h === 'youtu.be') id = u.pathname.split('/')[1];
  else if (h === 'youtube.com' || h === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else if ((m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/))) id = m[1];
  }
  if (id && /^[\w-]{11}$/.test(id)) {
    return { provider: 'youtube', ref: id, url: 'https://www.youtube.com/watch?v=' + id, title: 'YouTube video',
      start: parseStart(u.searchParams.get('t') || u.searchParams.get('start')) };
  }
  if ((h === 'vimeo.com' && (m = u.pathname.match(/^\/(\d+)(?:\/(\w+))?/))) ||
      (h === 'player.vimeo.com' && (m = u.pathname.match(/^\/video\/(\d+)/)))) {
    const ref = 'https://vimeo.com/' + m[1] + (m[2] ? '/' + m[2] : '');
    return { provider: 'vimeo', ref, url: ref, title: 'Vimeo video' };
  }
  if (h === 'twitch.tv') {
    if ((m = u.pathname.match(/^\/videos\/(\d+)/))) return { provider: 'twitch', ref: 'v:' + m[1], url, title: 'Twitch video' };
    if ((m = u.pathname.match(/^\/(\w{2,25})\/?$/))) return { provider: 'twitch', ref: 'c:' + m[1], url, title: m[1] + ' live on Twitch' };
  }
  if (h === 'soundcloud.com' && u.pathname.split('/').filter(Boolean).length >= 2) {
    return { provider: 'soundcloud', ref: u.origin + u.pathname, url, title: 'SoundCloud track' };
  }
  let name = '';
  try { name = decodeURIComponent(u.pathname.split('/').pop() || ''); } catch { /* keep empty */ }
  return { provider: 'file', ref: url, url, title: clean(name, 140) || u.hostname };
}
async function fetchMeta(item) {
  const ep = {
    youtube: 'https://www.youtube.com/oembed?format=json&url=',
    vimeo: 'https://vimeo.com/api/oembed.json?url=',
    soundcloud: 'https://soundcloud.com/oembed?format=json&url=',
  }[item.provider];
  if (!ep) return null;
  const r = await fetch(ep + encodeURIComponent(item.url), { signal: AbortSignal.timeout(5000) });
  if (!r.ok) return null;
  const j = await r.json();
  const out = {};
  if (j.title) out.title = clean(j.title, 140);
  if (typeof j.thumbnail_url === 'string' && j.thumbnail_url.startsWith('https://')) out.thumb = j.thumbnail_url.slice(0, 500);
  return out;
}

/* ---------- rooms ---------- */
const rooms = new Map();
function makeRoom(name, ownerKey) {
  return {
    id: newId(8), name: clean(name, 60) || 'Watch room', ownerKey, mods: [],
    createdAt: Date.now(), lastActive: Date.now(),
    playlist: [], chat: [],
    current: { itemId: null, playing: false, position: 0, rate: 1, updatedAt: Date.now() },
    settings: { control: 'all', add: 'all', autoplay: true, loop: false },
    users: new Map(), bans: new Map(),
  };
}
const FILE = path.join(DATA_DIR, 'rooms.json');
function load() {
  try {
    for (const r of JSON.parse(fs.readFileSync(FILE, 'utf8'))) {
      r.users = new Map(); r.bans = new Map();
      r.current.playing = false; // nobody was watching while the server was down
      rooms.set(r.id, r);
    }
  } catch { /* first run */ }
}
let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const out = [...rooms.values()].map(({ users, bans, ...r }) => r);
    fs.mkdir(DATA_DIR, { recursive: true }, err => {
      if (err) return console.error('save failed:', err.message);
      fs.writeFile(FILE + '.tmp', JSON.stringify(out), e => {
        if (e) return console.error('save failed:', e.message);
        fs.rename(FILE + '.tmp', FILE, () => {});
      });
    });
  }, 2000);
}
setInterval(() => {
  const now = Date.now();
  for (const r of rooms.values()) if (!r.users.size && now - r.lastActive > ROOM_TTL_MS) rooms.delete(r.id);
  save();
}, 3600e3).unref();

const roleOf = (room, u) => u.key === room.ownerKey ? 'owner' : room.mods.includes(u.key) ? 'mod' : 'guest';
const can = (room, u, what) => roleOf(room, u) !== 'guest' || room.settings[what] === 'all';
const posNow = room => {
  const c = room.current;
  return c.playing ? c.position + (Date.now() - c.updatedAt) / 1000 * c.rate : c.position;
};
const bcast = (room, msg) => { const s = JSON.stringify(msg); for (const u of room.users.values()) if (u.ws.readyState === 1) u.ws.send(s); };
const userList = room => [...room.users.values()].map(u => ({ id: u.id, name: u.name, color: u.color, role: roleOf(room, u), inCall: u.inCall }));
const bcastUsers = room => bcast(room, { t: 'users', users: userList(room) });
const bcastPlaylist = room => { bcast(room, { t: 'playlist', playlist: room.playlist }); save(); };
const sys = (room, text) => bcast(room, { t: 'chat', msg: { id: newId(6), sys: true, text, ts: Date.now() } });
const fail = (u, text) => send(u.ws, { t: 'error', text });

function setCurrent(room, patch, by) {
  Object.assign(room.current, patch, { updatedAt: Date.now() });
  bcast(room, { t: 'sync', current: room.current, now: Date.now(), by: by || null });
  save();
}
const playItem = (room, item, by) => setCurrent(room, { itemId: item.id, position: item.start || 0, playing: true, rate: 1 }, by);
function advance(room, by) {
  const i = room.playlist.findIndex(x => x.id === room.current.itemId);
  let next = room.playlist[i + 1];
  if (!next && room.settings.loop) next = room.playlist[0];
  if (next) playItem(room, next, by);
  else setCurrent(room, { playing: false, position: posNow(room) }, by);
}

function join(room, ws, m) {
  const key = clean(m.key, 64) || newId(16);
  if ((room.bans.get(key) || 0) > Date.now()) { send(ws, { t: 'error', code: 'kicked' }); ws.close(); return null; }
  if (room.users.size >= MAX_USERS) { send(ws, { t: 'error', code: 'full' }); ws.close(); return null; }
  if (!room.ownerKey) room.ownerKey = key; // first person into a restored room owns it
  const user = { id: newId(6), key, name: clean(m.name, 24) || 'Guest', color: COLORS[hash(key) % COLORS.length], ws, inCall: false, n: 0, win: Date.now(), chatTimes: [] };
  room.users.set(user.id, user);
  room.lastActive = Date.now();
  send(ws, {
    t: 'welcome', you: user.id, now: Date.now(),
    room: { id: room.id, name: room.name }, users: userList(room), playlist: room.playlist,
    current: room.current, settings: room.settings, chat: room.chat,
  });
  bcastUsers(room);
  sys(room, user.name + ' joined');
  return user;
}
function leave(room, user) {
  if (!room.users.delete(user.id)) return;
  room.lastActive = Date.now();
  bcastUsers(room);
  sys(room, user.name + ' left');
  if (!room.users.size && room.current.playing) setCurrent(room, { playing: false, position: posNow(room) });
}

function handle(room, user, m) {
  const now = Date.now();
  if (now - user.win > 10000) { user.win = now; user.n = 0; }
  if (++user.n > 400) return user.ws.close();
  const role = roleOf(room, user);
  const c = room.current;
  switch (m.t) {
    case 'ping': return send(user.ws, { t: 'pong', c: m.c, s: now });

    case 'play': case 'pause': case 'seek': {
      if (!can(room, user, 'control')) return fail(user, 'Only moderators can control playback in this room.');
      if (!c.itemId) return;
      let pos = Number(m.pos);
      if (!Number.isFinite(pos) || pos < 0) pos = posNow(room);
      return setCurrent(room, { position: pos, playing: m.t === 'play' ? true : m.t === 'pause' ? false : c.playing }, user.id);
    }
    case 'rate': {
      if (!can(room, user, 'control')) return fail(user, 'Only moderators can control playback in this room.');
      const item = room.playlist.find(x => x.id === c.itemId);
      const r = Number(m.rate);
      if (!item || !RATES.includes(r) || !RATE_PROVIDERS.has(item.provider)) return;
      return setCurrent(room, { position: posNow(room), rate: r }, user.id);
    }
    case 'add': {
      if (!can(room, user, 'add')) return fail(user, 'Only moderators can add videos in this room.');
      if (room.playlist.length >= MAX_PLAYLIST) return fail(user, 'The queue is full. Remove something first.');
      const p = parseMedia(String(m.url || ''));
      if (!p) return fail(user, 'That is not a link. Paste the full address, starting with https://');
      const item = { id: newId(6), url: p.url, provider: p.provider, ref: p.ref, start: p.start || 0, title: p.title, thumb: '', by: user.name };
      room.playlist.push(item);
      bcastPlaylist(room);
      if (!c.itemId || (m.now && can(room, user, 'control'))) playItem(room, item, user.id);
      fetchMeta(item).then(meta => {
        if (meta && room.playlist.includes(item)) { Object.assign(item, meta); bcastPlaylist(room); }
      }).catch(() => {});
      return;
    }
    case 'playItem': {
      if (!can(room, user, 'control')) return fail(user, 'Only moderators can control playback in this room.');
      const item = room.playlist.find(x => x.id === m.id);
      return item && playItem(room, item, user.id);
    }
    case 'next':
      if (!can(room, user, 'control')) return fail(user, 'Only moderators can control playback in this room.');
      return advance(room, user.id);
    case 'ended':
      if (m.itemId !== c.itemId || !c.playing || now - c.updatedAt < 3000) return;
      if (room.settings.autoplay) return advance(room);
      return setCurrent(room, { playing: false, position: 0 });
    case 'remove': {
      if (!can(room, user, 'add')) return fail(user, 'Only moderators can edit the queue in this room.');
      const i = room.playlist.findIndex(x => x.id === m.id);
      if (i < 0) return;
      room.playlist.splice(i, 1);
      bcastPlaylist(room);
      if (m.id === c.itemId) {
        const next = room.playlist[i];
        if (next) setCurrent(room, { itemId: next.id, position: next.start || 0, rate: 1 });
        else setCurrent(room, { itemId: null, position: 0, playing: false, rate: 1 });
      }
      return;
    }
    case 'move': {
      if (!can(room, user, 'add')) return fail(user, 'Only moderators can edit the queue in this room.');
      const i = room.playlist.findIndex(x => x.id === m.id);
      const to = Math.max(0, Math.min(room.playlist.length - 1, Number(m.to) | 0));
      if (i < 0 || i === to) return;
      room.playlist.splice(to, 0, room.playlist.splice(i, 1)[0]);
      return bcastPlaylist(room);
    }
    case 'clear': {
      if (role === 'guest') return fail(user, 'Only moderators can clear the queue.');
      room.playlist = room.playlist.filter(x => x.id === c.itemId);
      return bcastPlaylist(room);
    }
    case 'chat': {
      const text = clean(m.text, 500);
      if (!text) return;
      user.chatTimes = user.chatTimes.filter(t => now - t < 4000);
      if (user.chatTimes.length >= 6) return fail(user, 'Slow down a little.');
      user.chatTimes.push(now);
      const msg = { id: newId(6), uid: user.id, name: user.name, color: user.color, text, ts: now };
      room.chat.push(msg);
      if (room.chat.length > MAX_CHAT) room.chat.shift();
      bcast(room, { t: 'chat', msg });
      return save();
    }
    case 'rename': {
      const name = clean(m.name, 24);
      if (!name || name === user.name) return;
      sys(room, user.name + ' is now ' + name);
      user.name = name;
      return bcastUsers(room);
    }
    case 'settings': {
      if (role === 'guest') return fail(user, 'Only moderators can change room settings.');
      const p = m.patch || {};
      if (p.control === 'all' || p.control === 'mods') room.settings.control = p.control;
      if (p.add === 'all' || p.add === 'mods') room.settings.add = p.add;
      if (typeof p.autoplay === 'boolean') room.settings.autoplay = p.autoplay;
      if (typeof p.loop === 'boolean') room.settings.loop = p.loop;
      if (typeof p.name === 'string' && clean(p.name, 60)) room.name = clean(p.name, 60);
      bcast(room, { t: 'settings', settings: room.settings, room: { id: room.id, name: room.name } });
      return save();
    }
    case 'role': {
      if (role !== 'owner') return fail(user, 'Only the room owner can change roles.');
      const target = room.users.get(m.uid);
      if (!target || target.key === room.ownerKey) return;
      room.mods = room.mods.filter(k => k !== target.key);
      if (m.role === 'mod') room.mods.push(target.key);
      bcastUsers(room);
      return save();
    }
    case 'kick': {
      if (role === 'guest') return fail(user, 'Only moderators can remove people.');
      const target = room.users.get(m.uid);
      if (!target || roleOf(room, target) === 'owner' || (roleOf(room, target) === 'mod' && role !== 'owner')) return;
      room.bans.set(target.key, now + 10 * 60e3);
      send(target.ws, { t: 'error', code: 'kicked' });
      return target.ws.close();
    }
    case 'call': {
      const on = !!m.on;
      if (on && !user.inCall && [...room.users.values()].filter(u => u.inCall).length >= MAX_CALL) {
        return send(user.ws, { t: 'error', code: 'call-full', text: 'The call is full (' + MAX_CALL + ' people).' });
      }
      user.inCall = on;
      return bcastUsers(room);
    }
    case 'rtc': {
      const target = room.users.get(m.to);
      if (target && target.inCall && user.inCall) send(target.ws, { t: 'rtc', from: user.id, data: m.data });
      return;
    }
  }
}

/* ---------- http ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const created = new Map(); // ip -> [timestamps]

async function search(q) {
  const r = await fetch('https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&maxResults=10&q=' +
    encodeURIComponent(q) + '&key=' + encodeURIComponent(YT_KEY), { signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error('search ' + r.status);
  const j = await r.json();
  return (j.items || []).filter(i => i.id && i.id.videoId).map(i => ({
    url: 'https://www.youtube.com/watch?v=' + i.id.videoId,
    title: clean(i.snippet.title, 140), channel: clean(i.snippet.channelTitle, 60),
    thumb: 'https://i.ytimg.com/vi/' + i.id.videoId + '/mqdefault.jpg',
  }));
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin'); // YouTube embeds need a referrer

  if (u.pathname === '/healthz') return json(res, 200, { ok: true, rooms: rooms.size });
  if (u.pathname === '/api/config') return json(res, 200, { search: !!YT_KEY, ice: ICE });
  if (u.pathname === '/api/search') {
    const q = clean(u.searchParams.get('q'), 100);
    if (!YT_KEY || !q) return json(res, 400, { error: 'Search is not set up on this server.' });
    return search(q).then(items => json(res, 200, { items })).catch(() => json(res, 502, { error: 'Search failed. Paste a link instead.' }));
  }
  if (u.pathname === '/api/rooms' && req.method === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const times = (created.get(ip) || []).filter(t => Date.now() - t < 3600e3);
    if (times.length >= 30) return json(res, 429, { error: 'Too many rooms created from this address. Try again later.' });
    let body = '';
    req.on('data', d => { body += d; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      let b = {};
      try { b = JSON.parse(body || '{}'); } catch { /* defaults */ }
      const room = makeRoom(b.name, clean(b.key, 64) || newId(16));
      rooms.set(room.id, room);
      times.push(Date.now()); created.set(ip, times);
      save();
      json(res, 200, { id: room.id });
    });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }

  let rel = u.pathname.startsWith('/r/') || u.pathname === '/' ? '/index.html' : u.pathname;
  try { rel = decodeURIComponent(rel); } catch { res.writeHead(400); return res.end(); }
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
});

/* ---------- websocket ---------- */
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
wss.on('connection', (ws, req) => {
  const rid = new URL(req.url, 'http://x').searchParams.get('room') || '';
  let room = rooms.get(rid);
  // On hosts that wipe the disk when idle (Render's free plan), bring a room back under its old link.
  if (!room && process.env.AUTO_CREATE_ROOMS && /^[a-z0-9]{8}$/.test(rid) && rooms.size < 5000) {
    room = makeRoom('', null); room.id = rid; rooms.set(rid, room);
  }
  if (!room) { send(ws, { t: 'error', code: 'no-room' }); return ws.close(); }
  let user = null;
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    if (!user) { if (m.t === 'join') user = join(room, ws, m); return; }
    try { handle(room, user, m); } catch (e) { console.error('handler error:', e); }
  });
  ws.on('close', () => { if (user) leave(room, user); });
  ws.on('error', () => {});
});
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 30000).unref();

if (require.main === module) {
  load();
  server.listen(PORT, () => console.log('Couchsync is running on http://localhost:' + PORT));
  process.on('SIGTERM', () => process.exit(0));
}

module.exports = { parseMedia };
