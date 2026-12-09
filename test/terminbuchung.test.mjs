import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { erstelleDienst } from '../dienst.mjs';
import { oeffneSpeicher } from '../speicher.mjs';
import { aufraeumen, eingabeFuer, fahrtMessen, firmaVon, tabelle } from '../terminbuchung.mjs';
import { arbeitstagLautVertrag, belegung, buchbar, fahrtSchaetzen, feiertage, feiertageIm, freieZeiten, freiUm, jetztLokal, leistungPruefen, minuten, personWaehlen, plusTage } from '../terminbuchung-zeiten.mjs';
import { testAdressen } from './adressen-hilfe.mjs';

// ——— Reine Rechnung ———

const werktags = { 1: [{ von: '08:00', bis: '12:00' }], 2: [{ von: '08:00', bis: '12:00' }], 3: [{ von: '08:00', bis: '12:00' }], 4: [{ von: '08:00', bis: '12:00' }], 5: [{ von: '08:00', bis: '12:00' }] };
const leistung = leistungPruefen({ id: 'wartung', name: 'Heizungswartung', dauerMin: 60, pufferMin: 30, vorlaufStd: 0, fensterTage: 30, rasterMin: 60, zeiten: werktags });

test('Leistung prüfen: Name und Wochentag nötig, Zahlen in Grenzen', () => {
  assert.throws(() => leistungPruefen({ name: '', zeiten: werktags }), /Namen/);
  assert.throws(() => leistungPruefen({ name: 'X', zeiten: {} }), /Wochentag/);
  const l = leistungPruefen({ name: 'X', dauerMin: 99999, pufferMin: -5, zeiten: { 1: [{ von: '09:00', bis: '08:00' }, { von: '13:00', bis: '15:00' }] } });
  assert.equal(l.dauerMin, 720);
  assert.equal(l.pufferMin, 0);
  assert.deepEqual(l.zeiten, { 1: [{ von: '13:00', bis: '15:00' }] });
});

test('Freie Zeiten: Raster, Puffer, Termine, Urlaub, Feiertag, Vorlauf', () => {
  // Montag 30.11.2026, 07:00 Uhr
  const jetzt = '2026-11-30T07:00';
  const termine = [
    { start: '2026-11-30T10:00', dauerMin: 60, mitarbeiter: ['anna'] }, // Anna Mo 10–11
    { start: '2026-12-01T08:00', dauerMin: 240 }, // Di vormittags ohne Zuständige → blockiert alle
  ];
  const zeiten = [{ mitarbeiter: 'bert', art: 'urlaub', beginn: '2026-11-30', ende: '2026-11-30' }];
  const { belegt, abwesend } = belegung({ termine, zeiten, von: '2026-11-30', bis: '2026-12-31' });
  const tage = freieZeiten({ leistung, personen: ['anna', 'bert'], belegt, abwesend, feiertage: new Set(['2026-12-02']), jetzt, tage: 3 });
  // Montag: Bert im Urlaub; Anna 8 Uhr frei (endet 9, Puffer bis 9:30 < 10), 9 Uhr nicht (endet 10 + Puffer), 11 Uhr nicht (Puffer nach 11 Uhr)
  assert.deepEqual(tage[0].zeiten.map((z) => [z.start.slice(11), z.personen]), [['08:00', ['anna']]]);
  // Dienstag: Termin ohne Zuständige blockiert alle
  assert.deepEqual(tage[1].zeiten, []);
  // Mittwoch: Feiertag
  assert.equal(tage[2].feiertag, true);

  // Vorlauf 2 Stunden: um 07:00 ist 08:00 zu früh
  assert.deepEqual(buchbar({ leistung: { ...leistung, vorlaufStd: 2 }, personen: ['anna'], belegt, abwesend, jetzt }, '2026-11-30T08:00'), []);
  assert.deepEqual(buchbar({ leistung, personen: ['anna'], belegt, abwesend, jetzt }, '2026-11-30T08:00'), ['anna']);
  // Nicht im Raster oder Wochenende
  assert.deepEqual(buchbar({ leistung, personen: ['anna'], belegt, abwesend, jetzt }, '2026-11-30T08:30'), []);
  assert.deepEqual(buchbar({ leistung, personen: ['anna'], belegt, abwesend, jetzt }, '2026-12-05T08:00'), []);
  // Außerhalb des Buchungsfensters
  assert.deepEqual(buchbar({ leistung: { ...leistung, fensterTage: 3 }, personen: ['anna'], belegt, abwesend, jetzt }, '2026-12-07T08:00'), []);
});

