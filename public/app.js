/* Couchsync client. Plain script, no build step. */
(() => {
'use strict';

/* ---------- tiny helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k);
  return e;
}
const store = {
  get(k, d) { try { const v = localStorage.getItem('cs:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('cs:' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
function toast(text, ms = 3500) {
  const t = el('div', { class: 'toast', text });
  // inside the stage while full screen, otherwise the toast would be hidden behind it
  (fsEl() ? $('#stage') : document.body).append($('#toasts'));
  $('#toasts').append(t);
  setTimeout(() => t.remove(), ms);
}
function fmt(s) {
  if (!isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = String(s % 60).padStart(2, '0');
  return h ? h + ':' + String(m).padStart(2, '0') + ':' + x : m + ':' + x;
}
const clock = ts => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const ICON = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M6 5v14l9-7zM16 5h2v14h-2z"/></svg>',
  vol: '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16 8.5a5 5 0 0 1 0 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  mute: '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16 9l5 6M21 9l-5 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  fs: '<svg viewBox="0 0 24 24"><path d="M4 9V4h5v2H6v3zM15 4h5v5h-2V6h-3zM4 15h2v3h3v2H4zM18 15h2v5h-5v-2h3z"/></svg>',
  unfs: '<svg viewBox="0 0 24 24"><path d="M9 4v5H4V7h3V4zM15 4h2v3h3v2h-5zM4 15h5v5H7v-3H4zM15 15h5v2h-3v3h-2z"/></svg>',
};
const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;

let clientKey = store.get('key');
if (!clientKey) {
  clientKey = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  store.set('key', clientKey);
}
function randomName() {
  const a = ['Amber', 'Quiet', 'Lucky', 'Velvet', 'Sunny', 'Mellow', 'Brisk', 'Cosmic', 'Rusty', 'Nimble'];
  const b = ['Otter', 'Heron', 'Fox', 'Moth', 'Lynx', 'Wren', 'Panda', 'Gecko', 'Badger', 'Finch'];
  return a[Math.random() * a.length | 0] + ' ' + b[Math.random() * b.length | 0];
}

/* ---------- routing ---------- */
const route = location.pathname.match(/^\/r\/([a-z0-9]+)/);
if (!route) return home();

function home() {
  $('#home').hidden = false;
  const recent = store.get('recent', []);
  if (recent.length) {
    $('#recentWrap').hidden = false;
    for (const r of recent) {
      $('#recent').append(el('li', {}, el('a', { href: '/r/' + r.id }, r.name, el('span', { text: new Date(r.ts).toLocaleDateString() }))));
    }
  }
  $('#createForm').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const r = await fetch('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: $('#roomTitle').value, key: clientKey }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'failed');
      location.href = '/r/' + j.id;
    } catch (err) {
      toast(err.message === 'failed' || err instanceof TypeError ? 'Could not create the room. Check your connection and try again.' : err.message);
    }
  });
}

/* ---------- room state ---------- */
const ROOM_ID = route[1];
const CFG = { search: false, ice: [{ urls: 'stun:stun.l.google.com:19302' }] };
const S = { me: null, users: [], playlist: [], current: null, settings: {}, room: { name: '' } };
let ws, offset = 0, bestRtt = Infinity, retry = 0, stopped = false;
let ad = null, loadedId = null, dur = 0, suppressUntil = 0, gesture = false, seeking = false;
let tab = 'chat', unread = 0, fsChatOn = store.get('fschat', true);
let vol = store.get('vol', 1), muted = store.get('muted', false);
let myName = store.get('name') || randomName();

const serverNow = () => Date.now() + offset;
const me = () => S.users.find(u => u.id === S.me) || { role: 'guest', name: myName };
const can = what => me().role !== 'guest' || S.settings[what] === 'all';
const curItem = () => S.current && S.playlist.find(x => x.id === S.current.itemId);
function expectedPos() {
  const c = S.current;
  if (!c) return 0;
  return c.playing ? c.position + (serverNow() - c.updatedAt) / 1000 * c.rate : c.position;
}
const send = m => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
const passthru = () => document.body.classList.contains('passthru');
const hold = (ms = 1200) => { suppressUntil = Math.max(suppressUntil, Date.now() + ms); };

$('#room').hidden = false;
fetch('/api/config').then(r => r.json()).then(c => {
  Object.assign(CFG, c);
  if (CFG.search) $('#addInput').placeholder = 'Paste a video link, or type to search YouTube';
}).catch(() => {});
connect();

/* ---------- connection ---------- */
function connect() {
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws?room=' + ROOM_ID);
  ws.onopen = () => {
    retry = 0; bestRtt = Infinity;
    $('#conn').hidden = true;
    send({ t: 'join', key: clientKey, name: myName });
    for (let i = 0; i < 4; i++) setTimeout(ping, i * 400);
  };
  ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch { return; } onMsg(m); };
  ws.onclose = () => {
    if (stopped) return;
    $('#conn').hidden = false;
    setTimeout(connect, Math.min(10000, 800 * 2 ** retry++));
  };
}
const ping = () => send({ t: 'ping', c: Date.now() });
setInterval(ping, 15000);

