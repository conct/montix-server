import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { erstelleDienst } from '../dienst.mjs';
import { oeffneSpeicher } from '../speicher.mjs';
import { erstelleTurn } from '../turn.mjs';

// Anrufe in Montix (rtc.mjs): Anmeldung über die erste Nachricht, Klingeln über WebSocket oder Push,
// Annahme-Rennen zwischen zwei Geräten, Rechte (selber Betrieb, Fremdfahrer nur Disposition),
// Zeitüberschreitung, Besetzt, Auflegen und die ICE-Server (turn.mjs). Vorbild: ForSafe call-test.ts.

let server;
let basis;
let speicher;
let betrieb;
let anderer;
const pushes = [];
const offen = [];

before(async () => {
  speicher = oeffneSpeicher(':memory:');
  betrieb = speicher.betriebAnlegen('Bau Nord GmbH');
  anderer = speicher.betriebAnlegen('Fremdbau AG');
  server = erstelleDienst(speicher, {
    zeitgeber: false,
    senden: () => {},
    push: async (l) => void pushes.push(...l),
    turnUmgebung: {},
    rtcFristen: { klingelMs: 400, nachfristMs: 250, anmeldeMs: 200, pingMs: 0 },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  basis = `127.0.0.1:${server.address().port}`;
});
after(() => {
  for (const c of offen) c.ws.close();
  server.rtc.schliessen();
  server.close();
});

async function rufe(pfad, { token, body } = {}) {
  const r = await fetch(`http://${basis}${pfad}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, daten: await r.json().catch(() => null) };
}

async function geraet(name, rolle = 'mitarbeiter', b = betrieb) {
  const { code } = speicher.einladen(b, name, rolle);
  const r = await rufe('/anmelden', { body: { code, geraet: `Handy ${name}` } });
  assert.equal(r.status, 200, JSON.stringify(r.daten));
  return r.daten;
}

/** WebSocket-Client mit Warteschlange: `naechste(typ)` wartet auf die nächste Nachricht dieses Typs. */
function verbinde(wer, { anmelden = true } = {}) {
  const ws = new WebSocket(`ws://${basis}/rtc`);
  const eingang = [];
  const warten = [];
  const c = {
    ws,
    eingang,
    senden: (n) => ws.send(JSON.stringify(n)),
    naechste(typ, ms = 2000) {
      const i = eingang.findIndex((n) => n.typ === typ);
      if (i >= 0) return Promise.resolve(eingang.splice(i, 1)[0]);
      return new Promise((r, f) => {
        const uhr = setTimeout(() => f(new Error(`kein ${typ}, da: ${JSON.stringify(eingang)}`)), ms);
        warten.push({ typ, r: (n) => (clearTimeout(uhr), r(n)) });
      });
    },
    zu: new Promise((r) => ws.addEventListener('close', (e) => r({ code: e.code, grund: e.reason }))),
    offen: new Promise((r) => ws.addEventListener('open', r)),
  };
  ws.addEventListener('message', (e) => {
    const n = JSON.parse(e.data);
    const i = warten.findIndex((w) => w.typ === n.typ);
    if (i >= 0) warten.splice(i, 1)[0].r(n);
    else eingang.push(n);
  });
  offen.push(c);
  if (anmelden) ws.addEventListener('open', () => c.senden({ typ: 'anmelden', token: wer.token }));
  return c;
}

const bereit = async (wer) => {
  const c = verbinde(wer);
  await c.naechste('bereit');
  return c;
};

const ruhe = (ms = 50) => new Promise((r) => setTimeout(r, ms));

let chef, max, eva, fred, oma;

test('Anmeldung: Token in der ersten Nachricht; ohne, falsch oder als Angehöriger wird getrennt', async () => {
  chef = await geraet('Chef', 'verwalter');
  max = await geraet('Max');
  eva = await geraet('Eva');
  fred = await geraet('Fred Fremd', 'fremdfahrer');

  const ok = verbinde(max);
  const b = await ok.naechste('bereit');
  assert.equal(b.ich, max.mitarbeiter.id);
  ok.ws.close();

  // Nichts geschickt → nach der Frist getrennt.
  const still = verbinde(max, { anmelden: false });
  assert.equal((await still.zu).code, 4001);

  // Falsches Token
  const falsch = verbinde({ token: `${betrieb}.falsch` });
  assert.equal((await falsch.zu).code, 4001);

  // Etwas anderes als anmelden zuerst
  const vorlaut = verbinde(max, { anmelden: false });
  await vorlaut.offen;
  vorlaut.senden({ typ: 'anrufen', an: eva.mitarbeiter.id });
  assert.equal((await vorlaut.zu).code, 4001);

  // Angehörige (Empfänger) haben keine Kollegen.
  const e = speicher.empfaengerEinladen(betrieb, max.mitarbeiter.id, 'Oma');
  const r = await rufe('/anmelden', { body: { code: e.code, geraet: 'Handy Oma' } });
  assert.equal(r.status, 200);
  oma = r.daten;
  const c = verbinde(oma);
  assert.equal((await c.zu).code, 4003);

  // Token gehört nicht in die Adresse: ?token= wird nicht beachtet.
  const url = new WebSocket(`ws://${basis}/rtc?token=${encodeURIComponent(max.token)}`);
  const zu = new Promise((r) => url.addEventListener('close', (ev) => r(ev.code)));
  assert.equal(await zu, 4001);
});

test('Anderer Pfad als /rtc bekommt kein Upgrade', async () => {
  const ws = new WebSocket(`ws://${basis}/abgleich`);
  const ergebnis = await new Promise((r) => {
    ws.addEventListener('error', () => r('fehler'));
    ws.addEventListener('open', () => r('offen'));
  });
  assert.equal(ergebnis, 'fehler');
});

test('Klingeln über WebSocket, Annehmen, Signale in beide Richtungen, Auflegen', async () => {
  const m = await bereit(max);
  const e = await bereit(eva);
  m.senden({ typ: 'anrufen', an: eva.mitarbeiter.id });
  const klingelt = await m.naechste('klingelt');
  assert.equal(klingelt.weg, 'verbunden');
  assert.equal(klingelt.an.name, 'Eva');
  const ein = await e.naechste('eingehend');
  assert.equal(ein.anruf, klingelt.anruf);
  assert.equal(ein.von.name, 'Max');
  assert.ok(ein.bisMs > 0);
  assert.equal(pushes.length, 0, 'verbunden: kein Push');

  e.senden({ typ: 'annehmen', anruf: ein.anruf });
  const [am, ae] = await Promise.all([m.naechste('angenommen'), e.naechste('angenommen')]);
  assert.equal(am.anrufer, true, 'Anrufer schickt das Angebot');
  assert.equal(ae.anrufer, false);
  assert.equal(am.gegenueber.name, 'Eva');
  assert.equal(ae.gegenueber.name, 'Max');

  m.senden({ typ: 'signal', anruf: ein.anruf, daten: { sdp: { type: 'offer', sdp: 'v=0…' } } });
  assert.deepEqual((await e.naechste('signal')).daten, { sdp: { type: 'offer', sdp: 'v=0…' } });
  e.senden({ typ: 'signal', anruf: ein.anruf, daten: { candidate: { candidate: 'candidate:1', sdpMid: '0' } } });
  assert.equal((await m.naechste('signal')).daten.candidate.candidate, 'candidate:1');

  // Ein Dritter kann nicht mitlesen oder einschleusen.
  const c = await bereit(chef);
  c.senden({ typ: 'signal', anruf: ein.anruf, daten: { sdp: 'fremd' } });
  await ruhe();
  assert.equal(m.eingang.filter((n) => n.typ === 'signal').length, 0);
  assert.equal(e.eingang.filter((n) => n.typ === 'signal').length, 0);

  e.senden({ typ: 'auflegen', anruf: ein.anruf });
  assert.equal((await m.naechste('vorbei')).grund, 'aufgelegt');
  await ruhe();
  assert.equal(server.rtc.laufend(), 0, 'nach dem Auflegen nichts mehr im Speicher');
  for (const x of [m, e, c]) x.ws.close();
});

test('Besetzt: wer im Gespräch ist, klingelt nicht ein zweites Mal', async () => {
  const m = await bereit(max);
  const e = await bereit(eva);
  const c = await bereit(chef);
  m.senden({ typ: 'anrufen', an: eva.mitarbeiter.id });
  const { anruf } = await e.naechste('eingehend');
  e.senden({ typ: 'annehmen', anruf });
  await m.naechste('angenommen');
  c.senden({ typ: 'anrufen', an: eva.mitarbeiter.id });
  assert.equal((await c.naechste('vorbei')).grund, 'besetzt');
  // Wer selbst telefoniert, ruft nicht gleichzeitig jemand anderen an.
  m.senden({ typ: 'anrufen', an: chef.mitarbeiter.id });
  assert.equal((await m.naechste('vorbei')).grund, 'schon-im-gespraech');
  m.senden({ typ: 'auflegen', anruf });
  await e.naechste('vorbei');
  for (const x of [m, e, c]) x.ws.close();
});

test('Ablehnen: Anrufer erfährt es, kein „verpasst“-Push', async () => {
  pushes.length = 0;
  const m = await bereit(max);
  const e = await bereit(eva);
  m.senden({ typ: 'anrufen', an: eva.mitarbeiter.id });
  const { anruf } = await e.naechste('eingehend');
  e.senden({ typ: 'ablehnen', anruf });
  assert.equal((await m.naechste('vorbei')).grund, 'abgelehnt');
  await ruhe();
  assert.equal(pushes.length, 0);
  assert.equal(server.rtc.laufend(), 0);
  m.ws.close();
  e.ws.close();
});

test('Nicht verbunden: Push „<Name> ruft an“, beim Anmelden nachgereicht, dann annehmen', async () => {
  pushes.length = 0;
  await rufe('/push/token', { token: chef.token, body: { token: 'ExponentPushToken[chef123456789]', plattform: 'android' } });
  const m = await bereit(max);
  m.senden({ typ: 'anrufen', an: chef.mitarbeiter.id });
  const k = await m.naechste('klingelt');
  assert.equal(k.weg, 'push');
  await ruhe();
  assert.equal(pushes.length, 1);
  const p = pushes[0];
  assert.equal(p.to, 'ExponentPushToken[chef123456789]');
  assert.equal(p.title, 'Max ruft an');
  assert.equal(p.channelId, 'anrufe');
  assert.equal(p.data.url, `/anruf/${k.anruf}?von=${encodeURIComponent(max.mitarbeiter.id)}`);
  assert.ok(p.ttl > 0 && p.ttl <= 1, 'Push verfällt mit dem Klingeln');
  assert.equal(p.data.art, 'klingeln');

  // Chef tippt auf die Mitteilung, die App verbindet sich und bekommt den Anruf.
  const c = verbinde(chef);
  await c.naechste('bereit');
  const ein = await c.naechste('eingehend');
  assert.equal(ein.anruf, k.anruf);
  assert.ok(ein.bisMs < 400);
  c.senden({ typ: 'annehmen', anruf: ein.anruf });
  await m.naechste('angenommen');
  m.senden({ typ: 'auflegen', anruf: ein.anruf });
  assert.equal((await c.naechste('vorbei')).grund, 'aufgelegt');
  m.ws.close();
  c.ws.close();
});

test('Weder verbunden noch Push: sofort „nicht erreichbar“, nichts bleibt liegen', async () => {
  const m = await bereit(max);
  m.senden({ typ: 'anrufen', an: eva.mitarbeiter.id }); // Eva hat kein Push-Token und ist nicht verbunden
  const v = await m.naechste('vorbei');
  assert.equal(v.grund, 'nicht-erreichbar');
  assert.equal(v.anruf, null);
  assert.equal(server.rtc.laufend(), 0);
  m.ws.close();
});

test('Zeitüberschreitung: „keine Antwort“ an den Anrufer, „Verpasster Anruf“ als Push', async () => {
  pushes.length = 0;
  const m = await bereit(max);
  const c = await bereit(chef);
  m.senden({ typ: 'anrufen', an: chef.mitarbeiter.id });
  const { anruf } = await c.naechste('eingehend');
  assert.equal((await m.naechste('vorbei', 1500)).grund, 'keine-antwort');
  const v = await c.naechste('vorbei');
  assert.equal(v.anruf, anruf);
  assert.equal(v.grund, 'keine-antwort');
  await ruhe();
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].title, 'Verpasster Anruf');
  assert.match(pushes[0].body, /Max/);
  assert.equal(pushes[0].data.art, 'verpasst');
  assert.equal(pushes[0].ttl, undefined, '„verpasst“ verfällt nicht');
  assert.equal(server.rtc.laufend(), 0);
  m.ws.close();
  c.ws.close();
});

test('Anrufer legt beim Klingeln auf: beim Angerufenen abgebrochen und verpasst', async () => {
  pushes.length = 0;
  const m = await bereit(max);
  const c = await bereit(chef);
  m.senden({ typ: 'anrufen', an: chef.mitarbeiter.id });
  const { anruf } = await c.naechste('eingehend');
  m.senden({ typ: 'auflegen', anruf });
  assert.equal((await c.naechste('vorbei')).grund, 'abgebrochen');
  await ruhe();
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].title, 'Verpasster Anruf');
  // Anrufer verliert die Verbindung beim Klingeln: genauso.
  m.senden({ typ: 'anrufen', an: chef.mitarbeiter.id });
  await c.naechste('eingehend');
  m.ws.close();
  assert.equal((await c.naechste('vorbei')).grund, 'abgebrochen');
  c.ws.close();
});