test('Mehrtägiger Termin blockiert jeden Tag, abgesagte und abgelehnte Urlaube nicht', () => {
  const { belegt, abwesend } = belegung({
    termine: [{ start: '2026-12-07T08:00', bis: '2026-12-09', dauerMin: 480, mitarbeiter: ['anna'] }, { start: '2026-12-10T08:00', dauerMin: 480, mitarbeiter: ['anna'], buchung: { abgesagt: true } }],
    zeiten: [{ mitarbeiter: 'anna', art: 'urlaub', beginn: '2026-12-11', ende: '2026-12-11', antrag: { status: 'abgelehnt' } }],
    von: '2026-12-01',
    bis: '2026-12-31',
  });
  assert.equal(belegt.length, 3);
  assert.equal(abwesend.size, 0);
  const tage = freieZeiten({ leistung, personen: ['anna'], belegt, abwesend, jetzt: '2026-12-07T00:00', tage: 5 });
  assert.deepEqual(tage.map((t) => t.zeiten.length), [0, 0, 0, 4, 4]);
});

test('Arbeitsvertrag: nur an Arbeitstagen buchbar, ab Vertragsbeginn, neuer Zeitraum gilt ab seinem Tag', () => {
  // Bert arbeitet Mo–Mi, ab 14.12. Mo–Fr; Anna ohne Vertrag; Cleo mit Vertrag ohne feste Tage
  const zeiten = [
    { id: 'bert_vertrag', mitarbeiter: 'bert', art: 'vertrag', perioden: [{ ab: '2026-01-01', wochenstunden: 24, tage: [1, 2, 3], urlaubJahr: 18 }, { ab: '2026-12-14', wochenstunden: 40, tage: [1, 2, 3, 4, 5], urlaubJahr: 30 }] },
    { id: 'cleo_vertrag', mitarbeiter: 'cleo', art: 'vertrag', perioden: [{ ab: '2026-01-01', wochenstunden: 10, tage: [], urlaubJahr: 10 }] },
    { id: 'dora_vertrag', mitarbeiter: 'dora', art: 'vertrag', perioden: [{ ab: '2026-12-10', wochenstunden: 40, tage: [1, 2, 3, 4, 5], urlaubJahr: 30 }] },
  ];
  const { abwesend } = belegung({ zeiten, von: '2026-12-07', bis: '2026-12-18' });
  assert.equal(abwesend.has('anna'), false);
  assert.equal(abwesend.get('cleo').size, 0);
  // 07.12. ist Montag: Bert Mo–Mi, Do/Fr (10./11.) nicht; ab 14.12. auch Do/Fr; Wochenende nie
  assert.deepEqual([...abwesend.get('bert')].sort(), ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13']);
  // Dora erst ab 10.12.
  assert.ok(abwesend.get('dora').has('2026-12-09'));
  assert.ok(!abwesend.get('dora').has('2026-12-10'));
  assert.equal(arbeitstagLautVertrag(zeiten[0], '2026-12-17'), true);
  // Freie Zeiten: Donnerstag 10.12. nur Anna
  const tag = freieZeiten({ leistung, personen: ['bert', 'anna'], belegt: [], abwesend, jetzt: '2026-12-10T00:00', tage: 1 })[0];
  assert.deepEqual(tag.zeiten[0].personen, ['anna']);
});

test('Person mit der wenigsten Belegung am Tag', () => {
  const belegt = [{ person: 'anna', von: minuten('2026-12-01T13:00'), bis: minuten('2026-12-01T15:00') }];
  assert.equal(personWaehlen(['anna', 'bert'], belegt, '2026-12-01'), 'bert');
  assert.equal(personWaehlen(['anna', 'bert'], [], '2026-12-01'), 'anna');
});

test('Feiertage: Buß- und Bettag nur in Sachsen, Fronleichnam in Bayern', () => {
  assert.equal(feiertage(2026, { land: 'SN' }).get('2026-11-18'), 'Buß- und Bettag');
  assert.equal(feiertage(2026, { land: 'BY' }).get('2026-11-18'), undefined);
  assert.equal(feiertage(2026, { land: 'BY' }).get('2026-06-04'), 'Fronleichnam');
  assert.deepEqual([...feiertageIm('2026-12-20', '2027-01-02', {})], ['2026-12-25', '2026-12-26', '2027-01-01']);
});

// ——— Über den Dienst ———

const x = {};
const mails = [];
const pushes = [];

before(async () => {
  x.speicher = oeffneSpeicher(':memory:');
  x.betrieb = x.speicher.betriebAnlegen('Heizung Muster');
  x.server = erstelleDienst(x.speicher, {
    zeitgeber: false,
    senden: () => {},
    push: async (n) => void pushes.push(...n),
    buchungPost: async (db, von, mail) => (mails.push({ von, ...mail }), true),
    buchungMindestMs: 0,
  });
  await new Promise((r) => x.server.listen(0, '127.0.0.1', r));
  x.basis = `http://127.0.0.1:${x.server.address().port}`;
});
after(() => x.server.close());

async function rufe(pfad, { token, body } = {}) {
  const r = await fetch(x.basis + pfad, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, daten: await r.json().catch(() => null) };
}
async function geraet(name, rolle) {
  const { code } = x.speicher.einladen(x.betrieb, name, rolle);
  return (await rufe('/anmelden', { body: { code, geraet: name } })).daten;
}
const seite = async (pfad, form) => {
  const r = await fetch(x.basis + pfad, form ? { method: 'POST', body: new URLSearchParams(form), redirect: 'manual' } : { redirect: 'manual' });
  return { status: r.status, ort: r.headers.get('location'), html: await r.text() };
};
const pfadVon = (link) => new URL(link).pathname;
const ersteZeit = (html) => html.match(/href="[^"]*&amp;start=([0-9-]{14})"/)?.[1] ?? html.match(/href="[^"]*&start=([0-9-]{14})"/)?.[1];
const marke = (html) => html.match(/name="marke" value="([^"]+)"/)[1].replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const lang = (k) => `${k.slice(0, 10)}T${k.slice(10, 12)}:${k.slice(12)}`;

