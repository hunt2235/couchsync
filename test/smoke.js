'use strict';
/* Protocol smoke test: starts the server on a spare port and drives two clients. */
const { spawn } = require('child_process');
const os = require('os'), fs = require('fs'), path = require('path'), assert = require('assert');
const WebSocket = require('ws');

const PORT = 39000 + (process.pid % 900);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'couchsync-'));
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DATA_DIR: dir }, stdio: 'inherit' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

function client(room, key, name) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws?room=${room}`);
  const c = { ws, log: [], last: t => [...c.log].reverse().find(m => m.t === t), send: m => ws.send(JSON.stringify(m)) };
  ws.on('message', d => c.log.push(JSON.parse(d)));
  return new Promise(res => ws.on('open', () => { c.send({ t: 'join', key, name }); res(c); }));
}

(async () => {
  await sleep(600);
  const { parseMedia } = require('../server.js'); // does not start a second server
  assert.deepStrictEqual(parseMedia('https://youtu.be/dQw4w9WgXcQ?t=1m5s').start, 65);
  assert.strictEqual(parseMedia('https://www.youtube.com/shorts/abcdefghijk').provider, 'youtube');
  assert.strictEqual(parseMedia('https://vimeo.com/76979871').provider, 'vimeo');
  assert.strictEqual(parseMedia('https://www.twitch.tv/videos/123').ref, 'v:123');
  assert.strictEqual(parseMedia('https://twitch.tv/somechannel').ref, 'c:somechannel');
  assert.strictEqual(parseMedia('https://soundcloud.com/a/b').provider, 'soundcloud');
  assert.strictEqual(parseMedia('https://example.com/a/clip.mp4').provider, 'file');
  assert.strictEqual(parseMedia('javascript:alert(1)'), null);

  const r = await fetch(`http://localhost:${PORT}/api/rooms`, { method: 'POST', body: JSON.stringify({ name: 'Test', key: 'owner-key' }) });
  const { id } = await r.json();
  assert.ok(id);
  assert.strictEqual((await fetch(`http://localhost:${PORT}/r/${id}`)).status, 200);
  assert.ok([403, 404].includes((await fetch(`http://localhost:${PORT}/..%2fserver.js`)).status), 'no path traversal');

  const a = await client(id, 'owner-key', 'Ann'), b = await client(id, 'guest-key', 'Bo');
  await sleep(200);
  assert.strictEqual(a.last('users').users.length, 2);
  assert.strictEqual(a.last('users').users.find(u => u.name === 'Ann').role, 'owner');

  b.send({ t: 'add', url: 'https://example.com/one.mp4' });
  await sleep(150);
  let cur = a.last('sync').current;
  assert.ok(cur.playing && cur.itemId, 'first add starts playing');
  b.send({ t: 'add', url: 'https://example.com/two.mp4' });
  b.send({ t: 'pause', pos: 12.5 });
  await sleep(150);
  cur = a.last('sync').current;
  assert.ok(!cur.playing && cur.position === 12.5, 'guest can pause by default');

  a.send({ t: 'settings', patch: { control: 'mods' } });
  await sleep(100);
  b.send({ t: 'play', pos: 0 });
  await sleep(150);
  assert.ok(!a.last('sync').current.playing, 'guest blocked when control is mods-only');
  assert.ok(b.last('error'), 'guest told why');

  a.send({ t: 'role', uid: b.last('welcome').you, role: 'mod' });
  await sleep(100);
  b.send({ t: 'play', pos: 30 });
  await sleep(150);
  assert.ok(a.last('sync').current.playing, 'moderator can play');

  a.send({ t: 'next' });
  await sleep(150);
  const pl = a.last('playlist').playlist;
  assert.strictEqual(a.last('sync').current.itemId, pl[1].id, 'next advances');
  a.send({ t: 'move', id: pl[1].id, to: 0 });
  a.send({ t: 'chat', text: '  hello  ' });
  await sleep(150);
  assert.strictEqual(b.last('playlist').playlist[0].id, pl[1].id, 'move reorders');
  assert.strictEqual(b.log.filter(m => m.t === 'chat' && !m.msg.sys).pop().msg.text, 'hello');

  a.send({ t: 'call', on: true }); b.send({ t: 'call', on: true });
  await sleep(100);
  a.send({ t: 'rtc', to: b.last('welcome').you, data: { x: 1 } });
  await sleep(100);
  assert.deepStrictEqual(b.last('rtc').data, { x: 1 }, 'signalling relays');

  a.send({ t: 'kick', uid: b.last('welcome').you });
  await sleep(200);
  assert.strictEqual(b.last('error').code, 'kicked');
  assert.strictEqual(a.last('users').users.length, 1);

  await sleep(2300); // let the debounced save land
  assert.ok(fs.existsSync(path.join(dir, 'rooms.json')), 'rooms persisted');
  console.log('All checks passed.');
  a.ws.close(); srv.kill();
  process.exit(0);
})().catch(e => { console.error(e); srv.kill(); process.exit(1); });