function onMsg(m) {
  switch (m.t) {
    case 'pong': {
      const rtt = Date.now() - m.c;
      if (rtt <= bestRtt + 30) { bestRtt = Math.min(bestRtt, rtt); offset = m.s + rtt / 2 - Date.now(); }
      return;
    }
    case 'welcome': {
      offset = m.now - Date.now();
      Object.assign(S, { me: m.you, users: m.users, playlist: m.playlist, current: m.current, settings: m.settings, room: m.room });
      $('#msgs').replaceChildren();
      m.chat.forEach(x => addChat(x, false));
      const recent = store.get('recent', []).filter(r => r.id !== ROOM_ID);
      recent.unshift({ id: ROOM_ID, name: m.room.name, ts: Date.now() });
      store.set('recent', recent.slice(0, 8));
      renderAll();
      loadCurrent();
      if (RTC.on) { for (const id of [...RTC.peers.keys()]) dropPeer(id); send({ t: 'call', on: true }); }
      return;
    }
    case 'users': S.users = m.users; renderPeople(); renderPerms(); syncPeers(); return;
    case 'playlist': S.playlist = m.playlist; renderQueue(); renderNow(); loadCurrent(); return;
    case 'settings': S.settings = m.settings; S.room = m.room; renderSettings(); renderPerms(); renderNow(); return;
    case 'sync': {
      const prev = S.current;
      S.current = m.current;
      offset = offset * 0.8 + (m.now - Date.now()) * 0.2 || offset; // gentle correction between pings
      if (m.by && m.by !== S.me && prev && prev.itemId === m.current.itemId) {
        const who = (S.users.find(u => u.id === m.by) || {}).name;
        if (who && prev.playing !== m.current.playing) toast(who + (m.current.playing ? ' pressed play' : ' paused'), 1800);
      }
      renderQueue(); renderNow(); loadCurrent();
      return;
    }
    case 'chat': return addChat(m.msg, true);
    case 'rtc': return onRtc(m.from, m.data);
    case 'error': {
      if (m.code === 'no-room' || m.code === 'kicked' || m.code === 'full') {
        stopped = true;
        destroyPlayer();
        $('#room').hidden = true; $('#gone').hidden = false;
        if (m.code === 'kicked') { $('#goneTitle').textContent = 'You were removed from this room'; $('#goneText').textContent = 'A moderator removed you. You can rejoin in 10 minutes.'; }
        if (m.code === 'full') { $('#goneTitle').textContent = 'This room is full'; $('#goneText').textContent = 'Try again when someone leaves.'; }
        return;
      }
      if (m.code === 'call-full') callLeave();
      return toast(m.text || 'Something went wrong.');
    }
  }
}

/* ---------- players ---------- */
const scripts = {};
function loadScript(src) {
  return scripts[src] || (scripts[src] = new Promise((res, rej) => {
    const s = el('script', { src });
    s.onload = res;
    s.onerror = () => { delete scripts[src]; rej(new Error('Could not load ' + src)); };
    document.head.append(s);
  }));
}
const base = extra => Object.assign({ sync: true, rate: false, ready: false, state: 'paused', curRate: 1, live: false }, extra);