const rundUm = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((wd) => [wd, [{ von: '00:00', bis: '24:00' }]]));

test('Buchung als Anfrage: Seite, Formular, Spam-Schutz, Bestätigen, Termin im Abgleich, Absage durch Kunden', async () => {
  const chef = await geraet('Erika Chefin', 'verwalter');
  const monteur = await geraet('Max Monteur', 'mitarbeiter');
  assert.equal((await rufe('/push/token', { token: monteur.token, body: { token: 'ExponentPushToken[monteur12345]', plattform: 'android' } })).status, 200);

  // Ohne Einrichtung: keine Seite; Mitarbeiter darf nicht einrichten
  assert.equal((await rufe('/buchung/einstellung', { token: monteur.token, body: { aktiv: true } })).status, 403);
  const e = await rufe('/buchung/einstellung', { token: chef.token, body: { aktiv: true, modus: 'anfrage', leistungen: [{ id: 'notdienst', name: 'Heizung prüfen', dauerMin: 60, pufferMin: 0, vorlaufStd: 0, fensterTage: 14, rasterMin: 60, mitarbeiter: [monteur.mitarbeiter.id], zeiten: rundUm }] } });
  assert.equal(e.status, 200, JSON.stringify(e.daten));
  const link = e.daten.link;
  assert.match(link, /\/buchen\/b[A-Za-z0-9_-]{22}$/);

  // Eine Leistung beim Kunden: zuerst die Postleitzahl, dann die freien Zeiten
  const plzSeite = await seite(pfadVon(link));
  assert.equal(plzSeite.status, 200);
  assert.match(plzSeite.html, /Heizung prüfen/);
  assert.match(plzSeite.html, /name="plz"/);
  assert.equal(ersteZeit(plzSeite.html), undefined);
  assert.equal((await seite(`${pfadVon(link)}?leistung=notdienst&plz=123`)).status, 400);
  const zeiten = await seite(`${pfadVon(link)}?leistung=notdienst&plz=01067`);
  assert.equal(zeiten.status, 200);
  assert.match(zeiten.html, /Für PLZ 01067/);
  const start = ersteZeit(zeiten.html);
  assert.ok(start, 'keine freie Zeit gefunden');
  const formular = await seite(`${pfadVon(link)}?leistung=notdienst&plz=01067&start=${start}`);
  assert.equal(formular.status, 200);
  assert.match(formular.html, /name="webseite"/);
  assert.match(formular.html, /name="plz" value="01067"/);
  assert.match(formular.html, /Ort \(PLZ 01067\)/);
  const daten = { leistung: 'notdienst', start: lang(start), marke: marke(formular.html), plz: '01067', name: 'Kai Kunde', telefon: '0171 123', strasse: 'Weg 1', ort: 'Dresden', anliegen: 'Heizung kalt', einwilligung: '1' };
  // Ohne Adresse geht es beim Kunden nicht
  assert.match((await seite(pfadVon(link), { ...daten, strasse: '' })).html, /Adresse angeben/);

  // Honeypot gefüllt → keine Buchung; ohne Einwilligung → Hinweis
  assert.equal((await seite(pfadVon(link), { ...daten, webseite: 'http://spam' })).status, 400);
  const ohne = await seite(pfadVon(link), { ...daten, einwilligung: '' });
  assert.equal(ohne.status, 400);
  assert.match(ohne.html, /Einwilligung/);
  // Falsche Marke (andere Zeit) → keine Buchung
  assert.equal((await seite(pfadVon(link), { ...daten, start: '2030-01-01T08:00' })).status, 400);

  const ok = await seite(pfadVon(link), daten);
  assert.equal(ok.status, 303, ok.html);
  assert.match(ok.ort, /^\.\.\/gebucht\/g[A-Za-z0-9_-]{22}\?ok=anfrage$/);
  const eigen = `/gebucht/${ok.ort.match(/gebucht\/([^?]+)/)[1]}`;
  assert.match((await seite(`${eigen}?ok=anfrage`)).html, /Anfrage ist angekommen/);
  assert.ok(pushes.some((p) => p.title === 'Neue Terminanfrage'));
  assert.equal(mails.length, 0, 'ohne Postfach keine Mail');

  // Dieselbe Zeit ist jetzt belegt (Anfrage hält sie frei)
  const nochmal = await seite(`${pfadVon(link)}?leistung=notdienst&plz=01067&start=${start}`);
  assert.equal(nochmal.status, 409);

  // App sieht die Anfrage und bestätigt sie → Termin im Abgleich, mit Monteur
  const stand = await rufe('/buchung', { token: monteur.token });
  const b = stand.daten.buchungen[0];
  assert.equal(b.status, 'anfrage');
  assert.equal(b.person, monteur.mitarbeiter.id);
  assert.equal(stand.daten.einstellung.schluessel, undefined);
  assert.equal(b.adresse, 'Weg 1, 01067 Dresden');
  const best = await rufe('/buchung/bestaetigen', { token: monteur.token, body: { id: b.id } });
  assert.equal(best.status, 200, JSON.stringify(best.daten));
  const abg = await rufe('/abgleich?seit=0', { token: chef.token });
  const t = abg.daten.aenderungen.find((a) => a.sammlung === 'termine' && a.id === best.daten.termin);
  assert.equal(t.inhalt.start, lang(start));
  assert.deepEqual(t.inhalt.mitarbeiter, [monteur.mitarbeiter.id]);
  assert.match(t.inhalt.notiz, /Kai Kunde · 0171 123/);
  assert.equal(t.inhalt.buchung.id, b.id);

  // Kunde sagt ab → unveränderter Termin wird gelöscht (Grabstein)
  const ab = await seite(eigen, { aktion: 'absagen' });
  assert.equal(ab.status, 303);
  const nach = await rufe(`/abgleich?seit=${abg.daten.rev}`, { token: chef.token });
  assert.ok(nach.daten.aenderungen.some((a) => a.id === best.daten.termin && a.geloescht));
  assert.ok(pushes.some((p) => p.title === 'Termin vom Kunden abgesagt'));
  // Zeit ist wieder frei
  assert.equal((await seite(`${pfadVon(link)}?leistung=notdienst&plz=01067&start=${start}`)).status, 200);
});