test('Annahme-Rennen: Handy und PC nehmen gleichzeitig an — genau eines gewinnt', async () => {
  const eva2 = await geraet('Eva'); // zweites Gerät derselben Person
  assert.equal(eva2.mitarbeiter.id, eva.mitarbeiter.id);
  const m = await bereit(max);
  const e1 = await bereit(eva);
  const e2 = await bereit(eva2);
  m.senden({ typ: 'anrufen', an: eva.mitarbeiter.id });
  const [a1, a2] = await Promise.all([e1.naechste('eingehend'), e2.naechste('eingehend')]);
  assert.equal(a1.anruf, a2.anruf);
  e1.senden({ typ: 'annehmen', anruf: a1.anruf });
  e2.senden({ typ: 'annehmen', anruf: a2.anruf });
  const sieger = await Promise.race([e1.naechste('angenommen').then(() => e1), e2.naechste('angenommen').then(() => e2)]);
  const verlierer = sieger === e1 ? e2 : e1;
  assert.equal((await verlierer.naechste('vorbei')).grund, 'anderswo');
  await m.naechste('angenommen');
  await ruhe();
  assert.equal(verlierer.eingang.filter((n) => n.typ === 'angenommen').length, 0, 'Verlierer bekommt kein Gespräch');
  // Signale gehen nur an das Gerät, das angenommen hat.
  m.senden({ typ: 'signal', anruf: a1.anruf, daten: { sdp: 'x' } });
  await sieger.naechste('signal');
  await ruhe();
  assert.equal(verlierer.eingang.filter((n) => n.typ === 'signal').length, 0);
  m.senden({ typ: 'auflegen', anruf: a1.anruf });
  await sieger.naechste('vorbei');
  for (const x of [m, e1, e2]) x.ws.close();
});