const ADAPTERS = {
  youtube(host, item, cb) {
    const a = base({ rate: true });
    const div = el('div'); host.append(div);
    let p, dead = false;
    const api = window.YT && YT.Player ? Promise.resolve() : new Promise(res => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { if (prev) prev(); res(); };
      loadScript('https://www.youtube.com/iframe_api').catch(() => cb.error('Could not load the YouTube player. Check your connection or ad blocker.'));
    });
    api.then(() => {
      if (dead) return;
      p = new YT.Player(div, {
        width: '100%', height: '100%', videoId: item.ref,
        playerVars: { autoplay: 0, controls: 0, disablekb: 1, fs: 0, rel: 0, playsinline: 1, iv_load_policy: 3, origin: location.origin },
        events: {
          onReady() { a.ready = true; cb.ready(); },
          onStateChange(e) {
            if (e.data === 0) { a.state = 'paused'; return cb.ended(); }
            const st = { 1: 'playing', 2: 'paused', 3: 'buffering' }[e.data];
            if (st) cb.state(st, e.data !== 3);
          },
          onError(e) {
            cb.error([101, 150, 153].includes(e.data) ? "This video's owner doesn't allow it to play outside YouTube." : 'YouTube could not play this video.');
          },
        },
      });
    });
    a.play = () => p.playVideo(); a.pause = () => p.pauseVideo();
    a.seek = s => p.seekTo(s, true);
    a.time = async () => p.getCurrentTime() || 0;
    a.duration = async () => p.getDuration() || 0;
    a.setRate = r => { a.curRate = r; p.setPlaybackRate(r); };
    a.setVolume = (v, m) => { p.setVolume(v * 100); if (m) p.mute(); else p.unMute(); };
    // One player for the whole session: a fresh iframe per video can come up silent in some browsers.
    a.swap = (it, playing) => { a.state = 'paused'; if (playing) p.loadVideoById(it.ref, it.start || 0); else p.cueVideoById(it.ref, it.start || 0); };
    a.isMuted = () => p.isMuted();
    a.destroy = () => { dead = true; try { if (p) p.destroy(); } catch { /* already gone */ } };
    return a;
  },

  vimeo(host, item, cb) {
    const a = base({ rate: true });
    let p, dead = false;
    loadScript('https://player.vimeo.com/api/player.js').then(() => {
      if (dead) return;
      p = new Vimeo.Player(host, { url: item.ref, autoplay: false, playsinline: true, dnt: true });
      p.ready().then(() => { a.ready = true; cb.ready(); }).catch(() => cb.error('Vimeo could not load this video. It may be private.'));
      p.on('play', () => cb.state('playing', true));
      p.on('pause', () => cb.state('paused', true));
      p.on('ended', () => cb.ended());
      p.on('seeked', d => cb.seeked(d.seconds));
    }).catch(() => cb.error('Could not load the Vimeo player.'));
    const q = f => { try { const r = f(); if (r && r.catch) r.catch(() => {}); } catch { /* not ready */ } };
    a.play = () => q(() => p.play()); a.pause = () => q(() => p.pause());
    a.seek = s => q(() => p.setCurrentTime(s));
    a.time = () => p.getCurrentTime(); a.duration = () => p.getDuration();
    a.setRate = r => { a.curRate = r; q(() => p.setPlaybackRate(r)); };
    a.setVolume = (v, m) => q(() => p.setVolume(m ? 0 : v));
    a.destroy = () => { dead = true; q(() => p.destroy()); };
    return a;
  },

  twitch(host, item, cb) {
    const live = item.ref.startsWith('c:');
    const a = base({ sync: !live, live });
    let p, dead = false;
    loadScript('https://player.twitch.tv/js/embed/v1.js').then(() => {
      if (dead) return;
      const opt = { width: '100%', height: '100%', parent: [location.hostname], autoplay: false };
      opt[live ? 'channel' : 'video'] = item.ref.slice(2);
      p = new Twitch.Player(host, opt);
      p.addEventListener(Twitch.Player.READY, () => { a.ready = true; cb.ready(); });
      p.addEventListener(Twitch.Player.PLAYING, () => cb.state('playing', true));
      p.addEventListener(Twitch.Player.PAUSE, () => cb.state('paused', true));
      p.addEventListener(Twitch.Player.ENDED, () => cb.ended());
    }).catch(() => cb.error('Could not load the Twitch player.'));
    a.play = () => p.play(); a.pause = () => p.pause(); a.seek = s => p.seek(s);
    a.time = async () => p.getCurrentTime() || 0;
    a.duration = async () => live ? Infinity : (p.getDuration() || 0);
    a.setRate = () => {};
    a.setVolume = (v, m) => { p.setVolume(v); p.setMuted(!!m); };
    a.destroy = () => { dead = true; host.replaceChildren(); };
    return a;
  },

  soundcloud(host, item, cb) {
    const a = base();
    let w, d = 0;
    const ifr = el('iframe', { allow: 'autoplay', src: 'https://w.soundcloud.com/player/?url=' + encodeURIComponent(item.ref) + '&auto_play=false&visual=true&show_comments=false' });
    host.append(ifr);
    loadScript('https://w.soundcloud.com/player/api.js').then(() => {
      w = SC.Widget(ifr);
      const E = SC.Widget.Events;
      w.bind(E.READY, () => { w.getDuration(ms => { d = ms / 1000; }); a.ready = true; cb.ready(); });
      w.bind(E.PLAY, () => cb.state('playing', true));
      w.bind(E.PAUSE, () => cb.state('paused', true));
      w.bind(E.FINISH, () => cb.ended());
      w.bind(E.SEEK, e => cb.seeked(e.currentPosition / 1000));
      w.bind(E.ERROR, () => cb.error('SoundCloud could not play this track.'));
    }).catch(() => cb.error('Could not load the SoundCloud player.'));
    a.play = () => w.play(); a.pause = () => w.pause(); a.seek = s => w.seekTo(s * 1000);
    a.time = () => new Promise(r => w.getPosition(ms => r(ms / 1000)));
    a.duration = async () => d;
    a.setRate = () => {};
    a.setVolume = (v, m) => w.setVolume(m ? 0 : v * 100);
    a.destroy = () => host.replaceChildren();
    return a;
  },

  file(host, item, cb) {
    const a = base({ rate: true });
    const v = el('video', { playsinline: true, preload: 'auto' });
    host.append(v);
    let hls;
    const bad = () => cb.error("This link didn't play. Couchsync plays YouTube, Vimeo, Twitch, SoundCloud, and direct links to video or audio files.");
    if (/\.m3u8(\?|$)/i.test(item.ref) && !v.canPlayType('application/vnd.apple.mpegurl')) {
      loadScript('https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js').then(() => {
        if (!Hls.isSupported()) return bad();
        hls = new Hls(); hls.loadSource(item.ref); hls.attachMedia(v);
        hls.on(Hls.Events.ERROR, (_, d) => { if (d.fatal) bad(); });
      }).catch(bad);
    } else v.src = item.ref;
    v.addEventListener('loadedmetadata', () => { a.ready = true; cb.ready(); });
    v.addEventListener('playing', () => cb.state('playing', true));
    v.addEventListener('pause', () => { if (!v.ended) cb.state('paused', true); });
    v.addEventListener('waiting', () => cb.state('buffering', false));
    v.addEventListener('ended', () => { a.state = 'paused'; cb.ended(); });
    v.addEventListener('error', bad);
    a.play = () => { const r = v.play(); if (r) r.catch(() => {}); };
    a.pause = () => v.pause();
    a.seek = s => { v.currentTime = s; };
    a.time = async () => v.currentTime; a.duration = async () => v.duration || 0;
    a.setRate = r => { a.curRate = r; v.playbackRate = r; };
    a.setVolume = (x, m) => { v.volume = x; v.muted = !!m; };
    a.isMuted = () => v.muted;
    a.destroy = () => { if (hls) hls.destroy(); v.removeAttribute('src'); v.load(); host.replaceChildren(); };
    return a;
  },
};

