import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import { erstelleDienst } from '../dienst.mjs';
import { erstelleParkplaetze } from '../parkplaetze.mjs';
import { oeffneSpeicher } from '../speicher.mjs';

const ordner = mkdtempSync(join(tmpdir(), 'park-'));
const SPALTEN = ['id', 'land', 'art', 'name', 'lat', 'lon', 'strasse', 'lkw', 'lkw_plaetze', 'bus', 'bus_plaetze', 'hoehe', 'gebuehr', 'toilette', 'dusche', 'essen', 'laden', 'tanken', 'adblue', 'strom', 'licht', 'bewacht', 'offen', 'telefon', 'web', 'betreiber', 'ort', 'seite'];
const kennung = (n) => `testkennung-${String(n).padStart(8, '0')}`;
let server;
let basis;

before(async () => {
  const db = new DatabaseSync(join(ordner, 'p.sqlite'));
  db.exec(`create table platz (${SPALTEN.join(',')}); create table meta (schluessel, wert); insert into meta values ('stand','2026-11-22'),('laender','de')`);
  const neu = (x) => {
    const z = { land: 'de', art: 1, lkw: null, ...x };
    db.prepare(`insert into platz values (${SPALTEN.map(() => '?').join(',')})`).run(...SPALTEN.map((s) => z[s] ?? null));
  };
  neu({ id: 'w1', art: 0, name: 'Autohof Test', lat: 51.05, lon: 13.6, strasse: 'A 4', lkw: 1, lkw_plaetze: 67, dusche: 1, gebuehr: 1 });
  neu({ id: 'w2', name: 'Dresdner Tor', lat: 51.06, lon: 13.5, strasse: 'A 4', toilette: 1, gebuehr: 0 });
  neu({ id: 'w3', name: 'Nur Pkw', lat: 51.05, lon: 13.61, strasse: 'A 17', lkw: 0 });
  neu({ id: 'n4', art: 2, lat: 51.051, lon: 13.601, lkw: 1, hoehe: 3.2 });
  neu({ id: 'n5', art: 2, lat: 51.052, lon: 13.602, bus: 1, bus_plaetze: 4 });
  db.close();
  process.env.MONTIX_PARKPLAETZE = join(ordner, 'p.sqlite');
  server = erstelleDienst(oeffneSpeicher(':memory:'), { zeitgeber: false, senden: () => {}, push: async () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  basis = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  delete process.env.MONTIX_PARKPLAETZE;
  // Unter Windows hält der Dienst die Datei bis zum Prozessende offen.
  try {
    rmSync(ordner, { recursive: true, force: true });
  } catch {}
});

const holen = async (q) => {
  const r = await fetch(`${basis}/parkplaetze?${q}`);
  return { status: r.status, ...(await r.json()) };
};
const ids = (r) => r.plaetze.map((p) => p.id);
const melden = (daten) => fetch(`${basis}/parkplaetze/meldung`, { method: 'POST', body: JSON.stringify(daten) });

test('Suche: nächste zuerst, nach Fahrzeug, Ausstattung, Autobahn, Name und Ausschnitt', async () => {
  assert.deepEqual(ids(await holen('lat=51.05&lon=13.6&fahrzeug=lkw')), ['w1', 'w2']); // Pkw-Platz und 3,20 m fehlen
  assert.deepEqual(ids(await holen('lat=51.05&lon=13.6&fahrzeug=bus')).sort(), ['n5', 'w1', 'w2', 'w3']);
  assert.deepEqual(ids(await holen('lat=51.05&lon=13.6&fahrzeug=lkw&will=dusche')), ['w1']);
  assert.deepEqual(ids(await holen('lat=51.05&lon=13.6&will=kostenlos')), ['w2']);
  assert.deepEqual(ids(await holen('q=a4&lat=51.06&lon=13.5')), ['w2', 'w1']);
  assert.deepEqual(ids(await holen('q=Dresdner')), ['w2']);
  assert.deepEqual(ids(await holen('kasten=51.0,13.4,51.1,13.55')), ['w2']);
  assert.deepEqual(ids(await holen("ids=w1,x';drop,n5")).sort(), ['n5', 'w1']);
  assert.equal((await holen('lat=51.05&lon=13.6')).plaetze.find((p) => p.id === 'w1').meter, 0);
  assert.equal((await holen('')).status, 400);
  assert.equal((await holen('lat=abc&lon=1')).status, 400);
  assert.equal((await holen('kasten=1,2,3')).status, 400);
  assert.deepEqual(await (await fetch(`${basis}/parkplaetze/info`)).json(), { daten: true, stand: '2026-11-22', laender: ['de'], anzahl: 5 });
});

test('Meldung: ohne Anmeldung, je Handy eine, Mehrheit gilt, Falsches abgewiesen', async () => {
  const r = await melden({ platz: 'w1', stand: 'voll', kennung: kennung(1) });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).belegung.stand, 'voll');
  await melden({ platz: 'w1', stand: 'voll', kennung: kennung(2) });
  await melden({ platz: 'w1', stand: 'frei', kennung: kennung(3) });
  let b = (await holen('ids=w1')).plaetze[0].belegung;
  assert.equal(b.stand, 'voll');
  assert.equal(b.anzahl, 2);
  await melden({ platz: 'w1', stand: 'frei', kennung: kennung(1) }); // dasselbe Handy ändert seine Meldung
  b = (await holen('ids=w1')).plaetze[0].belegung;
  assert.deepEqual([b.stand, b.anzahl], ['frei', 2]);
  assert.equal((await melden({ platz: 'gibtsnicht', stand: 'frei', kennung: kennung(1) })).status, 404);
  assert.equal((await melden({ platz: 'w1', stand: 'egal', kennung: kennung(1) })).status, 400);
  assert.equal((await melden({ platz: 'w1', stand: 'frei', kennung: 'kurz' })).status, 400);
});

test('Meldungen laufen nach zwei Stunden ab und sind nach 24 Stunden gelöscht', () => {
  let zeit = Date.parse('2026-12-27T18:00:00Z');
  const p = erstelleParkplaetze(':memory:', { jetzt: () => zeit });
  p.melden({ platz: 'w1', stand: 'voll', kennung: kennung(1) });
  const stand = () => p.liste(new URLSearchParams('ids=w1')).plaetze[0].belegung?.stand ?? null;
  assert.equal(stand(), 'voll');
  zeit += 121 * 60_000;
  assert.equal(stand(), null);
  zeit += 22 * 3_600_000;
  assert.equal(p.aufraeumen().changes, 1);
  p.schliessen();
});

test('Kartenseite: Sprache und Filter nur aus der festen Liste', async () => {
  const html = await (await fetch(`${basis}/parkplaetze/karte?sprache=pl&fahrzeug=lkw&will=dusche,unsinn&lat=51&lon=13`)).text();
  assert.match(html, /Wszystko zajęte/);
  assert.match(html, /fahrzeug=lkw&will=dusche&kasten=/);
  assert.match(await (await fetch(`${basis}/parkplaetze/karte?sprache=__proto__`)).text(), /Alles belegt/);
});