test('Rechte: Fremdfahrer nur die Disposition, kein anderer Betrieb, nicht sich selbst, nicht Inaktive', async () => {
  const f = await bereit(fred);
  const c = await bereit(chef);
  const m = await bereit(max);
  // Fremdfahrer → Mitarbeiter ohne Disposition: verboten (sieht ihn auch in /kollegen nicht).
  f.senden({ typ: 'anrufen', an: max.mitarbeiter.id });
  assert.equal((await f.naechste('vorbei')).grund, 'verboten');
  const sichtbar = (await rufe('/kollegen', { token: fred.token })).daten.map((k) => k.id);
  assert.ok(!sichtbar.includes(max.mitarbeiter.id));
  assert.ok(sichtbar.includes(chef.mitarbeiter.id));
  // Fremdfahrer → Verwalter: erlaubt.
  f.senden({ typ: 'anrufen', an: chef.mitarbeiter.id });
  const { anruf } = await c.naechste('eingehend');
  f.senden({ typ: 'auflegen', anruf });
  await c.naechste('vorbei');
  // Mitarbeiter mit Recht „Disposition“ darf der Fremdfahrer auch anrufen.
  speicher.rechteSetzen(speicher.pruefe(max.token).db, max.mitarbeiter.id, ['recht:dispo']);
  f.senden({ typ: 'anrufen', an: max.mitarbeiter.id });
  const zwei = await m.naechste('eingehend');
  f.senden({ typ: 'auflegen', anruf: zwei.anruf });
  await m.naechste('vorbei');
  speicher.rechteSetzen(speicher.pruefe(max.token).db, max.mitarbeiter.id, null);
  // Das Team darf den Fremdfahrer anrufen (er steht in ihrer Kollegenliste).
  m.senden({ typ: 'anrufen', an: fred.mitarbeiter.id });
  const drei = await f.naechste('eingehend');
  m.senden({ typ: 'auflegen', anruf: drei.anruf });
  await f.naechste('vorbei');
  // Sich selbst, unbekannte ID, Person aus einem anderen Betrieb
  const fremd = await geraet('Ulla Anders', 'mitarbeiter', anderer);
  for (const an of [max.mitarbeiter.id, 'ma_gibtsnicht', fremd.mitarbeiter.id, 42]) {
    m.senden({ typ: 'anrufen', an });
    assert.equal((await m.naechste('vorbei')).grund, 'verboten', String(an));
  }
  // Inaktive Person
  const db = speicher.pruefe(chef.token).db;
  const weg = await geraet('Weg Gegangen');
  speicher.mitarbeiterAktiv(db, weg.mitarbeiter.id, false);
  m.senden({ typ: 'anrufen', an: weg.mitarbeiter.id });
  assert.equal((await m.naechste('vorbei')).grund, 'verboten');
  // Wer inzwischen deaktiviert ist, kann auch mit offener Verbindung nicht mehr anrufen.
  const bald = await geraet('Bald Weg');
  const b = await bereit(bald);
  speicher.mitarbeiterAktiv(db, bald.mitarbeiter.id, false);
  b.senden({ typ: 'anrufen', an: chef.mitarbeiter.id });
  assert.equal((await b.zu).code, 4001);
  for (const x of [f, c, m]) x.ws.close();
});