test('Direkt gebucht mit Postfach: Bestätigungslink per Mail, dann Termin; verschieben; Aufräumen', async () => {
  const chef = await geraet('Chef Zwei', 'verwalter');
  const db = x.speicher.pruefe(chef.token).db;
  tabelle(db);
  // Ohne eigenes Postfach geht „aus meinem Postfach“ nicht
  assert.equal((await rufe('/buchung/einstellung', { token: chef.token, body: { postfachIch: true } })).status, 400);
  db.prepare('insert into mail_konto values (?, ?, ?)').run(chef.mitarbeiter.id, 'verschlüsselt', new Date().toISOString());
  const e = await rufe('/buchung/einstellung', { token: chef.token, body: { aktiv: true, modus: 'direkt', postfachIch: true, leistungen: [{ id: 'beratung', name: 'Beratung', dauerMin: 30, vorlaufStd: 0, rasterMin: 30, fensterTage: 7, zeiten: rundUm, beimKunden: false }] } });
  assert.equal(e.status, 200);
  const link = pfadVon(e.daten.link);
  // Im Betrieb: keine Postleitzahl, kein Adressfeld
  const erste = await seite(link);
  assert.doesNotMatch(erste.html, /name="plz"/);
  const start = ersteZeit(erste.html);
  assert.doesNotMatch((await seite(`${link}?leistung=beratung&start=${start}`)).html, /name="strasse"/);
  const formular = await seite(`${link}?leistung=beratung&start=${start}`);
  const ok = await seite(link, { leistung: 'beratung', start: lang(start), marke: marke(formular.html), name: 'Lea Leser', email: 'lea@example.org', einwilligung: '1' });
  assert.equal(ok.status, 303, ok.html);
  assert.match(ok.ort, /ok=unbestaetigt/);
  const mail = mails.pop();
  assert.equal(mail.von, chef.mitarbeiter.id);
  assert.equal(mail.an, 'lea@example.org');
  assert.match(mail.betreff, /bestätigen/);
  const code = mail.text.match(/\?code=([A-Za-z0-9_-]+)/)[1];
  const eigen = new URL(mail.text.match(/(http\S+)\?code=/)[1]).pathname;

  // Ohne Code: nur Hinweis, kein Knopf; falscher Code geht nicht
  assert.doesNotMatch((await seite(eigen)).html, /Buchung bestätigen<\/button>/);
  assert.equal((await seite(eigen, { aktion: 'bestaetigen', code: 'falsch' })).status, 400);
  assert.match((await seite(`${eigen}?code=${code}`)).html, /Buchung bestätigen<\/button>/);
  const best = await seite(eigen, { aktion: 'bestaetigen', code });
  assert.equal(best.status, 303);
  assert.match(mails.pop().betreff, /Ihr Termin bei Heizung Muster/);
  let z = db.prepare("select * from buchungen where email = 'lea@example.org'").get();
  assert.equal(z.status, 'bestaetigt');
  assert.ok(z.termin);

  // Verschieben auf die nächste freie Zeit: Termin wandert mit
  const liste = await seite(`${eigen}?verschieben=1`);
  const neu = [...liste.html.matchAll(/start=([0-9-]{14})"/g)].map((m) => m[1]).find((s) => lang(s) !== z.start);
  const bestaetigen = await seite(`${eigen}?verschieben=1&start=${neu}`);
  assert.equal(bestaetigen.status, 200);
  const v = await seite(eigen, { aktion: 'verschieben', start: lang(neu), marke: marke(bestaetigen.html) });
  assert.equal(v.status, 303, v.html);
  z = db.prepare('select * from buchungen where id = ?').get(z.id);
  assert.equal(z.start, lang(neu));
  const termin = JSON.parse(db.prepare("select inhalt from daten where sammlung = 'termine' and id = ?").get(z.termin).inhalt);
  assert.equal(termin.start, lang(neu));
  assert.match(mails.pop().betreff, /verschoben/);

  // Löschfrist: 31 Tage nach dem Termin ist die Buchung weg
  aufraeumen(db, Date.parse(`${z.start}:00Z`) + 31 * 86400000);
  assert.equal(db.prepare('select count(*) as n from buchungen where id = ?').get(z.id).n, 0);
});

test('Erinnerung am Vortag: einmal je Beginn, nicht bei frischer Buchung, nur über das Postfach', async () => {
  const chef = await geraet('Chef Drei', 'verwalter');
  const db = x.speicher.pruefe(chef.token).db;
  const jetzt = Date.now();
  const vorZweiTagen = new Date(jetzt - 2 * 86400000).toISOString();
  const neu = (id, stunden, geaendert, email = 'kim@example.org') =>
    db
      .prepare("insert into buchungen (id, schluessel, leistung, leistung_name, start, dauer, status, name, email, erstellt, geaendert) values (?, ?, 'beratung', 'Beratung', ?, 30, 'bestaetigt', 'Kim Kunde', ?, ?, ?)")
      .run(id, `g${id.padEnd(22, 'x')}`, jetztLokal(jetzt + stunden * 3600000), email, geaendert, geaendert);
  mails.length = 0;
  neu('morgen', 20, vorZweiTagen);
  neu('spaeter', 30, vorZweiTagen);
  neu('frisch', 10, new Date(jetzt - 3600000).toISOString());
  neu('ohnemail', 12, vorZweiTagen, null);
  await x.server.buchungenErinnern(jetzt);
  assert.equal(mails.length, 1);
  assert.match(mails[0].betreff, /Erinnerung/);
  assert.equal(mails[0].an, 'kim@example.org');
  assert.match(mails[0].text, /\/gebucht\/gmorgen/);
  // Kein zweites Mal; verschoben innerhalb der 24 Stunden = neue Erinnerung
  await x.server.buchungenErinnern(jetzt + 60000);
  assert.equal(mails.length, 1);
  db.prepare("update buchungen set start = ? where id = 'morgen'").run(jetztLokal(jetzt + 22 * 3600000));
  await x.server.buchungenErinnern(jetzt + 120000);
  assert.equal(mails.length, 2);
  // Die spätere kommt dran, sobald sie in die 24 Stunden rückt
  await x.server.buchungenErinnern(jetzt + 7 * 3600000);
  assert.equal(mails.length, 3);
  // Ohne Postfach keine Mail
  const e = JSON.parse(db.prepare("select daten from buchung_einstellung where id = 'haupt'").get().daten);
  db.prepare("update buchung_einstellung set daten = ? where id = 'haupt'").run(JSON.stringify({ ...e, postfach: null }));
  neu('ohnepostfach', 15, vorZweiTagen);
  await x.server.buchungenErinnern(jetzt);
  assert.equal(mails.length, 3);
  db.prepare("update buchung_einstellung set daten = ? where id = 'haupt'").run(JSON.stringify(e));
  db.prepare("delete from buchungen where id in ('morgen', 'spaeter', 'frisch', 'ohnemail', 'ohnepostfach')").run();
});

test('Ausgeschaltet oder unbekannter Link: keine Seite', async () => {
  assert.equal((await seite('/buchen/bAAAAAAAAAAAAAAAAAAAAAA')).status, 404);
  assert.equal((await seite('/gebucht/gAAAAAAAAAAAAAAAAAAAAAA')).status, 404);
});

test('Fahrzeit: kommt zum Puffer hinzu, geschätzt aus der Luftlinie', () => {
  const dresden = { lat: 51.05, lon: 13.74 };
  const leipzig = { lat: 51.34, lon: 12.37 };
  const min = fahrtSchaetzen(dresden, leipzig);
  assert.ok(min >= 140 && min <= 180 && min % 5 === 0, String(min));
  assert.equal(fahrtSchaetzen(dresden, dresden), 0);
  const l = leistungPruefen({ name: 'X', dauerMin: 60, pufferMin: 15, rasterMin: 60, zeiten: { 1: [{ von: '08:00', bis: '18:00' }] } });
  const belegt = [{ person: 'anna', von: minuten('2026-11-30T10:00'), bis: minuten('2026-11-30T11:00'), ort: leipzig }];
  const ohne = { leistung: l, personen: ['anna'], belegt, abwesend: new Map() };
  const mit = { ...ohne, fahrt: (o) => fahrtSchaetzen(dresden, o) };
  // Ohne Fahrzeit: 11:15 geht (Puffer 15), mit Fahrzeit erst nach 11:00 + 15 + Fahrt
  assert.deepEqual(freiUm(ohne, minuten('2026-11-30T12:00')), ['anna']);
  assert.deepEqual(freiUm(mit, minuten('2026-11-30T12:00')), []);
  assert.deepEqual(freiUm(mit, minuten('2026-11-30T11:00') + 15 + min), ['anna']);
  // Davor genauso: Ende + Puffer + Fahrt bis zum Beginn des anderen Termins
  assert.deepEqual(freiUm(mit, minuten('2026-11-30T08:00')), []);
  // Termin ohne Ort: nur der Puffer
  assert.deepEqual(freiUm({ ...mit, belegt: [{ ...belegt[0], ort: null }] }, minuten('2026-11-30T12:00')), ['anna']);
});

test('Fahrzeit auf der Buchungsseite: Orte aus Kunde und Adressverzeichnis, openrouteservice vor der Schätzung', async () => {
  testAdressen([
    { art: 0, strasse: 'Hauptstraße', nr: '1', plz: '04109', ort: 'Leipzig', lat: 51.34, lon: 12.37 },
    { art: 0, strasse: 'Altmarkt', nr: '1', plz: '01067', ort: 'Dresden', lat: 51.05, lon: 13.74 },
  ]);
  const chef = await geraet('Chef Fahrt', 'verwalter');
  const monteur = await geraet('Moni Monteurin', 'mitarbeiter');
  const db = x.speicher.pruefe(chef.token).db;
  // Eigener Betrieb (x.betrieb ist geteilt): andere Monteure stören nicht, weil die Leistung nur Moni nennt.
  const e = await rufe('/buchung/einstellung', { token: chef.token, body: { aktiv: true, modus: 'anfrage', leistungen: [{ id: 'service', name: 'Service', dauerMin: 60, pufferMin: 0, vorlaufStd: 0, fensterTage: 14, rasterMin: 60, mitarbeiter: [monteur.mitarbeiter.id], zeiten: rundUm }] } });
  assert.equal(e.status, 200);
  const link = pfadVon(e.daten.link);
  const morgen = plusTage(jetztLokal().slice(0, 10), 1);
  const jetzt = new Date().toISOString();
  x.speicher.schreiben(db, 'test', [
    { sammlung: 'kunden', id: 'k_leipzig', inhalt: { id: 'k_leipzig', party: { name: 'Leipziger', address: { line1: 'Hauptstraße 1', postcode: '04109', city: 'Leipzig', countryCode: 'DE' } } }, geaendert: jetzt },
    { sammlung: 'termine', id: 't_leipzig', inhalt: { id: 't_leipzig', titel: 'Wartung', kundeId: 'k_leipzig', mitarbeiter: [monteur.mitarbeiter.id], start: `${morgen}T10:00`, dauerMin: 60 }, geaendert: jetzt },
  ]);
  const um = (hh) => `${morgen}${hh}00`;
  const frei = async (plz, hh) => (await seite(`${link}?leistung=service&plz=${plz}&start=${um(hh)}`)).status;
  // Kunde in Leipzig (gleicher Ort): direkt davor und danach frei
  assert.equal(await frei('04109', '09'), 200);
  assert.equal(await frei('04109', '11'), 200);
  // Kunde in Dresden: rund zweieinhalb Stunden Fahrt nach Leipzig und zurück
  assert.equal(await frei('01067', '09'), 409);
  assert.equal(await frei('01067', '11'), 409);
  assert.equal(await frei('01067', '13'), 409);
  assert.equal(await frei('01067', '14'), 200);
  // Ohne Postleitzahl: nur der Puffer
  assert.equal(await frei('-', '11'), 200);

  // Mit openrouteservice (Schlüssel und Schalter des Betriebs): echte Pkw-Fahrzeit statt Schätzung
  const leistung = leistungPruefen({ id: 'service', name: 'Service', dauerMin: 60, pufferMin: 0, vorlaufStd: 0, fensterTage: 14, rasterMin: 60, mitarbeiter: [monteur.mitarbeiter.id], zeiten: rundUm });
  const firma = firmaVon(db);
  const dresden = { lat: 51.05, lon: 13.74 };
  const anfragen = [];
  const ortung = { pkwFahrzeiten: async (_db, von, ziele) => (anfragen.push({ von, ziele }), ziele.map(() => 50 * 60)) };
  const fahrtMin = await fahrtMessen(db, ortung, leistung, firma, dresden, jetztLokal());
  assert.equal(anfragen.length, 1);
  assert.equal(anfragen[0].ziele.length, 1, 'jeder Ort nur einmal');
  const eingabe = eingabeFuer(db, leistung, firma, { jetzt: jetztLokal(), kundeOrt: dresden, fahrtMin });
  assert.equal(buchbar(eingabe, `${morgen}T11:00`).length, 0);
  assert.equal(buchbar(eingabe, `${morgen}T12:00`).length, 1);
  // Keine Antwort von openrouteservice: Schätzung
  assert.equal(await fahrtMessen(db, { pkwFahrzeiten: async () => null }, leistung, firma, dresden, jetztLokal()), null);
  assert.equal(await fahrtMessen(db, null, leistung, firma, dresden, jetztLokal()), null);
});
