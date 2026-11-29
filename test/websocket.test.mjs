import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { after, before, test } from 'node:test';

import { annahmeSchluessel, annehmen, frame } from '../websocket.mjs';

// Der eigene WebSocket-Server (websocket.mjs): Handshake, Frames, Maskierung, Ping/Pong, Close und
// Größenlimit — mit einem rohen TCP-Client, der genau die Bytes schickt, die ein Browser schicken würde.
// Dazu ein Durchgang mit dem eingebauten WebSocket von Node (wie im Browser).

let server;
let port;
const verbindungen = [];

before(async () => {
  server = createServer((_req, res) => res.end('kein upgrade'));
  server.on('upgrade', (req, socket, head) => {
    const ping = Number(new URL(req.url, 'http://x').searchParams.get('ping') ?? 0);
    const v = annehmen(req, socket, head, { grenze: 1024, pingMs: ping });
    if (!v) return;
    verbindungen.push(v);
    // Echo: was kommt, geht zurück; „zu“ schließt mit 4000.
    v.on('nachricht', (t) => (t === 'zu' ? v.schliessen(4000, 'tschüss') : v.senden(`echo:${t}`)));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
after(() => {
  for (const v of verbindungen) v.trennen();
  server.close();
});

const SCHLUESSEL = 'dGhlIHNhbXBsZSBub25jZQ==';
const maske = () => Buffer.from([0x12, 0x34, 0x56, 0x78]);

/** Roher Client: Handshake schicken, Antwortkopf lesen, danach Frames vom Server zerlegen. */
function roh({ kopf = {}, pfad = '/' } = {}) {
  return new Promise((fertig, fehler) => {
    const s = connect(port, '127.0.0.1');
    let puffer = Buffer.alloc(0);
    let antwort = null;
    const frames = [];
    const warten = [];
    const zerlegen = () => {
      for (;;) {
        if (puffer.length < 2) return;
        let laenge = puffer[1] & 0x7f;
        let pos = 2;
        if (laenge === 126) {
          if (puffer.length < 4) return;
          laenge = puffer.readUInt16BE(2);
          pos = 4;
        }
        if (puffer.length < pos + laenge) return;
        const f = { fin: !!(puffer[0] & 0x80), opcode: puffer[0] & 0x0f, maskiert: !!(puffer[1] & 0x80), daten: puffer.subarray(pos, pos + laenge) };
        puffer = puffer.subarray(pos + laenge);
        const w = warten.shift();
        if (w) w(f);
        else frames.push(f);
      }
    };
    const client = {
      s,
      get antwort() {
        return antwort;
      },
      senden: (b) => s.write(b),
      naechster: () => new Promise((r) => (frames.length ? r(frames.shift()) : warten.push(r))),
      zu: new Promise((r) => s.on('close', r)),
    };
    s.on('error', fehler);
    s.on('data', (d) => {
      puffer = Buffer.concat([puffer, d]);
      if (!antwort) {
        const ende = puffer.indexOf('\r\n\r\n');
        if (ende < 0) return;
        antwort = puffer.subarray(0, ende).toString();
        puffer = puffer.subarray(ende + 4);
        fertig(client);
      }
      zerlegen();
    });
    const k = { Host: `127.0.0.1:${port}`, Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': SCHLUESSEL, 'Sec-WebSocket-Version': '13', ...kopf };
    s.write(`GET ${pfad} HTTP/1.1\r\n${Object.entries(k).filter(([, w]) => w !== null).map(([n, w]) => `${n}: ${w}`).join('\r\n')}\r\n\r\n`);
  });
}

const closeCode = (f) => (f.daten.length >= 2 ? f.daten.readUInt16BE(0) : null);

test('Handshake: Sec-WebSocket-Accept nach RFC 6455 (Beispiel aus 1.3)', async () => {
  assert.equal(annahmeSchluessel(SCHLUESSEL), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  const c = await roh();
  assert.match(c.antwort, /^HTTP\/1\.1 101 /);
  assert.match(c.antwort, /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
  // Erweiterungen werden nicht angenommen.
  assert.doesNotMatch(c.antwort, /Sec-WebSocket-Extensions/i);
  c.s.destroy();
});

test('Handshake: falsche Version → 426, kein oder kaputter Schlüssel → 400', async () => {
  const a = await roh({ kopf: { 'Sec-WebSocket-Version': '8' } });
  assert.match(a.antwort, /^HTTP\/1\.1 426 /);
  assert.match(a.antwort, /Sec-WebSocket-Version: 13/);
  const b = await roh({ kopf: { 'Sec-WebSocket-Key': null } });
  assert.match(b.antwort, /^HTTP\/1\.1 400 /);
  const c = await roh({ kopf: { 'Sec-WebSocket-Key': 'kurz' } });
  assert.match(c.antwort, /^HTTP\/1\.1 400 /);
  const d = await roh({ kopf: { Upgrade: 'h2c' } });
  assert.match(d.antwort, /^HTTP\/1\.1 400 /);
});

test('Frames: maskierter Text kommt an, Antwort geht unmaskiert zurück; auch 16-Bit-Länge', async () => {
  const c = await roh();
  c.senden(frame(0x1, 'hallo', { maske: maske() }));
  const f = await c.naechster();
  assert.equal(f.opcode, 0x1);
  assert.equal(f.fin, true);
  assert.equal(f.maskiert, false, 'Server maskiert nicht');
  assert.equal(f.daten.toString(), 'echo:hallo');
  const lang = 'ä'.repeat(300); // 600 Bytes → 16-Bit-Länge
  c.senden(frame(0x1, lang, { maske: maske() }));
  assert.equal((await c.naechster()).daten.toString(), `echo:${lang}`);
  c.s.destroy();
});

test('Frames: Nachricht in Stücken (Fortsetzung) wird zusammengesetzt, Ping dazwischen geht', async () => {
  const c = await roh();
  c.senden(frame(0x1, 'Gu', { fin: false, maske: maske() }));
  c.senden(frame(0x9, 'p', { maske: maske() })); // Steuer-Frame mitten in der Nachricht ist erlaubt
  c.senden(frame(0x0, 'ten ', { fin: false, maske: maske() }));
  // Ein Frame in zwei TCP-Stücken
  const letzt = frame(0x0, 'Tag', { maske: maske() });
  c.senden(letzt.subarray(0, 3));
  await new Promise((r) => setTimeout(r, 20));
  c.senden(letzt.subarray(3));
  const pong = await c.naechster();
  assert.equal(pong.opcode, 0xa);
  assert.equal(pong.daten.toString(), 'p');
  assert.equal((await c.naechster()).daten.toString(), 'echo:Guten Tag');
  c.s.destroy();
});

test('Maskierung ist Pflicht: unmaskierter Frame → Close 1002', async () => {
  const c = await roh();
  c.senden(frame(0x1, 'ohne maske'));
  const f = await c.naechster();
  assert.equal(f.opcode, 0x8);
  assert.equal(closeCode(f), 1002);
  c.s.destroy();
});

test('Größenlimit: zu große Nachricht → Close 1009, auch über Stücke verteilt', async () => {
  const c = await roh();
  c.senden(frame(0x1, 'x'.repeat(2000), { maske: maske() }));
  assert.equal(closeCode(await c.naechster()), 1009);
  c.s.destroy();
  const d = await roh();
  d.senden(frame(0x1, 'x'.repeat(800), { fin: false, maske: maske() }));
  d.senden(frame(0x0, 'x'.repeat(800), { maske: maske() }));
  assert.equal(closeCode(await d.naechster()), 1009);
  d.s.destroy();
});

test('Kein UTF-8 → 1007, Binär → 1003, RSV gesetzt → 1002', async () => {
  const a = await roh();
  a.senden(frame(0x1, Buffer.from([0xc3, 0x28]), { maske: maske() }));
  assert.equal(closeCode(await a.naechster()), 1007);
  a.s.destroy();
  const b = await roh();
  b.senden(frame(0x2, Buffer.from([1, 2, 3]), { maske: maske() }));
  assert.equal(closeCode(await b.naechster()), 1003);
  b.s.destroy();
  const c = await roh();
  const f = frame(0x1, 'x', { maske: maske() });
  f[0] |= 0x40;
  c.senden(f);
  assert.equal(closeCode(await c.naechster()), 1002);
  c.s.destroy();
});

test('Close: Gerät schließt mit 1000 → Server antwortet mit Close und beendet', async () => {
  const c = await roh();
  const n = Buffer.alloc(2);
  n.writeUInt16BE(1000);
  c.senden(frame(0x8, n, { maske: maske() }));
  const f = await c.naechster();
  assert.equal(f.opcode, 0x8);
  assert.equal(closeCode(f), 1000);
  await c.zu;
  const v = verbindungen.at(-1);
  assert.equal(v.offen, false);
});

test('Close vom Server mit Code und Grund', async () => {
  const c = await roh();
  c.senden(frame(0x1, 'zu', { maske: maske() }));
  const f = await c.naechster();
  assert.equal(f.opcode, 0x8);
  assert.equal(closeCode(f), 4000);
  assert.equal(f.daten.subarray(2).toString(), 'tschüss');
  c.s.destroy();
});

test('Ping vom Server: wer nicht mit Pong antwortet, wird getrennt', async () => {
  const c = await roh({ pfad: '/?ping=40' });
  const f = await c.naechster();
  assert.equal(f.opcode, 0x9, 'Server pingt');
  await c.zu; // kein Pong → nach dem nächsten Takt getrennt
});

test('Ping vom Server: mit Pong bleibt die Verbindung', async () => {
  const c = await roh({ pfad: '/?ping=40' });
  for (let i = 0; i < 3; i++) {
    const f = await c.naechster();
    assert.equal(f.opcode, 0x9);
    c.senden(frame(0xa, f.daten, { maske: maske() }));
  }
  c.senden(frame(0x1, 'noch da', { maske: maske() }));
  let f;
  do f = await c.naechster();
  while (f.opcode === 0x9);
  assert.equal(f.daten.toString(), 'echo:noch da');
  c.s.destroy();
});

test('Eingebauter WebSocket von Node (wie im Browser) spricht mit dem Server', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  await new Promise((r, f) => {
    ws.onopen = r;
    ws.onerror = f;
  });
  const antwort = new Promise((r) => (ws.onmessage = (e) => r(e.data)));
  ws.send('Grüß Gott 👋');
  assert.equal(await antwort, 'echo:Grüß Gott 👋');
  const zu = new Promise((r) => (ws.onclose = (e) => r(e.code)));
  ws.send('zu');
  assert.equal(await zu, 4000);
});