test('Funkloch im Gespräch: Gegenüber erfährt es, Wiederkommen geht, sonst Ende nach der Nachfrist', async () => {
  const m = await bereit(max);
  let e = await bereit(eva);
  m.senden({ typ: 'anrufen', an: eva.mitarbeiter.id });
  const { anruf } = await e.naechste('eingehend');
  e.senden({ typ: 'annehmen', anruf });
  await m.naechste('angenommen');
  e.ws.close();
  assert.equal((await m.naechste('gegenueber-weg')).anruf, anruf);
  e = await bereit(eva); // dasselbe Gerät (Token) kommt zurück
  assert.equal((await m.naechste('gegenueber-zurueck')).anruf, anruf);
  m.senden({ typ: 'signal', anruf, daten: { candidate: 'neu' } });
  await e.naechste('signal');
  e.ws.close();
  await m.naechste('gegenueber-weg');
  assert.equal((await m.naechste('vorbei', 1500)).grund, 'verbindung');
  assert.equal(server.rtc.laufend(), 0);
  m.ws.close();
});

test('Zu viele Anrufe in einer Minute werden gebremst', async () => {
  const m = await bereit(max);
  let gebremst = false;
  for (let i = 0; i < 12; i++) {
    m.senden({ typ: 'anrufen', an: eva.mitarbeiter.id });
    const v = await m.naechste('vorbei');
    if (v.grund === 'zu-viele') gebremst = true;
  }
  assert.ok(gebremst);
  m.ws.close();
});