function destroyPlayer() {
  if (ad) { try { ad.destroy(); } catch { /* ignore */ } }
  ad = null; loadedId = null; dur = 0;
  $('#player').replaceChildren();
}
function loadCurrent() {
  const item = curItem();
  $('#empty').hidden = !!item;
  if (!item) { destroyPlayer(); $('#perr').hidden = true; $('#unlock').hidden = true; renderBar(); return; }
  $('#unlock').hidden = gesture;
  if (item.id === loadedId) return apply();
  if (ad && ad.ready && ad.swap && item.provider === 'youtube') {
    loadedId = item.id; dur = 0; $('#perr').hidden = true;
    hold(); ad.swap(item, S.current.playing); renderBar();
    return;
  }
  destroyPlayer();
  loadedId = item.id;
  $('#perr').hidden = true;
  const mine = ad = (ADAPTERS[item.provider] || ADAPTERS.file)($('#player'), item, {
    ready() { if (ad !== mine) return; ad.setVolume(vol, muted); renderBar(); apply(); },
    state(st, real) {
      if (ad !== mine) return;
      ad.state = st; renderBar();
      if (st === 'playing') ad.setVolume(vol, muted); // re-assert sound every time playback starts
      // The video's own controls are only reachable in 'Click video' mode. Outside it, a player that
      // stops by itself (blocked autoplay, background tab, buffering) must never pause the whole room.
      if (!real || !gesture || !passthru() || Date.now() < suppressUntil || !can('control') || !S.current) return;
      if (st === 'playing' && !S.current.playing) ad.time().then(t => send({ t: 'play', pos: t })).catch(() => {});
      if (st === 'paused' && S.current.playing) {
        ad.time().then(t => { if (!(dur > 0 && t >= dur - 1.5)) send({ t: 'pause', pos: t }); }).catch(() => {});
      }
    },
    seeked(pos) {
      if (ad !== mine || !gesture || !passthru() || Date.now() < suppressUntil || !can('control')) return;
      if (Math.abs(pos - expectedPos()) > 2) send({ t: 'seek', pos });
    },
    ended() { if (ad === mine) send({ t: 'ended', itemId: loadedId }); },
    error(text) {
      if (ad !== mine) return;
      const box = $('#perr');
      box.replaceChildren(el('p', { class: 'ov-title', text: "Can't play this one" }), el('p', { text }));
      if (can('control') && S.playlist.length > 1) box.append(el('button', { class: 'btn', type: 'button', text: 'Skip to next', onclick: () => send({ t: 'next' }) }));
      box.hidden = false;
    },
  });
  renderBar();
}

/* Bring the local player in line with the room. Safe to call any time. */
async function apply() {
  const c = S.current;
  if (!ad || !ad.ready || !c) return;
  const a = ad;
  if (c.playing && a.state === 'paused') { hold(); a.play(); }
  else if (!c.playing && a.state !== 'paused') { hold(); a.pause(); }
  if (a.rate && a.curRate !== c.rate) a.setRate(c.rate);
  if (!a.sync) return;
  let t;
  try { t = await a.time(); } catch { return; }
  if (a !== ad) return;
  const target = expectedPos();
  if (Math.abs(t - target) > (c.playing ? 1.2 : 0.4)) { hold(2000); a.seek(target); }
}
let stuck = 0, silent = 0;
setInterval(() => {
  if (!ad || !ad.ready) return;
  // The room is playing but this browser refuses to start: ask for one direct click on the player.
  stuck = S.current && S.current.playing && gesture && ad.state === 'paused' ? stuck + 1 : 0;
  if (stuck >= 3) {
    $('#unlock').firstElementChild.textContent = 'Click to start the video';
    $('#unlock').lastElementChild.textContent = 'Your browser blocked it from starting by itself.';
    $('#unlock').hidden = false;
  }
  // Playing but the browser muted it behind our back: try to unmute, then ask for a click.
  if (ad.isMuted && !muted && vol > 0 && ad.state === 'playing' && ad.isMuted()) { silent++; ad.setVolume(vol, false); } else silent = 0;
  if (silent >= 2) {
    $('#unlock').firstElementChild.textContent = 'Click to turn the sound on';
    $('#unlock').lastElementChild.textContent = 'Your browser muted this video.';
    $('#unlock').hidden = false;
  }
  apply();
  ad.duration().then(d => { dur = d || 0; }).catch(() => {});
  const c = S.current;
  // Safety net: the video should have ended but no player reported it.
  if (c && c.playing && ad.sync && dur > 0 && isFinite(dur) && expectedPos() > dur + 3) send({ t: 'ended', itemId: loadedId });
}, 2000);
setInterval(() => {
  if (!S.current || seeking) return;
  const live = ad && ad.live;
  const t = expectedPos();
  $('#tNow').textContent = live ? 'LIVE' : fmt(dur > 0 ? Math.min(t, dur) : t);
  $('#tDur').textContent = live ? '' : fmt(dur);
  if (dur > 0 && isFinite(dur)) $('#seek').value = Math.min(1000, t / dur * 1000);
}, 250);

