import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { erstelleDienst } from '../dienst.mjs';
import { oeffneSpeicher } from '../speicher.mjs';

// Nachrichten zu einem Kunden, Projekt oder Termin, Gruppen, Erwähnungen und Senden aus der
// Warteschlange (siehe nachrichten.mjs).

let server;
let basis;
let speicher;
let betrieb;
const pushes = [];

before(async () => {
  speicher = oeffneSpeicher(':memory:');
  betrieb = speicher.betriebAnlegen('Bau Nord GmbH');
  server = erstelleDienst(speicher, { zeitgeber: false, senden: () => {}, push: async (l) => void pushes.push(...l), adresseHolen: async () => ({ ok: true, json: async () => ({ features: [] }) }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  basis = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function rufe(pfad, { token, body } = {}) {
  const r = await fetch(basis + pfad, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, daten: await r.json().catch(() => null) };
}

async function geraet(name, rolle) {
  const { code } = speicher.einladen(betrieb, name, rolle);
  const r = await rufe('/anmelden', { body: { code, geraet: `Handy ${name}` } });
  assert.equal(r.status, 200, JSON.stringify(r.daten));
  return r.daten;
}

async function pushAn(wer, token) {
  await rufe('/push/token', { token: wer.token, body: { token, plattform: 'android' } });
}

const liste = async (wer) => (await rufe('/nachrichten?seit=0', { token: wer.token })).daten.nachrichten;

let chef, max, eva, fred;

test('Vorgang: nur das Team sieht den Verlauf, Push an Beteiligte, Erwähnung mit eigenem Push', async () => {
  chef = await geraet('Chef', 'verwalter');
  max = await geraet('Max', 'mitarbeiter');
  eva = await geraet('Eva', 'mitarbeiter');
  fred = await geraet('Fred Fremd', 'fremdfahrer');
  await pushAn(chef, 'ExponentPushToken[chef123456789]');
  await pushAn(max, 'ExponentPushToken[max1234567890]');
  await pushAn(eva, 'ExponentPushToken[eva1234567890]');
  await pushAn(fred, 'ExponentPushToken[fred123456789]');

  // Ungültiger Bezug, Gast darf nicht zum Vorgang schreiben.
  assert.equal((await rufe('/nachricht', { token: max.token, body: { an: '*', text: 'x', bezug: 'rechnung:1' } })).status, 400);
  assert.equal((await rufe('/nachricht', { token: fred.token, body: { an: '*', text: 'x', bezug: 'kunde:k1' } })).status, 403);

  // Erste Nachricht am Kunden: Push nur an mitgegebene Beteiligte (Eva), nicht an alle.
  pushes.length = 0;
  const r1 = await rufe('/nachricht', { token: max.token, body: { an: '*', text: 'Schlüssel liegt beim Hausmeister', bezug: 'kunde:k1', bezugTitel: 'Müller GmbH', beteiligte: [eva.mitarbeiter.id, fred.mitarbeiter.id] } });
  assert.equal(r1.status, 200);
  assert.deepEqual(pushes.map((p) => p.to), ['ExponentPushToken[eva1234567890]']);
  assert.equal(pushes[0].title, 'Max · Müller GmbH');
  assert.equal(pushes[0].data.url, '/clients/k1');

  // Antwort vom Chef mit Erwähnung von Eva: Max (hat geschrieben) normal, Eva als Erwähnte.
  pushes.length = 0;
  await rufe('/nachricht', { token: chef.token, body: { an: '*', text: '@Eva bitte Fotos machen', bezug: 'kunde:k1', bezugTitel: 'Müller GmbH', erwaehnt: [eva.mitarbeiter.id, fred.mitarbeiter.id] } });
  const nachZiel = Object.fromEntries(pushes.map((p) => [p.to, p.title]));
  assert.deepEqual(nachZiel, { 'ExponentPushToken[max1234567890]': 'Chef · Müller GmbH', 'ExponentPushToken[eva1234567890]': 'Chef hat Sie erwähnt · Müller GmbH' });

  const beiEva = (await liste(eva)).filter((n) => n.bezug === 'kunde:k1');
  assert.deepEqual(beiEva.map((n) => n.text), ['Schlüssel liegt beim Hausmeister', '@Eva bitte Fotos machen']);
  assert.equal(beiEva[0].bezugTitel, 'Müller GmbH');
  assert.deepEqual(beiEva[1].erwaehnt, [eva.mitarbeiter.id]); // Fred (Gast) fällt heraus

  // Der Fremdfahrer sieht keine Vorgangsnachricht, auch nicht über „Alle“ — gewöhnliche an alle schon.
  await rufe('/nachricht', { token: chef.token, body: { an: '*', text: 'Freitag frei' } });
  const beiFred = await liste(fred);
  assert.equal(beiFred.some((n) => n.bezug), false);
  assert.ok(beiFred.some((n) => n.text === 'Freitag frei'));
});

test('Foto: wird auf Abruf geladen, nur für die, die die Nachricht sehen', async () => {
  const r = await rufe('/nachricht', { token: max.token, body: { an: '*', foto: 'SlBFRw==', fotoTyp: 'image/jpeg', bezug: 'projekt:p7', bezugTitel: 'Dach Lindenstraße' } });
  assert.equal(r.status, 200);
  const n = (await liste(eva)).find((x) => x.id === r.daten.id);
  assert.equal(n.foto, true);
  assert.equal(n.text, '');
  assert.deepEqual((await rufe(`/nachricht/${r.daten.id}/foto`, { token: eva.token })).daten, { daten: 'SlBFRw==', typ: 'image/jpeg' });
  assert.equal((await rufe(`/nachricht/${r.daten.id}/foto`, { token: fred.token })).status, 404);
  assert.equal((await rufe('/nachricht', { token: max.token, body: { an: '*', foto: 'kein base64!' } })).status, 413);
});

test('Warteschlange: dieselbe ID zweimal gesendet ergibt eine Nachricht', async () => {
  const id = 'nm_0123456789abcdef';
  const body = { id, an: '*', text: 'Offline geschrieben', bezug: 'termin:t1', bezugTitel: 'Wartung' };
  const a = await rufe('/nachricht', { token: max.token, body });
  const b = await rufe('/nachricht', { token: max.token, body });
  assert.equal(a.status, 200);
  assert.deepEqual(a.daten, b.daten);
  assert.equal((await liste(eva)).filter((n) => n.id === id).length, 1);
  // Fremde ID desselben Werts: abgelehnt, ungültige Form ebenso.
  assert.equal((await rufe('/nachricht', { token: eva.token, body })).status, 409);
  assert.equal((await rufe('/nachricht', { token: max.token, body: { ...body, id: 'x' } })).status, 400);
});

test('Gruppen: nur der Verwalter legt an, nur Mitglieder sehen und schreiben', async () => {
  assert.equal((await rufe('/gruppe', { token: max.token, body: { name: 'Büro', mitglieder: [max.mitarbeiter.id] } })).status, 403);
  assert.equal((await rufe('/gruppe', { token: chef.token, body: { name: '', mitglieder: [max.mitarbeiter.id] } })).status, 400);
  // Gäste werden nicht Mitglied.
  assert.equal((await rufe('/gruppe', { token: chef.token, body: { name: 'Nur Gast', mitglieder: [fred.mitarbeiter.id] } })).status, 400);
  const g = (await rufe('/gruppe', { token: chef.token, body: { name: 'Baustelle Nord', mitglieder: [max.mitarbeiter.id, fred.mitarbeiter.id] } })).daten;
  assert.match(g.id, /^gr_/);

  assert.deepEqual((await rufe('/gruppen', { token: max.token })).daten, [{ id: g.id, name: 'Baustelle Nord', mitglieder: [max.mitarbeiter.id] }]);
  assert.deepEqual((await rufe('/gruppen', { token: eva.token })).daten, []);
  assert.equal((await rufe('/gruppen', { token: chef.token })).daten.length, 1);

  pushes.length = 0;
  const r = await rufe('/nachricht', { token: chef.token, body: { an: `g:${g.id}`, text: 'Gerüst kommt Montag' } });
  assert.equal(r.status, 200);
  assert.deepEqual(pushes.map((p) => [p.to, p.title]), [['ExponentPushToken[max1234567890]', 'Chef · Baustelle Nord']]);
  assert.equal((await liste(max)).find((n) => n.id === r.daten.id).anName, 'Baustelle Nord');
  assert.equal((await liste(eva)).some((n) => n.id === r.daten.id), false);
  assert.equal((await rufe('/nachricht', { token: eva.token, body: { an: `g:${g.id}`, text: 'darf ich?' } })).status, 403);

  // Eva kommt dazu: sie sieht nun auch die ältere Nachricht der Gruppe.
  assert.equal((await rufe('/gruppe', { token: chef.token, body: { id: g.id, name: 'Baustelle Nord', mitglieder: [max.mitarbeiter.id, eva.mitarbeiter.id] } })).status, 200);
  assert.ok((await liste(eva)).some((n) => n.id === r.daten.id));

  // Gelöscht: keine neuen Nachrichten, die alten bleiben lesbar.
  assert.equal((await rufe('/gruppe/loeschen', { token: chef.token, body: { id: g.id } })).status, 200);
  assert.deepEqual((await rufe('/gruppen', { token: max.token })).daten, []);
  assert.equal((await rufe('/nachricht', { token: max.token, body: { an: `g:${g.id}`, text: 'noch da?' } })).status, 400);
  assert.ok((await liste(max)).some((n) => n.id === r.daten.id));
});

test('Löschen einer Vorgangsnachricht erreicht genau die Geräte, die sie hatten', async () => {
  const r = await rufe('/nachricht', { token: eva.token, body: { an: '*', text: 'Falscher Kunde', bezug: 'kunde:k2', bezugTitel: 'Schmidt' } });
  const vorher = (await rufe('/nachrichten?seit=0', { token: max.token })).daten.rev;
  assert.equal((await rufe(`/nachricht/${r.daten.id}/loeschen`, { token: eva.token, body: {} })).status, 200);
  const neu = (await rufe(`/nachrichten?seit=${vorher}`, { token: max.token })).daten.nachrichten;
  assert.deepEqual(neu.map((n) => [n.id, n.geloescht, n.bezug]), [[r.daten.id, true, 'kunde:k2']]);
  // Der Gast erfährt auch vom Löschen nichts.
  assert.equal((await liste(fred)).some((n) => n.id === r.daten.id), false);
});

test('Ältere App: gewöhnliche Nachrichten wie bisher (Titel, Ziel, Felder)', async () => {
  pushes.length = 0;
  await rufe('/nachricht', { token: eva.token, body: { an: max.mitarbeiter.id, text: 'Kommst du?' } });
  assert.deepEqual(pushes.map((p) => [p.to, p.title, p.data.url]), [['ExponentPushToken[max1234567890]', 'Nachricht von Eva', '/nachrichten']]);
  const n = (await liste(max)).find((x) => x.text === 'Kommst du?');
  assert.deepEqual(Object.keys(n).sort(), ['an', 'anName', 'audio', 'dauerMs', 'id', 'text', 'von', 'vonName', 'zeit']);
});