test('ICE-Server: ohne Schlüssel nur STUN; Empfänger nicht, Fremdfahrer schon', async () => {
  const r = await rufe('/rtc/ice-servers', { token: max.token });
  assert.equal(r.status, 200);
  assert.equal(r.daten.turn, false);
  assert.ok(r.daten.iceServers[0].urls.every((u) => u.startsWith('stun:')));
  assert.equal((await rufe('/rtc/ice-servers', { token: fred.token })).status, 200);
  assert.equal((await rufe('/rtc/ice-servers')).status, 401);
  assert.equal((await rufe('/rtc/ice-servers', { token: oma.token })).status, 403);
});

test('TURN über Cloudflare: kurzlebig geholt, zwischengespeichert, Port 53 weg, Schlüssel nie in der Antwort', async () => {
  const aufrufe = [];
  let zeit = 1_000_000;
  const holen = async (url, opt) => {
    aufrufe.push({ url, opt });
    return {
      ok: true,
      json: async () => ({
        iceServers: [
          { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
          { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:53?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'kurz', credential: 'lebig' },
        ],
      }),
    };
  };
  const turn = erstelleTurn({ umgebung: { CLOUDFLARE_TURN_KEY_ID: 'schluessel-id', CLOUDFLARE_TURN_API_TOKEN: 'geheim-token' }, holen, jetzt: () => zeit });
  const a = await turn.iceServers();
  assert.equal(a.turn, true);
  assert.equal(aufrufe.length, 1);
  assert.match(aufrufe[0].url, /\/v1\/turn\/keys\/schluessel-id\/credentials\/generate-ice-servers$/);
  assert.equal(aufrufe[0].opt.headers.authorization, 'Bearer geheim-token');
  assert.ok(JSON.parse(aufrufe[0].opt.body).ttl >= 3600);
  const urls = a.iceServers.flatMap((s) => s.urls);
  assert.ok(!urls.some((u) => /:53(\?|$)/.test(u)), 'Port 53 aussortiert');
  assert.ok(urls.includes('turns:turn.cloudflare.com:443?transport=tcp'));
  assert.ok(!JSON.stringify(a).includes('geheim-token') && !JSON.stringify(a).includes('schluessel-id'));
  await turn.iceServers();
  assert.equal(aufrufe.length, 1, 'aus dem Zwischenspeicher');
  zeit += 31 * 60 * 1000;
  await turn.iceServers();
  assert.equal(aufrufe.length, 2, 'nach 30 Minuten neu');

  // Cloudflare antwortet nicht: STUN, ohne das Token ins Log zu schreiben.
  const fehlerLog = [];
  const alt = console.error;
  console.error = (...x) => fehlerLog.push(x.join(' '));
  try {
    const kaputt = erstelleTurn({ umgebung: { CLOUDFLARE_TURN_KEY_ID: 'k', CLOUDFLARE_TURN_API_TOKEN: 'geheim-token' }, holen: async () => ({ ok: false, status: 401 }) });
    const b = await kaputt.iceServers();
    assert.equal(b.turn, false);
    assert.ok(!fehlerLog.join(' ').includes('geheim-token'));
  } finally {
    console.error = alt;
  }

  // Eigener TURN eines Betriebs
  const eigen = await erstelleTurn({ umgebung: { TURN_URL: 'turn:turn.example:3478', TURN_USERNAME: 'u', TURN_PASSWORD: 'p' } }).iceServers();
  assert.equal(eigen.turn, true);
  assert.equal(eigen.iceServers.at(-1).credential, 'p');
});

test('Vertrag zur Auftragsverarbeitung fehlt (zentral): keine Anrufe, wie bei /kollegen', async () => {
  const s2 = oeffneSpeicher(':memory:');
  const b2 = s2.betriebAnlegen('Ohne AVV');
  const srv = erstelleDienst(s2, { zeitgeber: false, senden: () => {}, push: async () => {}, vertragPflicht: true, turnUmgebung: {}, rtcFristen: { pingMs: 0 } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const { code } = s2.einladen(b2, 'Vera', 'verwalter');
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/anmelden`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, geraet: 'x' }) });
    const { token } = await r.json();
    const ws = new WebSocket(`ws://127.0.0.1:${srv.address().port}/rtc`);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ typ: 'anmelden', token })));
    const code2 = await new Promise((res) => ws.addEventListener('close', (e) => res(e.code)));
    assert.equal(code2, 4451);
  } finally {
    srv.rtc.schliessen();
    srv.close();
  }
});