// Browsers block sound until the first click or key press on the page.
function firstGesture() {
  if (gesture) return;
  gesture = true;
  $('#unlock').hidden = true;
  apply();
}
$('#unlock').addEventListener('click', () => {
  $('#unlock').hidden = true; stuck = 0; silent = 0;
  if (!ad || !ad.ready) return;
  ad.setVolume(vol, muted);
  if (S.current && S.current.playing) { hold(); ad.play(); }
});
document.addEventListener('pointerdown', firstGesture, true);
document.addEventListener('keydown', firstGesture, true);

/* ---------- controls ---------- */
function needControl() {
  if (can('control')) return true;
  toast('Only the owner and moderators can control playback in this room.');
  return false;
}
function togglePlay() {
  if (!curItem() || !needControl()) return;
  send({ t: S.current.playing ? 'pause' : 'play', pos: expectedPos() });
}
function seekBy(d) {
  if (!curItem() || !ad || !ad.sync || !needControl()) return;
  send({ t: 'seek', pos: Math.max(0, Math.min(dur || Infinity, expectedPos() + d)) });
}
function setVol() {
  store.set('vol', vol); store.set('muted', muted);
  if (ad && ad.ready) ad.setVolume(vol, muted);
  renderBar();
}
function toggleFs() {
  const st = $('#stage');
  if (fsEl()) return (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  if (st.classList.contains('theater')) { st.classList.remove('theater', 'fs'); return renderBar(); }
  const theater = () => { st.classList.add('theater', 'fs'); renderBar(); wake(); }; // phones without element full screen
  const req = st.requestFullscreen || st.webkitRequestFullscreen;
  if (!req) return theater();
  try { const p = req.call(st); if (p && p.catch) p.catch(theater); } catch { theater(); }
}
function onFsChange() {
  const st = $('#stage');
  st.classList.toggle('fs', fsEl() === st || st.classList.contains('theater'));
  if (!fsEl()) document.body.append($('#toasts'));
  renderBar(); wake();
}
document.addEventListener('fullscreenchange', onFsChange);
document.addEventListener('webkitfullscreenchange', onFsChange);
let wakeTimer;
function wake() {
  const st = $('#stage');
  st.classList.add('active');
  clearTimeout(wakeTimer);
  wakeTimer = setTimeout(() => { if (document.activeElement !== $('#fsinput')) st.classList.remove('active'); }, 2600);
}
['mousemove', 'touchstart', 'keydown'].forEach(ev => $('#stage').addEventListener(ev, wake, { passive: true }));

$('#bPlay').onclick = togglePlay;
$('#bNext').onclick = () => { if (needControl()) send({ t: 'next' }); };
$('#bFs').onclick = toggleFs;
$('#bMute').onclick = () => { muted = !muted; setVol(); };
$('#vol').oninput = e => { vol = e.target.value / 100; muted = vol === 0; setVol(); };
$('#rate').onchange = e => { if (needControl()) send({ t: 'rate', rate: Number(e.target.value) }); else renderBar(); };
$('#seek').addEventListener('input', e => { seeking = true; if (dur > 0) $('#tNow').textContent = fmt(e.target.value / 1000 * dur); });
$('#seek').addEventListener('change', e => {
  seeking = false;
  if (dur > 0 && isFinite(dur) && needControl()) send({ t: 'seek', pos: e.target.value / 1000 * dur });
});
$('#bPass').onclick = e => {
  const on = document.body.classList.toggle('passthru');
  e.currentTarget.setAttribute('aria-pressed', on);
  if (on) toast("Clicks now go to the video itself. Turn 'Click video' off when you're done.");
};
$('#bFsChat').onclick = () => { fsChatOn = !fsChatOn; store.set('fschat', fsChatOn); renderBar(); };
let clickTimer;
$('#catch').addEventListener('click', () => {
  if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; return toggleFs(); }
  clickTimer = setTimeout(() => { clickTimer = null; togglePlay(); }, 230);
});
document.addEventListener('keydown', e => {
  if (e.target.closest('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === ' ' || k === 'k') { e.preventDefault(); togglePlay(); }
  else if (k === 'f') toggleFs();
  else if (k === 'm') { muted = !muted; setVol(); }
  else if (k === 'arrowleft') seekBy(-5);
  else if (k === 'arrowright') seekBy(5);
  else if (k === 'escape' && $('#stage').classList.contains('theater')) toggleFs();
  else if (k === 'enter' && $('#stage').classList.contains('fs') && fsChatOn) { e.preventDefault(); wake(); $('#fsinput').focus(); }
});

function renderBar() {
  const c = S.current, item = curItem();
  $('#bPlay').innerHTML = c && c.playing ? ICON.pause : ICON.play;
  $('#bNext').innerHTML = ICON.next;
  $('#bMute').innerHTML = muted || vol === 0 ? ICON.mute : ICON.vol;
  $('#bFs').innerHTML = $('#stage').classList.contains('fs') ? ICON.unfs : ICON.fs;
  $('#vol').value = muted ? 0 : vol * 100;
  $('#rate').value = String(c ? c.rate : 1);
  $('#rate').hidden = !(ad && ad.rate);
  $('#seek').disabled = !item || !(ad && ad.sync) || !can('control');
  $('#bFsChat').setAttribute('aria-pressed', fsChatOn);
  $('#stage').classList.toggle('fschat-on', fsChatOn);
  if (!item) { $('#tNow').textContent = '0:00'; $('#tDur').textContent = '0:00'; $('#seek').value = 0; }
}
function renderPerms() {
  const role = me().role;
  $('#settings').hidden = role === 'guest';
  $('#qClear').hidden = role === 'guest' || S.playlist.length < 2;
  $('#addInput').disabled = !can('add');
  if (!can('add')) $('#addInput').placeholder = 'Only the owner and moderators can add videos here';
  renderBar(); renderCall();
}
function renderNow() {
  const item = curItem();
  document.title = (item ? item.title + ' · ' : '') + S.room.name + ' · Couchsync';
  $('#title').textContent = item ? item.title : S.room.name;
  $('#sub').textContent = item ? 'Added by ' + item.by + ' · ' + S.room.name : 'Nothing playing yet';
}

/* ---------- add + search ---------- */
function addFromInput(now) {
  const v = $('#addInput').value.trim();
  if (!v) return $('#addInput').focus();
  if (/^https?:\/\//i.test(v) || /^[\w-]+(\.[\w-]+)+\//.test(v)) {
    send({ t: 'add', url: /^https?:/i.test(v) ? v : 'https://' + v, now });
    $('#addInput').value = ''; $('#results').hidden = true;
    return;
  }
  if (!CFG.search) return toast('Paste a full video link, for example https://youtube.com/watch?v=…');
  fetch('/api/search?q=' + encodeURIComponent(v)).then(r => r.json()).then(j => {
    if (!j.items) return toast(j.error || 'Search failed. Paste a link instead.');
    const box = $('#results');
    box.replaceChildren(...j.items.map(it => el('div', { class: 'res' },
      el('img', { src: it.thumb, alt: '', loading: 'lazy' }),
      el('div', { class: 'meta' }, el('b', { text: it.title }), el('span', { text: it.channel })),
      el('button', { class: 'btn small primary', type: 'button', text: 'Add', onclick: () => { send({ t: 'add', url: it.url }); toast('Added to the queue', 1500); } }),
      el('button', { class: 'btn small', type: 'button', text: 'Play now', onclick: () => { send({ t: 'add', url: it.url, now: true }); box.hidden = true; } }))));
    if (!j.items.length) box.append(el('p', { class: 'hint', text: 'No results. Try different words, or paste a link.' }));
    box.hidden = false;
  }).catch(() => toast('Search failed. Paste a link instead.'));
}
$('#addForm').addEventListener('submit', e => { e.preventDefault(); addFromInput(false); });
$('#playNow').onclick = () => addFromInput(true);
document.addEventListener('click', e => { if (!e.target.closest('#addForm')) $('#results').hidden = true; });
$('#invite').onclick = async () => {
  try { await navigator.clipboard.writeText(location.href); toast('Invite link copied. Send it to your friends.'); }
  catch { toast('Copy this link from the address bar: ' + location.href, 6000); }
};

/* ---------- tabs, chat ---------- */
function renderTabs() {
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  for (const t of ['chat', 'queue', 'people']) $('#p-' + t).hidden = t !== tab;
  $('#unread').hidden = !unread; $('#unread').textContent = unread;
  $('#qCount').textContent = S.playlist.length || '';
  $('#pCount').textContent = S.users.length || '';
}
document.querySelectorAll('.tab').forEach(b => b.onclick = () => {
  tab = b.dataset.tab;
  if (tab === 'chat') { unread = 0; setTimeout(() => { $('#msgs').scrollTop = 1e9; }); }
  renderTabs();
});
function linkify(text) {
  return text.split(/(https?:\/\/[^\s]+)/).map((part, i) => {
    if (i % 2 === 0) return part;
    return [el('a', { href: part, target: '_blank', rel: 'noopener noreferrer', text: part }),
      can('add') ? el('button', { class: 'btn small', type: 'button', text: 'Add to queue', onclick: () => send({ t: 'add', url: part }) }) : null];
  }).flat();
}
function addChat(m, live) {
  const box = $('#msgs');
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.append(m.sys ? el('div', { class: 'msg sys', text: m.text }) : el('div', { class: 'msg' },
    el('span', { class: 'who', style: 'color:' + m.color, text: m.name }),
    el('span', { class: 'when', text: clock(m.ts) }),
    el('div', { class: 'body' }, linkify(m.text))));
  while (box.children.length > 300) box.firstChild.remove();
  if (near || m.uid === S.me || !live) box.scrollTop = box.scrollHeight;
  if (!live || m.sys) return;
  if (tab !== 'chat' && m.uid !== S.me) { unread++; renderTabs(); }
  const fm = el('div', { class: 'fm' }, el('b', { style: 'color:' + m.color, text: m.name }), m.text);
  $('#fsmsgs').append(fm);
  while ($('#fsmsgs').children.length > 5) $('#fsmsgs').firstChild.remove();
  setTimeout(() => fm.remove(), 8000);
}
function sendChat(input) {
  const v = input.value.trim();
  if (v) send({ t: 'chat', text: v });
  input.value = '';
}
$('#chatForm').addEventListener('submit', e => { e.preventDefault(); sendChat($('#chatInput')); });
$('#fsinput').addEventListener('keydown', e => {
  e.stopPropagation(); wake();
  if (e.key === 'Enter') sendChat(e.target);
  if (e.key === 'Escape' && !fsEl()) e.target.blur();
});

/* ---------- queue ---------- */
let dragId = null;
function renderQueue() {
  const cur = S.current && S.current.itemId;
  const edit = can('add');
  $('#queue').replaceChildren(...S.playlist.map((it, i) => {
    const thumb = it.provider === 'youtube' ? 'https://i.ytimg.com/vi/' + it.ref + '/mqdefault.jpg' : it.thumb;
    const li = el('li', { class: 'qi' + (it.id === cur ? ' current' : ''), draggable: edit ? 'true' : null },
      el('div', { class: 'thumb', style: thumb ? 'background-image:url("' + encodeURI(thumb) + '")' : null, text: thumb ? '' : it.provider }),
      el('button', { class: 'meta', type: 'button', title: 'Play this now', onclick: () => { if (needControl()) send({ t: 'playItem', id: it.id }); } },
        el('b', { text: it.title }),
        el('span', {}, it.id === cur ? el('em', { text: 'Now playing · ' }) : null, 'Added by ' + it.by)),
      edit ? el('div', { class: 'acts' },
        el('button', { type: 'button', title: 'Move up', 'aria-label': 'Move up', text: '↑', onclick: () => send({ t: 'move', id: it.id, to: i - 1 }) }),
        el('button', { type: 'button', title: 'Move down', 'aria-label': 'Move down', text: '↓', onclick: () => send({ t: 'move', id: it.id, to: i + 1 }) }),
        el('button', { type: 'button', title: 'Remove from queue', 'aria-label': 'Remove from queue', text: '✕', onclick: () => send({ t: 'remove', id: it.id }) })) : null);
    if (edit) {
      li.addEventListener('dragstart', () => { dragId = it.id; });
      li.addEventListener('dragover', e => { e.preventDefault(); li.classList.add('over'); });
      li.addEventListener('dragleave', () => li.classList.remove('over'));
      li.addEventListener('drop', e => { e.preventDefault(); li.classList.remove('over'); if (dragId && dragId !== it.id) send({ t: 'move', id: dragId, to: i }); dragId = null; });
    }
    return li;
  }));
  $('#qEmpty').hidden = S.playlist.length > 0;
  $('#qClear').hidden = me().role === 'guest' || S.playlist.length < 2;
  renderTabs();
}
$('#qClear').onclick = () => send({ t: 'clear' });

/* ---------- people + settings ---------- */
function renderPeople() {
  const mine = me().role;
  const sorted = [...S.users].sort((a, b) => (b.id === S.me) - (a.id === S.me));
  $('#people').replaceChildren(...sorted.map(u => el('li', { class: 'pi' },
    el('span', { class: 'dot', style: 'background:' + u.color }),
    el('span', { class: 'nm', text: u.name + (u.id === S.me ? ' (you)' : '') }),
    u.inCall ? el('span', { class: 'badge', text: 'in call' }) : null,
    u.role !== 'guest' ? el('span', { class: 'badge ' + u.role, text: u.role === 'mod' ? 'moderator' : 'owner' }) : null,
    mine === 'owner' && u.id !== S.me ? el('button', { class: 'btn small', type: 'button', text: u.role === 'mod' ? 'Remove moderator' : 'Make moderator', onclick: () => send({ t: 'role', uid: u.id, role: u.role === 'mod' ? 'guest' : 'mod' }) }) : null,
    mine !== 'guest' && u.id !== S.me && u.role !== 'owner' && !(u.role === 'mod' && mine !== 'owner') ? el('button', { class: 'btn small danger', type: 'button', text: 'Remove', onclick: () => send({ t: 'kick', uid: u.id }) }) : null)));
  if (document.activeElement !== $('#nameInput')) $('#nameInput').value = me().name;
  renderTabs();
}
$('#nameForm').addEventListener('submit', e => {
  e.preventDefault();
  const v = $('#nameInput').value.trim();
  if (!v) return;
  myName = v; store.set('name', v);
  send({ t: 'rename', name: v });
  toast('Name saved', 1500);
});
function renderSettings() {
  if (document.activeElement !== $('#sName')) $('#sName').value = S.room.name;
  $('#sControl').value = S.settings.control; $('#sAdd').value = S.settings.add;
  $('#sAuto').checked = !!S.settings.autoplay; $('#sLoop').checked = !!S.settings.loop;
}
const patch = p => send({ t: 'settings', patch: p });
$('#sName').onchange = e => patch({ name: e.target.value });
$('#sControl').onchange = e => patch({ control: e.target.value });
$('#sAdd').onchange = e => patch({ add: e.target.value });
$('#sAuto').onchange = e => patch({ autoplay: e.target.checked });
$('#sLoop').onchange = e => patch({ loop: e.target.checked });

function renderAll() { renderTabs(); renderQueue(); renderPeople(); renderSettings(); renderPerms(); renderNow(); }

/* ---------- voice, camera, screen share (peer to peer) ---------- */
const RTC = { on: false, stream: null, screen: null, peers: new Map(), tiles: new Map() };
const nameOf = id => (S.users.find(u => u.id === id) || {}).name || 'Guest';

function addTile(key, stream, label, self) {
  if (RTC.tiles.has(key)) return;
  const v = el('video', { autoplay: true, playsinline: true });
  v.muted = !!self; v.srcObject = stream;
  const t = el('div', { class: 'tile' + (self && key === 'me' ? ' mirror' : '') }, v, el('span', { text: label }));
  RTC.tiles.set(key, t); $('#tiles').append(t);
}
function removeTile(key) { const t = RTC.tiles.get(key); if (t) { t.remove(); RTC.tiles.delete(key); } }

async function callJoin(video) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return toast('Calls need a secure (https) address and a browser with camera support.');
  try {
    RTC.stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: video ? { width: { ideal: 640 }, height: { ideal: 360 } } : false });
  } catch {
    return toast('Your browser blocked the ' + (video ? 'camera or microphone' : 'microphone') + '. Allow it in the address bar and try again.', 6000);
  }
  RTC.on = true;
  addTile('me', RTC.stream, 'You', true);
  send({ t: 'call', on: true });
  renderCall();
}
function callLeave() {
  if (!RTC.on) return;
  send({ t: 'call', on: false });
  for (const id of [...RTC.peers.keys()]) dropPeer(id);
  for (const s of [RTC.stream, RTC.screen]) if (s) s.getTracks().forEach(t => t.stop());
  for (const k of [...RTC.tiles.keys()]) removeTile(k);
  RTC.on = false; RTC.stream = RTC.screen = null;
  renderCall();
}
function syncPeers() {
  if (!RTC.on) return;
  const live = new Set(S.users.filter(u => u.inCall && u.id !== S.me).map(u => u.id));
  if (!S.users.some(u => u.id === S.me && u.inCall)) return; // wait until the server has us in the call
  for (const id of live) if (!RTC.peers.has(id)) makePeer(id);
  for (const id of [...RTC.peers.keys()]) if (!live.has(id)) dropPeer(id);
}
function makePeer(id) {
  const pc = new RTCPeerConnection({ iceServers: CFG.ice });
  const P = { pc, polite: S.me > id, making: false, ignore: false };
  RTC.peers.set(id, P);
  for (const s of [RTC.stream, RTC.screen]) if (s) s.getTracks().forEach(t => pc.addTrack(t, s));
  pc.onicecandidate = e => { if (e.candidate) send({ t: 'rtc', to: id, data: { c: e.candidate } }); };
  pc.onnegotiationneeded = async () => {
    try { P.making = true; await pc.setLocalDescription(); send({ t: 'rtc', to: id, data: { d: pc.localDescription } }); }
    catch (e) { console.warn('rtc offer', e); } finally { P.making = false; }
  };
  pc.ontrack = e => {
    const st = e.streams[0];
    if (!st) return;
    const key = id + ':' + st.id;
    addTile(key, st, nameOf(id), false);
    st.onremovetrack = () => { if (!st.getTracks().length) removeTile(key); };
  };
  pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' && pc.restartIce) pc.restartIce(); };
  return P;
}
function dropPeer(id) {
  const P = RTC.peers.get(id);
  if (!P) return;
  P.pc.close(); RTC.peers.delete(id);
  for (const k of [...RTC.tiles.keys()]) if (k.startsWith(id + ':')) removeTile(k);
}
async function onRtc(from, data) {
  if (!RTC.on || !data) return;
  const P = RTC.peers.get(from) || makePeer(from), pc = P.pc;
  try {
    if (data.d) {
      const clash = data.d.type === 'offer' && (P.making || pc.signalingState !== 'stable');
      P.ignore = !P.polite && clash;
      if (P.ignore) return;
      await pc.setRemoteDescription(data.d);
      if (data.d.type === 'offer') { await pc.setLocalDescription(); send({ t: 'rtc', to: from, data: { d: pc.localDescription } }); }
    } else if (data.c) {
      try { await pc.addIceCandidate(data.c); } catch (e) { if (!P.ignore) throw e; }
    }
  } catch (e) { console.warn('rtc', e); }
}
async function toggleScreen() {
  if (RTC.screen) {
    const tracks = RTC.screen.getTracks();
    for (const P of RTC.peers.values()) P.pc.getSenders().forEach(s => { if (tracks.includes(s.track)) P.pc.removeTrack(s); });
    tracks.forEach(t => t.stop());
    RTC.screen = null; removeTile('screen');
    return renderCall();
  }
  try { RTC.screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }); }
  catch { return; } // the person closed the picker
  RTC.screen.getVideoTracks()[0].onended = () => { if (RTC.screen) toggleScreen(); };
  for (const P of RTC.peers.values()) RTC.screen.getTracks().forEach(t => P.pc.addTrack(t, RTC.screen));
  addTile('screen', RTC.screen, 'Your screen', true);
  renderCall();
}
function renderCall() {
  const box = $('#callbtns');
  const b = (text, fn, cls = '') => el('button', { class: 'btn small ' + cls, type: 'button', text, onclick: fn });
  if (!RTC.on) return box.replaceChildren(b('Join with voice', () => callJoin(false)), b('Join with camera', () => callJoin(true)));
  const a = RTC.stream.getAudioTracks()[0], v = RTC.stream.getVideoTracks()[0];
  box.replaceChildren(
    a ? b(a.enabled ? 'Mute mic' : 'Unmute mic', () => { a.enabled = !a.enabled; renderCall(); }, a.enabled ? '' : 'on') : null,
    v ? b(v.enabled ? 'Turn camera off' : 'Turn camera on', () => { v.enabled = !v.enabled; renderCall(); }, v.enabled ? '' : 'on') : null,
    navigator.mediaDevices.getDisplayMedia ? b(RTC.screen ? 'Stop sharing' : 'Share screen', toggleScreen, RTC.screen ? 'on' : '') : null,
    b('Leave call', callLeave, 'danger'));
}
})();
