import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { erstelleDienst } from '../dienst.mjs';
import { oeffneSpeicher } from '../speicher.mjs';
import { erstelleOrtung, lkwFahrzeitenAn, stand, tourenNutzung } from '../touren.mjs';
import { testAdressen } from './adressen-hilfe.mjs';

let server;
let basis;
let speicher;
let betrieb;
const post = [];

// Adressdatei: Lager in Dresden, Kunde in Leipzig. Fremde Dienste (openrouteservice) gibt es im Test nicht.
const geo = async () => {
  throw new Error('kein fremder Dienst im Test');
};
testAdressen([
  { art: 0, strasse: 'Hafenstraße', nr: '1', plz: '01067', ort: 'Dresden', lat: 51.05, lon: 13.74 },
  { art: 0, strasse: 'Markt', nr: '1', plz: '04109', ort: 'Leipzig', lat: 51.34, lon: 12.37 },
  { art: 2, ort: 'Dresden', lat: 51.05, lon: 13.74 },
  { art: 2, ort: 'Leipzig', lat: 51.34, lon: 12.37 },
]);

before(async () => {
  speicher = oeffneSpeicher(':memory:');
  betrieb = speicher.betriebAnlegen('Spedition Muster');
  server = erstelleDienst(speicher, { zeitgeber: false, senden: (an, m) => post.push({ an: an.map((e) => e.email), ...m }), push: async () => {}, adresseHolen: geo });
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
  const text = await r.text();
  let daten;
  try {
    daten = JSON.parse(text);
  } catch {
    daten = text;
  }
  return { status: r.status, daten };
}

async function geraet(name, rolle) {
  const { code } = speicher.einladen(betrieb, name, rolle);
  const r = await rufe('/anmelden', { body: { code, geraet: `Handy ${name}` } });
  assert.equal(r.status, 200, JSON.stringify(r.daten));
  return r.daten;
}

const jetzt = (min = 0) => new Date(Date.now() + min * 60_000).toISOString();
const heute = () => new Date().toISOString().slice(0, 10);

test('Status einer Tour folgt den Ereignissen', () => {
  const tour = { id: 't', stopps: [{ id: 'a' }, { id: 'b' }] };
  assert.equal(stand(tour, []).status, 'geplant');
  const e = [
    { art: 'tour_start', zeit: jetzt(-60) },
    { art: 'angekommen', stoppId: 'a', zeit: jetzt(-40) },
  ];
  assert.equal(stand(tour, e).status, 'beim_kunden');
  e.push({ art: 'quittung', stoppId: 'a', zeit: jetzt(-30), name: 'Meier' }, { art: 'abfahrt', stoppId: 'a', zeit: jetzt(-29) });
  const s = stand(tour, e);
  assert.equal(s.status, 'faehrt');
  assert.equal(s.erledigt, 1);
  assert.equal(s.naechster.id, 'b');
  e.push({ art: 'pause_start', zeit: jetzt(-10) });
  assert.equal(stand(tour, e).status, 'pause');
});

test('Disposition plant, Fahrer meldet, Lage und Empfänger-Link', async () => {
  const dispo = await geraet('Dispo', 'verwalter');
  const fahrer = await geraet('Fahrer Franz', 'mitarbeiter');
  const tour = {
    id: 'tour1',
    datum: heute(),
    name: 'Dresden – Leipzig',
    fahrerId: fahrer.mitarbeiter.id,
    fahrerName: 'Fahrer Franz',
    kennzeichen: 'DD-MX 123',
    stopps: [
      { id: 's1', name: 'Lager Dresden', art: 'laden', adresse: { line1: 'Hafenstraße 1', city: 'Dresden' } },
      { id: 's2', name: 'Kunde Leipzig', art: 'entladen', adresse: { line1: 'Markt 1', city: 'Leipzig' }, fenster: { von: '00:00', bis: '23:59' }, sendung: 'SN-42', email: 'empfang@kunde.example' },
    ],
  };
  // Ein Fahrer darf keine Touren anlegen, die Disposition schon.
  let r = await rufe('/abgleich', { token: fahrer.token, body: { aenderungen: [{ sammlung: 'touren', id: 'tour1', geaendert: jetzt(), inhalt: tour }] } });
  assert.equal(r.status, 200);
  assert.equal((await rufe('/abgleich?seit=0', { token: dispo.token })).daten.aenderungen.filter((a) => a.sammlung === 'touren').length, 0);
  r = await rufe('/abgleich', { token: dispo.token, body: { aenderungen: [{ sammlung: 'touren', id: 'tour1', geaendert: jetzt(), inhalt: tour }] } });
  assert.equal(r.status, 200);

  // Fahrer meldet: Tour begonnen, in Dresden fertig, losgefahren.
  const ereignis = (id, art, extra = {}) => ({ sammlung: 'tourereignisse', id, geaendert: jetzt(), inhalt: { id, tourId: 'tour1', art, zeit: jetzt(), von: fahrer.mitarbeiter.id, ...extra } });
  r = await rufe('/abgleich', { token: fahrer.token, body: { aenderungen: [ereignis('e1', 'tour_start'), ereignis('e2', 'angekommen', { stoppId: 's1' }), ereignis('e3', 'abfahrt', { stoppId: 's1' })] } });
  assert.equal(r.status, 200);
  r = await rufe('/touren/ort', { token: fahrer.token, body: { tour: 'tour1', ort: { lat: 51.2, lon: 13.0 } } });
  assert.equal(r.status, 200);

  r = await rufe('/touren/lage', { token: dispo.token });
  assert.equal(r.status, 200);
  const lage = r.daten.touren.find((t) => t.id === 'tour1');
  assert.equal(lage.status, 'faehrt');
  assert.equal(lage.erledigt, 1);
  assert.ok(lage.position);
  assert.ok(lage.stopps[1].ankunft, 'ETA für den offenen Stopp');

  // Empfänger-Link per Mail; die Seite zeigt Sendung und Ankunftsfenster.
  r = await rufe('/touren/benachrichtigen', { token: dispo.token, body: { tour: 'tour1', stopp: 's2' } });
  assert.equal(r.status, 200, JSON.stringify(r.daten));
  assert.deepEqual(post.at(-1).an, ['empfang@kunde.example']);
  const pfad = new URL(r.daten.link).pathname;
  let seite = await rufe(pfad);
  assert.equal(seite.status, 200);
  assert.match(seite.daten, /SN-42/);
  assert.match(seite.daten, /zwischen \d\d:\d\d und \d\d:\d\d Uhr/);

  // Zugestellt: Nachweis mit Namen.
  await rufe('/abgleich', { token: fahrer.token, body: { aenderungen: [ereignis('e4', 'angekommen', { stoppId: 's2' }), ereignis('e5', 'quittung', { stoppId: 's2', name: 'Frau Kunze' }), ereignis('e6', 'abfahrt', { stoppId: 's2' })] } });
  seite = await rufe(pfad);
  assert.match(seite.daten, /Zugestellt/);
  assert.match(seite.daten, /Frau Kunze/);
  assert.equal((await rufe('/sendung/sGibtEsNichtGibtEsNicht12')).status, 404);
});

test('Fremdfahrer sieht nur seine Tour und meldet nur dafür', async () => {
  const dispo = await geraet('Dispo2', 'verwalter');
  const fremd = await geraet('Sub Sepp', 'fremdfahrer');
  await rufe('/abgleich', { token: dispo.token, body: { aenderungen: [{ sammlung: 'kunden', id: 'k9', geaendert: jetzt(), inhalt: { id: 'k9', party: { name: 'Geheim' } } }] } });
  const tour = { id: 'tour2', datum: heute(), fahrerId: fremd.mitarbeiter.id, stopps: [{ id: 'x', name: 'Ziel' }] };
  await rufe('/abgleich', { token: dispo.token, body: { aenderungen: [{ sammlung: 'touren', id: 'tour2', geaendert: jetzt(), inhalt: tour }] } });
  const r = await rufe('/abgleich?seit=0', { token: fremd.token });
  assert.equal(r.status, 200);
  const sammlungen = new Set(r.daten.aenderungen.map((a) => a.sammlung));
  assert.ok(!sammlungen.has('kunden'), 'keine Kunden');
  assert.deepEqual(r.daten.aenderungen.filter((a) => a.sammlung === 'touren').map((a) => a.id), ['tour2']);
  assert.equal((await rufe('/mitarbeiter', { token: fremd.token })).status, 403);
  assert.equal((await rufe('/touren/lage', { token: fremd.token })).daten.touren.length, 1);
});

test('Eigene Meldung zurücknehmen, fremde nicht', async () => {
  const dispo = await geraet('Dispo3', 'verwalter');
  const a = await geraet('Fahrer A', 'mitarbeiter');
  const b = await geraet('Fahrer B', 'mitarbeiter');
  const tour = { id: 'tour3', datum: heute(), fahrerId: a.mitarbeiter.id, stopps: [{ id: 'x', name: 'Ziel' }] };
  await rufe('/abgleich', { token: dispo.token, body: { aenderungen: [{ sammlung: 'touren', id: 'tour3', geaendert: jetzt(), inhalt: tour }] } });
  const e = { id: 'ex1', tourId: 'tour3', art: 'tour_start', zeit: jetzt(), von: a.mitarbeiter.id };
  await rufe('/abgleich', { token: a.token, body: { aenderungen: [{ sammlung: 'tourereignisse', id: 'ex1', geaendert: jetzt(), inhalt: e }] } });
  // B darf A's Meldung nicht löschen …
  await rufe('/abgleich', { token: b.token, body: { aenderungen: [{ sammlung: 'tourereignisse', id: 'ex1', geaendert: jetzt(1), geloescht: true }] } });
  let lage = (await rufe('/touren/lage', { token: dispo.token })).daten.touren.find((x) => x.id === 'tour3');
  assert.equal(lage.status, 'faehrt');
  // … A selbst schon.
  await rufe('/abgleich', { token: a.token, body: { aenderungen: [{ sammlung: 'tourereignisse', id: 'ex1', geaendert: jetzt(2), geloescht: true }] } });
  lage = (await rufe('/touren/lage', { token: dispo.token })).daten.touren.find((x) => x.id === 'tour3');
  assert.equal(lage.status, 'geplant');
});

test('Disposition lädt Fremdfahrer und Partner ein, sieht den Stand und sperrt', async () => {
  const chef = await geraet('Chef', 'verwalter');
  const dispo = await geraet('Disponentin', 'mitarbeiter');
  // Recht „Disposition“ vergeben
  await rufe('/mitarbeiter/rechte', { token: chef.token, body: { id: dispo.mitarbeiter.id, bereiche: ['touren', 'recht:dispo'] } });
  const monteur = await geraet('Monteur ohne Dispo', 'mitarbeiter');
  assert.equal((await rufe('/touren/einladung', { token: monteur.token, body: { name: 'X', rolle: 'fremdfahrer' } })).status, 403);
  assert.equal((await rufe('/touren/einladung', { token: dispo.token, body: { name: 'Neuer Chef', rolle: 'verwalter' } })).status, 400);
  const r = await rufe('/touren/einladung', { token: dispo.token, body: { name: 'Sub Toni', rolle: 'fremdfahrer' } });
  assert.equal(r.status, 200, JSON.stringify(r.daten));
  let liste = (await rufe('/touren/gaeste', { token: dispo.token })).daten;
  let toni = liste.find((g) => g.name === 'Sub Toni');
  assert.equal(toni.rolle, 'fremdfahrer');
  assert.equal(toni.einladung.eingeloest, null);
  await rufe('/anmelden', { body: { code: r.daten.code, geraet: 'Toni' } });
  liste = (await rufe('/touren/gaeste', { token: dispo.token })).daten;
  toni = liste.find((g) => g.name === 'Sub Toni');
  assert.ok(toni.einladung.eingeloest);
  assert.equal(toni.geraete, 1);
  assert.equal((await rufe('/touren/gast/aktiv', { token: dispo.token, body: { id: toni.id, aktiv: false } })).status, 200);
  assert.equal((await rufe('/touren/gaeste', { token: dispo.token })).daten.find((g) => g.id === toni.id).aktiv, false);
  // Kollegen sind keine Gäste: nicht sperrbar über diesen Weg.
  assert.equal((await rufe('/touren/gast/aktiv', { token: dispo.token, body: { id: monteur.mitarbeiter.id, aktiv: false } })).status, 404);
});

test('Positionen nach 30 Tagen und Empfänger-Links nach 90 Tagen gelöscht', async () => {
  const dispo = await geraet('Dispo Frist', 'verwalter');
  const db = speicher.pruefe(dispo.token).db;
  const alt = (tage) => new Date(Date.now() - tage * 86400_000).toISOString();
  db.prepare('insert into tour_orte values (?, ?, ?, ?, ?, ?)').run('alt', 'x', alt(31), 51, 13, null);
  db.prepare('insert into tour_orte values (?, ?, ?, ?, ?, ?)').run('neu', 'x', alt(29), 51, 13, null);
  db.prepare('insert or replace into tour_letzte values (?, ?, ?, ?, ?, ?, ?)').run('alt', 'x', alt(31), 51, 13, null, 'handy');
  db.prepare('insert into tour_links values (?, ?, ?, ?, null)').run('pruef_alt', 'alt', 's', alt(91));
  await rufe('/touren/lage', { token: dispo.token });
  assert.deepEqual(db.prepare("select tour from tour_orte where tour in ('alt', 'neu')").all().map((z) => z.tour), ['neu']);
  assert.equal(db.prepare("select count(*) as n from tour_letzte where tour = 'alt'").get().n, 0);
  assert.equal(db.prepare("select count(*) as n from tour_links where pruef = 'pruef_alt'").get().n, 0);
});

test('Kartenlink der Disposition: Seite und Lage ohne Anmeldung, nur für die Disposition, verfällt mit der Person', async () => {
  const dispo = await geraet('Dispo Karte', 'verwalter');
  const fahrer = await geraet('Fahrer Karte', 'mitarbeiter');
  assert.equal((await rufe('/touren/kartenlink', { token: fahrer.token, body: {} })).status, 403);
  const r = await rufe('/touren/kartenlink', { token: dispo.token, body: {} });
  assert.equal(r.status, 200);
  const pfad = new URL(r.daten.link).pathname;
  const seite = await fetch(basis + pfad);
  assert.equal(seite.status, 200);
  const html = await seite.text();
  assert.ok(html.includes('../karte/leaflet.js') && !html.includes('unpkg.com'));
  const lage = await (await fetch(`${basis}${pfad}/lage`)).json();
  assert.ok(Array.isArray(lage.touren));
  assert.equal((await fetch(`${basis}/lagekarte/kgibtsnichtgibtsnichtgibtsnicht`)).status, 404);
  // Person gesperrt → Link tot.
  const db = speicher.pruefe(dispo.token).db;
  db.prepare('update mitarbeiter set aktiv = 0 where id = ?').run(dispo.mitarbeiter.id);
  assert.equal((await fetch(`${basis}${pfad}/lage`)).status, 404);
});

test('Nutzung für die Rechnung: Fahrzeuge je Kennzeichen, Fremdfahrer je Tour mit Deckel', async () => {
  const sp = oeffneSpeicher(':memory:');
  const b = sp.betriebAnlegen('Abrechnung');
  const db = sp.alleBetriebe().find((x) => x.id === b).db;
  const dispo = sp.einladen(b, 'Dispo', 'verwalter').mitarbeiter;
  const fremd = sp.einladen(b, 'Fremd Fritz', 'fremdfahrer').mitarbeiter;
  const partner = sp.einladen(b, 'Partner GmbH', 'partner').mitarbeiter;
  const jetzt = new Date().toISOString();
  const tour = (id, extra) => ({ sammlung: 'touren', id, geaendert: jetzt, geloescht: false, inhalt: { id, datum: '2026-11-05', name: id, stopps: [], ...extra } });
  const start = (tourId) => ({ sammlung: 'tourereignisse', id: `e_${tourId}`, geaendert: jetzt, geloescht: false, inhalt: { id: `e_${tourId}`, tourId, art: 'tour_start', zeit: jetzt, von: dispo } });
  sp.schreiben(db, dispo, [
    tour('a', { kennzeichen: 'DD-MX 1' }), start('a'),
    tour('b', { kennzeichen: 'dd mx1' }), start('b'), // gleiches Fahrzeug
    tour('c', { kennzeichen: 'DD-MX 2' }), // nie begonnen → zählt nicht
    tour('d', { kennzeichen: 'MS Elbe', verkehrsmittel: 'schiff' }), start('d'), // Schiff mit Kapitän zählt wie ein Lkw
    tour('e', { fahrerId: 'ma_ohne' }), start('e'), // ohne Kennzeichen: je Fahrer
    ...Array.from({ length: 8 }, (_, i) => tour(`f${i}`, { fahrerId: fremd })),
    tour('p1', { partnerId: partner }), tour('p2', { partnerId: partner }),
    tour('dez', { kennzeichen: 'DD-MX 9', datum: '2026-12-01' }), start('dez'),
  ]);
  const n = tourenNutzung(db, '2026-11');
  assert.equal(n.fahrzeuge, 3);
  assert.deepEqual(n.kennzeichen, ['DDMX1', 'MSELBE']);
  assert.equal(n.jeFahrzeug, 7.99);
  assert.deepEqual(n.fremd.map((g) => [g.name, g.touren, g.betrag]), [['Fremd Fritz', 8, 2.99], ['Partner GmbH', 2, 0.98]]);
  assert.equal(n.summe, 27.94);
});

test('openrouteservice nur mit Schalter des Betriebs und Schlüssel (eigener vor dem des Servers)', async () => {
  const db = speicher.alleBetriebe().find((b) => b.id === betrieb).db;
  const rufe = [];
  const schluessel = 'eigener-schluessel-1234567890abcdef';
  const holen = async (url, o) => (rufe.push({ url, o }), o.headers.authorization === 'falsch-falsch-falsch-falsch' ? { ok: false, status: 403, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({ routes: [{ summary: { duration: 6000 } }] }) });
  const ortung = erstelleOrtung({ holen, orsSchluessel: '' });
  const dd = { lat: 51.05, lon: 13.74 };
  const l = { lat: 51.34, lon: 12.37 };
  // Nichts eingeschaltet, kein Schlüssel: Schätzung
  assert.equal(ortung.schluesselFuer(db), null);
  const geschaetzt = await ortung.fahrzeit(dd, l, { schluessel: ortung.schluesselFuer(db) });
  assert.equal(rufe.length, 0);
  assert.ok(geschaetzt > 3600);
  // Falscher Schlüssel wird abgelehnt und nicht gespeichert
  await assert.rejects(ortung.orsSetzen(db, 'falsch-falsch-falsch-falsch'), /kennt diesen Schlüssel nicht/);
  assert.equal(ortung.orsStand(db).eigener, false);
  // Eigener Schlüssel: Probeabfrage an die neue Adresse, dann gespeichert (verschlüsselt)
  assert.deepEqual(await ortung.orsSetzen(db, schluessel), { eigener: true, server: false, an: false });
  assert.equal(rufe.at(-1).url, 'https://api.heigit.org/openrouteservice/v2/directions/driving-hgv');
  assert.doesNotMatch(db.prepare('select schluessel from ors_zugang').get().schluessel, /eigener-schluessel/);
  // Schlüssel da, Schalter aus: immer noch nichts
  assert.equal(ortung.schluesselFuer(db), null);
  // Schalter an: eigener Schlüssel, nur zwei Koordinatenpaare
  speicher.schreiben(db, 'test', [{ sammlung: 'roh', id: 'firma', inhalt: { daten: JSON.stringify({ party: { name: 'Spedition Muster' }, lkwFahrzeiten: true }) }, geaendert: new Date().toISOString() }]);
  assert.equal(lkwFahrzeitenAn(db), true);
  assert.equal(ortung.schluesselFuer(db), schluessel);
  const n = rufe.length;
  assert.equal(await ortung.fahrzeit(dd, l, { schluessel: ortung.schluesselFuer(db) }), 6000);
  assert.equal(rufe.length, n + 1);
  assert.equal(rufe.at(-1).o.headers.authorization, schluessel);
  assert.deepEqual(JSON.parse(rufe.at(-1).o.body), { coordinates: [[13.74, 51.05], [12.37, 51.34]] });
  // Eigener Server mit eigenem MONTIX_ORS_KEY: gilt, wenn der Betrieb keinen eigenen hat
  const selbst = erstelleOrtung({ holen, orsSchluessel: 'server-schluessel-1234567890' });
  await ortung.orsSetzen(db, null);
  assert.equal(selbst.schluesselFuer(db), 'server-schluessel-1234567890');
  assert.deepEqual(ortung.orsStand(db), { eigener: false, server: false, an: true });
});

test('Schlüssel für Lkw-Fahrzeiten hinterlegt nur ein Verwalter', async () => {
  const { code } = speicher.einladen(betrieb, 'Fahrer Ors', 'mitarbeiter');
  const f = await rufe('/anmelden', { body: { code, geraet: 'Fahrer Ors' } });
  assert.equal((await rufe('/touren/ors', { token: f.daten.token })).status, 403);
  const { code: c2 } = speicher.einladen(betrieb, 'Chef Ors', 'verwalter');
  const v = await rufe('/anmelden', { body: { code: c2, geraet: 'Chef Ors' } });
  const r = await rufe('/touren/ors', { token: v.daten.token });
  assert.equal(r.status, 200);
  assert.equal(r.daten.eigener, false);
});
