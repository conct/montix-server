// Online-Terminbuchung für Kunden: Der Betrieb legt in Montix buchbare Leistungen an (Dauer, Puffer,
// wer sie übernimmt, Vorlauf, Buchungsfenster, Wochentage und Zeiten). Eine öffentliche Seite des Betriebs
// (Link, QR-Code, zum Einbinden per iframe) zeigt freie Zeitfenster aus den echten Kalendern: Termine,
// Urlaub/krank/frei aus der Arbeitszeit, Feiertage und noch offene Buchungen. Die Rechnung steht rein in
// terminbuchung-zeiten.mjs.
//
// Der Kunde wählt einen Zeitpunkt und gibt Name, Telefon und/oder E-Mail, Adresse, Anliegen (optional ein
// Foto) an und willigt in die Verarbeitung ein. Je nach Einstellung wird daraus
//   - eine Anfrage (Status `anfrage`), die jemand im Betrieb bestätigt, oder
//   - gleich ein Termin (Status `bestaetigt`): der Server schreibt ihn in die Sammlung `termine`, die Geräte
//     bekommen ihn mit dem nächsten Abgleich — auch ältere App-Fassungen, die die Buchung sonst nicht kennen.
// Push an Verwalter und an die zugeteilte Person. Der Kunde verwaltet seine Buchung über einen eigenen Link
// (/gebucht/<schlüssel>): absagen oder verschieben bis zum Vorlauf vor Beginn.
//
// E-Mail an den Kunden NUR über das Postfach des Betriebs (Einstellungen → E-Mail einer Person, die der
// Verwalter als Absender wählt; Versand über mail-helfer.py wie mail.mjs). Kein Postfach gewählt → keine
// Mail, der Kunde sieht alles auf der Seite. Mit Postfach und E-Mail-Adresse gilt eine Buchung erst, wenn der
// Kunde den Link in der Mail bestätigt (60 Minuten; bis dahin ist die Zeit für ihn freigehalten).
//
// Spam-Schutz ohne fremden Dienst: verstecktes Feld (Honeypot), Formularmarke mit Zeitstempel
// (verschlüsselt, mindestens 3 Sekunden und höchstens 2 Stunden alt), Grenzen je Adresse und je Betrieb,
// Bestätigungslink per Mail.
//
// Angemeldet (Betrieb):
//   GET  /buchung                      → { einstellung, link, postfach: {id,name}|null, buchungen[] }
//   POST /buchung/einstellung {…}      → Einstellung und Leistungen speichern (nur Verwalter)
//   POST /buchung/link                 → neuer Link, der alte geht nicht mehr (nur Verwalter)
//   POST /buchung/bestaetigen {id, person?}   Anfrage → Termin
//   POST /buchung/ablehnen {id, grund?}
//   POST /buchung/absagen {id, grund?}         bestätigte Buchung absagen (Termin wird entfernt bzw. markiert)
//   GET  /buchung/foto?id=             → { typ, daten(base64) }
// Öffentlich (noindex):
//   GET  /buchen/<schlüssel>[?leistung=&plz=&ab=|&start=]   Leistungen, Postleitzahl, freie Zeiten, Formular
//   POST /buchen/<schlüssel>                           Buchung absenden (multipart, Feld „foto“)
//   GET  /gebucht/<schlüssel>[?code=|?verschieben=1&ab=]   eigene Buchung: Stand, bestätigen, absagen, verschieben
//   POST /gebucht/<schlüssel>  aktion=bestaetigen&code= | aktion=absagen | aktion=verschieben&start=&marke=
//
// Fahrzeit zwischen Kunden: Bei Leistungen beim Kunden (`beimKunden`, Vorgabe) fragt die Seite zuerst die
// Postleitzahl. Zu jedem anderen Termin derselben Person kommt dann die Fahrzeit zum Puffer hinzu — geschätzt
// aus der Luftlinie (Orte aus dem eigenen Adressverzeichnis, nichts verlässt den Server), oder mit eigenem
// openrouteservice-Schlüssel und eingeschaltetem Schalter „Echte Fahrzeiten“ (Feld lkwFahrzeiten) als Pkw-Fahrzeit (eine
// Matrix-Abfrage, Koordinaten auf etwa einen Kilometer gerundet). Orte der Termine: Ankunftsstempel, Ort
// oder Anschrift des Kunden, Adresse der Online-Buchung; ohne Ort zählt nur der Puffer.
//
// Gespeichert: Name, Telefon, E-Mail, Adresse, Anliegen, Foto — nur für diese Buchung. Gelöscht 30 Tage nach
// dem Termin bzw. 30 Tage nach Absage oder Ablehnung; unbestätigte nach Ablauf (60 Minuten) am nächsten
// Aufräumen. Bestätigte Termine stehen danach wie jeder andere Termin im Kalender des Betriebs.

import { randomBytes } from 'node:crypto';

import { ortVon, suchen } from './adressen.mjs';
import { erstelleGeheim } from './geheim.mjs';
import { pythonHelfer } from './mail.mjs';
import { nachricht as pushNachricht, tokensVon } from './push.mjs';
import { formularMitDatei } from './raeume.mjs';
import { belegung, buchbar, fahrtSchaetzen, feiertageIm, freieZeiten, fuenfMin, jetztLokal, leistungPruefen, minuten, personWaehlen, plusTage, wochentag } from './terminbuchung-zeiten.mjs';

export const AUFBEWAHRUNG_TAGE = 30;
const BESTAETIGEN_MIN = 60;
const FOTO = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const FOTO_MAX = 8 * 1024 * 1024;
const LINK = /^b[A-Za-z0-9_-]{22}$/;
const EIGEN = /^g[A-Za-z0-9_-]{22}$/;
const START = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const TAG = /^\d{4}-\d{2}-\d{2}$/;
/** Offene (unbestätigte oder angefragte) Buchungen je Betrieb höchstens — danach nur noch telefonisch. */
const OFFEN_MAX = 60;

export class BuchungFehler extends Error {
  constructor(status, text) {
    super(text);
    this.status = status;
  }
}

export function tabelle(db) {
  db.exec(`
    create table if not exists buchung_einstellung (id text primary key, daten text not null, geaendert text not null);
    create table if not exists buchungen (
      id text primary key, schluessel text unique not null, leistung text not null, leistung_name text not null,
      start text not null, dauer integer not null, puffer integer not null default 0, person text,
      status text not null, name text not null, telefon text, email text, adresse text, anliegen text,
      foto blob, foto_typ text, code text, ablauf text, termin text, grund text,
      erstellt text not null, geaendert text not null
    );
    create index if not exists buchungen_start on buchungen (start);
    create table if not exists mail_konto (mitarbeiter text primary key, daten text not null, geaendert text not null);
  `);
  // Erinnerung am Vortag (seit 06.12.2026): Beginn, an den zuletzt erinnert wurde — verschoben = neu erinnern.
  if (!db.prepare('pragma table_info(buchungen)').all().some((c) => c.name === 'erinnert')) db.exec('alter table buchungen add column erinnert text');
}

const jetztIso = () => new Date().toISOString();
const zufall = (n) => randomBytes(n).toString('base64url').slice(0, Math.ceil((n * 4) / 3)).replace(/=+$/, '');
const kurz = (s, n) => (typeof s === 'string' ? s.trim().slice(0, n) : '');
const emailOk = (e) => /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(e) && e.length <= 200;

const VORGABE = { aktiv: false, schluessel: null, modus: 'anfrage', postfach: null, emailBestaetigen: true, datenschutzUrl: '', hinweis: '', leistungen: [] };

export function einstellungLesen(db) {
  tabelle(db);
  const z = db.prepare("select daten from buchung_einstellung where id = 'haupt'").get();
  return { ...VORGABE, ...(z ? JSON.parse(z.daten) : {}) };
}

function einstellungSchreiben(db, e) {
  db.prepare("insert into buchung_einstellung (id, daten, geaendert) values ('haupt', ?, ?) on conflict (id) do update set daten = excluded.daten, geaendert = excluded.geaendert").run(JSON.stringify(e), jetztIso());
}

function daten(db, sammlung, id) {
  const z = db.prepare('select inhalt from daten where sammlung = ? and id = ? and geloescht = 0').get(sammlung, id);
  return z ? JSON.parse(z.inhalt) : null;
}

/** Firmendaten aus dem Abgleich (Rohwert `firma`, als Text in `daten`). */
export function firmaVon(db, b) {
  let f = {};
  try {
    const r = daten(db, 'roh', 'firma');
    f = typeof r?.daten === 'string' ? JSON.parse(r.daten) : (r ?? {});
  } catch {
    f = {};
  }
  return {
    name: f.party?.name || b?.name || 'Montix',
    telefon: f.party?.contact?.phone ?? '',
    email: f.party?.contact?.email ?? '',
    region: { land: f.bundesland, ort: Array.isArray(f.feiertageOrt) ? f.feiertageOrt : [] },
  };
}

const aktivePersonen = (db) => db.prepare("select id, name from mitarbeiter where aktiv = 1 and rolle in ('verwalter', 'mitarbeiter') order by name").all();

/** Personen, die eine Leistung übernehmen können (leer = alle aktiven Mitarbeiter). */
function personenFuer(db, leistung) {
  const alle = aktivePersonen(db).map((p) => p.id);
  return leistung.mitarbeiter.length ? leistung.mitarbeiter.filter((p) => alle.includes(p)) : alle;
}

// ——— Orte für die Fahrzeit ———

const ortOk = (o) => o && Number.isFinite(o.lat) && Number.isFinite(o.lon) && Math.abs(o.lat) <= 90 && Math.abs(o.lon) <= 180 && !(o.lat === 0 && o.lon === 0);
const ortSchluessel = (o) => `${o.lat.toFixed(4)},${o.lon.toFixed(4)}`;
export const PLZ = /^\d{5}$/;

/** Ort einer deutschen Postleitzahl aus dem eigenen Adressverzeichnis, sonst null. */
export function ortZurPlz(plz) {
  if (!PLZ.test(String(plz ?? ''))) return null;
  const t = suchen(plz, { tippen: false, land: 'de', grenze: 1 })[0];
  return t && t.plz === plz ? { lat: t.lat, lon: t.lon } : null;
}

/** Ort zu einer Adresse als Text („Straße, PLZ Ort“): erst die ganze Adresse, dann die Postleitzahl. */
export function ortZurAdresse(text) {
  const a = String(text ?? '').trim();
  if (a.length < 4) return null;
  const t = suchen(a, { tippen: false, grenze: 1 })[0];
  if (t) return { lat: t.lat, lon: t.lon };
  const plz = a.match(/\b(\d{5})\b/)?.[1];
  return plz ? ortZurPlz(plz) : null;
}

/** Wo ein Termin stattfindet: Ankunftsstempel, Ort oder Anschrift des Kunden, Adresse der Online-Buchung. */
function terminOrt(db, t, cache) {
  const stempel = t.ankunft?.ort ?? Object.values(t.tage ?? {}).find((x) => ortOk(x?.ankunft?.ort))?.ankunft?.ort;
  if (ortOk(stempel)) return { lat: stempel.lat, lon: stempel.lon };
  const merken = (k, f) => {
    if (!cache.has(k)) cache.set(k, f());
    return cache.get(k);
  };
  if (t.kundeId) {
    const o = merken(`k|${t.kundeId}`, () => {
      const k = daten(db, 'kunden', t.kundeId);
      if (ortOk(k?.ort)) return { lat: k.ort.lat, lon: k.ort.lon };
      const a = k?.party?.address;
      if (!a) return null;
      const t2 = ortVon({ strasse: a.line1 ?? '', plz: a.postcode ?? '', ort: a.city ?? '', land: a.countryCode ? a.countryCode.toLowerCase() : undefined });
      return t2 ? { lat: t2.lat, lon: t2.lon } : null;
    });
    if (o) return o;
  }
  if (t.buchung?.id) {
    return merken(`b|${t.buchung.id}`, () => ortZurAdresse(db.prepare('select adresse from buchungen where id = ?').get(t.buchung.id)?.adresse));
  }
  return null;
}

/**
 * Pkw-Fahrzeiten über openrouteservice (nur mit Schlüssel und Schalter des Betriebs), als Funktion
 * ort → Minuten|null für eingabeFuer({ fahrtMin }). Asynchron — deshalb VOR der eigentlichen Prüfung holen,
 * damit Prüfen und Eintragen weiter ohne await dazwischen laufen.
 */
export async function fahrtMessen(db, ortung, leistung, firma, kundeOrt, jetzt) {
  if (!kundeOrt || !ortung?.pkwFahrzeiten) return null;
  const { belegt } = eingabeFuer(db, leistung, firma, { jetzt, kundeOrt });
  const orte = [...new Map(belegt.filter((b) => b.ort).map((b) => [ortSchluessel(b.ort), b.ort])).values()];
  if (!orte.length) return null;
  const sek = await ortung.pkwFahrzeiten(db, kundeOrt, orte);
  if (!sek) return null;
  const m = new Map(orte.map((o, i) => [ortSchluessel(o), Number.isFinite(sek[i]) ? fuenfMin(sek[i] / 60) : null]));
  return (o) => m.get(ortSchluessel(o)) ?? null;
}

/**
 * Alles, was freieZeiten() braucht, aus der Datenbank. `ohne` = eigene Buchung beim Verschieben (zählt nicht mit).
 * `kundeOrt` = wo der neue Termin stattfindet: dann zählt zu anderen Terminen die Fahrzeit (`fahrtMin` aus
 * fahrtMessen, sonst geschätzt).
 */
export function eingabeFuer(db, leistung, firma, { jetzt = jetztLokal(), ohne = null, tage = leistung.fensterTage + 1, kundeOrt = null, fahrtMin = null } = {}) {
  const von = jetzt.slice(0, 10);
  const bis = plusTage(von, Math.max(tage, leistung.fensterTage + 1));
  const termine = db
    .prepare("select id, inhalt from daten where sammlung = 'termine' and geloescht = 0 and coalesce(json_extract(inhalt, '$.bis'), substr(json_extract(inhalt, '$.start'), 1, 10)) >= ? and substr(json_extract(inhalt, '$.start'), 1, 10) <= ?")
    .all(von, bis)
    .filter((z) => !ohne?.termin || z.id !== ohne.termin)
    .map((z) => JSON.parse(z.inhalt));
  const zeiten = db
    .prepare("select inhalt from daten where sammlung = 'zeiten' and geloescht = 0 and json_extract(inhalt, '$.art') != 'arbeit' and (json_extract(inhalt, '$.art') = 'vertrag' or coalesce(json_extract(inhalt, '$.ende'), json_extract(inhalt, '$.beginn')) >= ?)")
    .all(von)
    .map((z) => JSON.parse(z.inhalt));
  const jetztIsoWert = jetztIso();
  const buchungen = db
    .prepare("select id, person, start, dauer, adresse from buchungen where (status = 'anfrage' or (status = 'unbestaetigt' and ablauf > ?)) and start >= ?")
    .all(jetztIsoWert, von)
    .filter((b) => b.id !== ohne?.id);
  let fahrt = null;
  if (ortOk(kundeOrt)) {
    const cache = new Map();
    for (const t of termine) t._ort = terminOrt(db, t, cache);
    for (const b of buchungen) b._ort = ortZurAdresse(b.adresse);
    fahrt = (o) => fahrtMin?.(o) ?? fahrtSchaetzen(kundeOrt, o);
  }
  const { belegt, abwesend } = belegung({ termine, zeiten, buchungen, von, bis });
  return { leistung, personen: personenFuer(db, leistung), belegt, abwesend, feiertage: feiertageIm(von, bis, firma.region), fahrt, jetzt };
}

function pushAnBetrieb(db, push, person, titel, text) {
  if (!push) return;
  const ids = [person, ...db.prepare("select id from mitarbeiter where rolle = 'verwalter' and aktiv = 1").all().map((z) => z.id)].filter(Boolean);
  void push(tokensVon(db, [...new Set(ids)]).map((t) => pushNachricht(t, titel, text, false, '/terminbuchung', 'termine')));
}

// ——— Mail über das Postfach des Betriebs ———

/**
 * Versand über das Postfach einer Person des Betriebs (mail_konto, verschlüsselt wie in mail.mjs).
 * Gibt eine Funktion (db, mitarbeiterId, {an, betreff, text}) → Promise<boolean> zurück.
 */
export function erstelleBuchungsPost({ ordner, helfer = pythonHelfer }) {
  const geheim = erstelleGeheim(ordner, 'mail-schluessel.bin');
  return async (db, mitarbeiter, { an, betreff, text }) => {
    tabelle(db);
    const z = db.prepare('select daten from mail_konto where mitarbeiter = ?').get(mitarbeiter);
    if (!z) return false;
    let konto;
    try {
      konto = JSON.parse(geheim.entschluesseln(z.daten));
    } catch {
      return false;
    }
    const r = await helfer({ aktion: 'senden', konto, an: [an], cc: [], betreff, text, anhaenge: [] });
    if (!r?.ok) console.error(`Terminbuchung: Mail nicht verschickt: ${r?.fehler ?? 'unbekannt'}`);
    return !!r?.ok;
  };
}

const WOCHENTAGE = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
const KURZ = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
const tagDe = (tag) => tag.split('-').reverse().join('.');
export const wannText = (start, dauer) => {
  const e = minuten(start) + dauer;
  const ende = new Date(e * 60000).toISOString().slice(11, 16);
  return `${WOCHENTAGE[wochentag(start.slice(0, 10))]}, ${tagDe(start.slice(0, 10))}, ${start.slice(11, 16)}–${ende} Uhr`;
};

/** Mailtexte an den Kunden (Klartext). */
export function kundenMail(art, b, firma, link) {
  const wann = wannText(b.start, b.dauer);
  const gruss = `\n\nViele Grüße\n${firma.name}${firma.telefon ? `\nTelefon ${firma.telefon}` : ''}`;
  const verwalten = `\n\nAbsagen oder verschieben: ${link}`;
  const anrede = `Guten Tag ${b.name},\n\n`;
  const t = {
    bestaetigen: [`Bitte bestätigen Sie Ihre Terminbuchung`, `${anrede}Sie haben bei ${firma.name} einen Termin gebucht:\n${b.leistung_name}, ${wann}\n\nBitte bestätigen Sie die Buchung innerhalb von ${BESTAETIGEN_MIN} Minuten über diesen Link:\n${link}\n\nHaben Sie nichts gebucht, ignorieren Sie diese Mail einfach. Dann wird nichts gespeichert.`],
    anfrage: [`Ihre Terminanfrage bei ${firma.name}`, `${anrede}Ihre Anfrage ist eingegangen:\n${b.leistung_name}, ${wann}\n\nWir bestätigen den Termin so bald wie möglich.${verwalten}`],
    bestaetigt: [`Ihr Termin bei ${firma.name}: ${wann}`, `${anrede}Ihr Termin steht:\n${b.leistung_name}, ${wann}${b.adresse ? `\nOrt: ${b.adresse}` : ''}${verwalten}`],
    verschoben: [`Ihr Termin bei ${firma.name} ist verschoben`, `${anrede}Ihr Termin ist verschoben auf:\n${b.leistung_name}, ${wann}${verwalten}`],
    abgelehnt: [`Ihre Terminanfrage bei ${firma.name}`, `${anrede}Leider können wir den Termin am ${wann} nicht übernehmen.${b.grund ? `\n\n${b.grund}` : ''}\n\nGern finden wir telefonisch einen anderen Termin.`],
    erinnerung: [`Erinnerung: Ihr Termin bei ${firma.name} morgen`, `${anrede}wir möchten Sie an Ihren Termin erinnern:
${b.leistung_name}, ${wann}${b.adresse ? `
Ort: ${b.adresse}` : ''}${verwalten}`],
    abgesagt: [`Ihr Termin bei ${firma.name} ist abgesagt`, `${anrede}der Termin ${b.leistung_name} am ${wann} ist abgesagt.${b.grund ? `\n\n${b.grund}` : ''}`],
  }[art];
  return { betreff: t[0], text: t[1] + gruss };
}

// ——— Termin in den Kalender schreiben ———

/** Neuer geaendert-Zeitpunkt, der sicher jünger ist als der vorhandene. */
function spaeter(db, sammlung, id) {
  const alt = db.prepare('select geaendert from daten where sammlung = ? and id = ?').get(sammlung, id)?.geaendert;
  const jetzt = jetztIso();
  return alt && alt >= jetzt ? new Date(Date.parse(alt) + 1).toISOString() : jetzt;
}

function terminNotiz(b) {
  return [`Online gebucht: ${b.leistung_name}`, [b.name, b.telefon, b.email].filter(Boolean).join(' · '), b.adresse ? `Adresse: ${b.adresse}` : '', b.anliegen ? `Anliegen: ${b.anliegen}` : '', b.foto_typ ? 'Foto liegt bei der Buchung (Einstellungen → Online-Terminbuchung).' : '']
    .filter(Boolean)
    .join('\n');
}

function terminSchreiben(speicher, db, b) {
  const id = b.termin ?? `tb_${randomBytes(8).toString('hex')}`;
  const alt = daten(db, 'termine', id);
  const jetzt = jetztIso();
  const inhalt = {
    ...(alt ?? {}),
    id,
    titel: `${b.leistung_name}: ${b.name}`,
    mitarbeiter: b.person ? [b.person] : [],
    start: b.start,
    dauerMin: b.dauer,
    notiz: alt?.notiz && alt.notiz !== terminNotiz({ ...b, start: alt.start }) ? alt.notiz : terminNotiz(b),
    buchung: { id: b.id, quelle: 'online' },
    createdAt: alt?.createdAt ?? jetzt,
    updatedAt: jetzt,
  };
  delete inhalt.bis;
  speicher.schreiben(db, 'buchung', [{ sammlung: 'termine', id, inhalt, geaendert: spaeter(db, 'termine', id) }]);
  return id;
}

/** Termin einer abgesagten Buchung entfernen — oder, wenn im Betrieb schon jemand daran gearbeitet hat, als abgesagt markieren. */
function terminEntfernen(speicher, db, b) {
  if (!b.termin) return;
  const z = db.prepare("select von, inhalt from daten where sammlung = 'termine' and id = ? and geloescht = 0").get(b.termin);
  if (!z) return;
  const geaendert = spaeter(db, 'termine', b.termin);
  if (z.von === 'buchung') speicher.schreiben(db, 'buchung', [{ sammlung: 'termine', id: b.termin, geloescht: true, geaendert }]);
  else {
    const t = JSON.parse(z.inhalt);
    speicher.schreiben(db, 'buchung', [{ sammlung: 'termine', id: b.termin, inhalt: { ...t, titel: t.titel?.startsWith('Abgesagt: ') ? t.titel : `Abgesagt: ${t.titel}`, buchung: { ...(t.buchung ?? {}), id: b.id, abgesagt: true }, updatedAt: jetztIso() }, geaendert }]);
  }
}

// ——— Erinnerung am Vortag ———

/**
 * Bestätigte Buchungen mit E-Mail-Adresse bekommen etwa 24 Stunden vor Beginn eine Erinnerung — nur über
 * das Postfach des Betriebs, wie jede Mail der Terminbuchung. Wer erst innerhalb der letzten 24 Stunden
 * gebucht hat, hat die Bestätigung gerade bekommen und wird nicht erinnert. Hat der Betrieb für denselben
 * Termin schon eine Terminmitteilung mit Erinnerung verschickt, bleibt es bei der einen.
 */
export async function buchungenErinnern(db, betrieb, post, basis, jetzt = Date.now()) {
  tabelle(db);
  const e = einstellungLesen(db);
  if (!post || !e.aktiv || !e.postfach) return 0;
  const nun = jetztLokal(jetzt);
  const bis = jetztLokal(jetzt + 24 * 3600000);
  const kurzVorher = new Date(jetzt - 24 * 3600000).toISOString();
  const zeilen = db.prepare("select * from buchungen where status = 'bestaetigt' and email is not null and start > ? and start <= ? and (erinnert is null or erinnert <> start)").all(nun, bis);
  let mitteilung = null;
  try {
    mitteilung = db.prepare('select 1 from terminmitteilung where termin = ? and erinnerung = 1');
  } catch {
    mitteilung = null;
  }
  let n = 0;
  for (const z of zeilen) {
    db.prepare('update buchungen set erinnert = ? where id = ?').run(z.start, z.id);
    if (z.geaendert > kurzVorher) continue;
    if (z.termin && mitteilung?.get(z.termin)) continue;
    const firma = firmaVon(db, betrieb);
    if (await post(db, e.postfach, { an: z.email, ...kundenMail('erinnerung', z, firma, `${basis}/gebucht/${z.schluessel}`) }).catch(() => false)) n++;
  }
  return n;
}

// ——— Aufräumen ———

export function aufraeumen(db, jetzt = Date.now()) {
  tabelle(db);
  const grenze = new Date(jetzt - AUFBEWAHRUNG_TAGE * 86400000).toISOString();
  db.prepare("delete from buchungen where status = 'unbestaetigt' and ablauf < ?").run(new Date(jetzt).toISOString());
  db.prepare("delete from buchungen where status in ('abgelehnt', 'abgesagt') and geaendert < ?").run(grenze);
  db.prepare('delete from buchungen where start < ?').run(grenze.slice(0, 16));
}

// ——— Wege für die App ———

const zeileFuerApp = (z) => ({
  id: z.id,
  leistung: z.leistung,
  leistungName: z.leistung_name,
  start: z.start,
  dauer: z.dauer,
  person: z.person ?? null,
  status: z.status,
  name: z.name,
  telefon: z.telefon ?? undefined,
  email: z.email ?? undefined,
  adresse: z.adresse ?? undefined,
  anliegen: z.anliegen ?? undefined,
  foto: !!z.foto_typ,
  termin: z.termin ?? undefined,
  grund: z.grund ?? undefined,
  erstellt: z.erstellt,
  geaendert: z.geaendert,
});

/**
 * Angemeldete Wege /buchung…  `post(db, mitarbeiter, mail)` verschickt über das Postfach des Betriebs.
 */
export function buchungWeg({ speicher, methode, pfad, url, wer, koerper, basis, push, post }) {
  if (pfad !== '/buchung' && !pfad.startsWith('/buchung/')) return undefined;
  const { db } = wer;
  tabelle(db);
  const rolle = wer.mitarbeiter.rolle;
  if (rolle !== 'verwalter' && rolle !== 'mitarbeiter') throw new BuchungFehler(403, 'Die Online-Terminbuchung gibt es nur für Mitarbeiter des Betriebs.');
  const verwalter = rolle === 'verwalter';
  const linkVon = (e) => (e.schluessel ? `${basis}/buchen/${e.schluessel}` : null);
  return (async () => {
    if (methode === 'GET' && pfad === '/buchung') {
      const e = einstellungLesen(db);
      const p = e.postfach ? db.prepare('select m.id, m.name from mitarbeiter m join mail_konto k on k.mitarbeiter = m.id where m.id = ?').get(e.postfach) : null;
      const { schluessel: _s, ...ohne } = e;
      return {
        einstellung: ohne,
        link: e.aktiv ? linkVon(e) : null,
        postfach: p ? { id: p.id, name: p.name } : null,
        eigenesPostfach: !!db.prepare('select 1 from mail_konto where mitarbeiter = ?').get(wer.mitarbeiter.id),
        buchungen: db.prepare('select * from buchungen order by start desc limit 300').all().map(zeileFuerApp),
      };
    }
    if (methode === 'GET' && pfad === '/buchung/foto') {
      const z = db.prepare('select foto, foto_typ from buchungen where id = ?').get(url.searchParams.get('id') ?? '');
      if (!z?.foto) throw new BuchungFehler(404, 'Kein Foto zu dieser Buchung.');
      return { typ: z.foto_typ, daten: Buffer.from(z.foto).toString('base64') };
    }
    if (methode !== 'POST') throw new BuchungFehler(405, 'Nur POST');
    const k = (await koerper()) ?? {};

    if (pfad === '/buchung/einstellung' || pfad === '/buchung/link') {
      if (!verwalter) throw new BuchungFehler(403, 'Die Online-Terminbuchung richtet der Verwalter ein.');
      const e = einstellungLesen(db);
      if (pfad === '/buchung/link') {
        e.schluessel = `b${zufall(17).slice(0, 22)}`;
        einstellungSchreiben(db, e);
        return { link: linkVon(e) };
      }
      const leistungen = Array.isArray(k.leistungen) ? k.leistungen.slice(0, 30).map((l) => {
        try {
          return leistungPruefen(l);
        } catch (f) {
          throw new BuchungFehler(400, f.message);
        }
      }) : e.leistungen;
      if (new Set(leistungen.map((l) => l.id)).size !== leistungen.length) throw new BuchungFehler(400, 'Zwei Leistungen haben dieselbe Kennung.');
      let postfach = e.postfach;
      if (k.postfachIch === true) {
        if (!db.prepare('select 1 from mail_konto where mitarbeiter = ?').get(wer.mitarbeiter.id)) throw new BuchungFehler(400, 'Erst unter Einstellungen → E-Mail das eigene Postfach einrichten.');
        postfach = wer.mitarbeiter.id;
      } else if (k.postfachIch === false || k.postfach === null) postfach = null;
      const url2 = kurz(k.datenschutzUrl ?? e.datenschutzUrl, 300);
      if (url2 && !/^https:\/\/[^\s<>"]+$/.test(url2)) throw new BuchungFehler(400, 'Die Adresse der Datenschutzerklärung muss mit https:// beginnen.');
      const neu = {
        ...e,
        aktiv: k.aktiv === undefined ? e.aktiv : !!k.aktiv,
        modus: k.modus === 'direkt' || k.modus === 'anfrage' ? k.modus : e.modus,
        emailBestaetigen: k.emailBestaetigen === undefined ? e.emailBestaetigen : !!k.emailBestaetigen,
        datenschutzUrl: url2,
        hinweis: kurz(k.hinweis ?? e.hinweis, 600),
        postfach,
        leistungen,
      };
      if (neu.aktiv && !neu.schluessel) neu.schluessel = `b${zufall(17).slice(0, 22)}`;
      einstellungSchreiben(db, neu);
      return { ok: true, link: neu.aktiv ? linkVon(neu) : null };
    }

    const b = db.prepare('select * from buchungen where id = ?').get(kurz(k.id, 60));
    if (!b) throw new BuchungFehler(404, 'Diese Buchung gibt es nicht (mehr).');
    const e = einstellungLesen(db);
    const firma = firmaVon(db, wer.betrieb);
    const mailen = (art, z) => {
      if (!post || !e.postfach || !z.email) return;
      void post(db, e.postfach, { an: z.email, ...kundenMail(art, z, firma, `${basis}/gebucht/${z.schluessel}`) }).catch(() => {});
    };
    const setze = (felder) => {
      const g = jetztIso();
      const spalten = Object.keys(felder);
      db.prepare(`update buchungen set ${spalten.map((s) => `${s} = ?`).join(', ')}, geaendert = ? where id = ?`).run(...spalten.map((s) => felder[s]), g, b.id);
      return { ...b, ...felder, geaendert: g };
    };

    if (pfad === '/buchung/bestaetigen') {
      if (b.status !== 'anfrage') throw new BuchungFehler(409, 'Nur offene Anfragen lassen sich bestätigen.');
      const person = typeof k.person === 'string' && aktivePersonen(db).some((p) => p.id === k.person) ? k.person : b.person;
      const z = setze({ status: 'bestaetigt', person });
      const termin = terminSchreiben(speicher, db, z);
      const fertig = setze({ termin });
      mailen('bestaetigt', fertig);
      return { ok: true, termin };
    }
    if (pfad === '/buchung/ablehnen' || pfad === '/buchung/absagen') {
      const ablehnen = pfad === '/buchung/ablehnen';
      if (ablehnen ? b.status !== 'anfrage' : b.status !== 'bestaetigt') throw new BuchungFehler(409, ablehnen ? 'Nur offene Anfragen lassen sich ablehnen.' : 'Nur bestätigte Buchungen lassen sich absagen.');
      terminEntfernen(speicher, db, b);
      const z = setze({ status: ablehnen ? 'abgelehnt' : 'abgesagt', grund: kurz(k.grund, 500) || null });
      mailen(ablehnen ? 'abgelehnt' : 'abgesagt', z);
      return { ok: true };
    }
    throw new BuchungFehler(404, 'Unbekannter Weg');
  })();
}

// ——— Öffentliche Seiten ———

const KOPF = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function seite(res, status, html) {
  // Ohne frame-ancestors: Der Betrieb darf die Seite per iframe auf seiner Website einbinden.
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'", ...KOPF });
  res.end(html);
  return true;
}

const rahmen = (titel, inhalt) => `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(titel)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;padding:16px;background:#f4f6f8;color:#111827}main{max-width:640px;margin:0 auto}
.karte{background:#fff;border-radius:12px;padding:18px;box-shadow:0 1px 4px #0001;margin-bottom:14px}h1{font-size:22px;margin:4px 0 6px}h2{font-size:17px;margin:0 0 10px}
.grau,small{color:#6b7280}a{color:#0b5fb8;font-weight:600}.leistung{display:block;padding:12px 0;border-top:1px solid #eef0f3;text-decoration:none}.leistung:first-of-type{border-top:0}
.tag{padding:10px 0;border-top:1px solid #eef0f3}.tag:first-of-type{border-top:0}.zeiten{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px}
.zeit{display:inline-block;padding:8px 12px;border-radius:8px;border:1px solid #208aef;color:#0b5fb8;text-decoration:none;font-weight:700}
button{font-size:16px;padding:11px 16px;border-radius:8px;border:1px solid #208aef;background:#208aef;color:#fff;font-weight:700;cursor:pointer}button.leise{background:#fff;color:#9b1c1c;border-color:#f5b5b5}
input[type=text],input[type=tel],input[type=email],textarea{width:100%;box-sizing:border-box;font-size:16px;padding:10px;border:1px solid #d1d5db;border-radius:8px;margin:4px 0 10px;font-family:inherit}
textarea{min-height:90px}label{font-size:14px;font-weight:600;color:#374151}input[type=file]{display:block;margin:6px 0 12px}
.gross{font-size:19px;font-weight:800}.hinweis{background:#e7f6ea;border:1px solid #b6e0bf;color:#1e6b2c;border-radius:10px;padding:10px 14px;margin-bottom:14px;font-weight:700}
.fehler{background:#fdecec;border:1px solid #f5b5b5;color:#9b1c1c;border-radius:10px;padding:10px 14px;margin-bottom:14px;font-weight:700}
.honig{position:absolute;left:-5000px;width:1px;height:1px;overflow:hidden}.weiter{display:flex;justify-content:space-between;margin-top:10px}</style></head>
<body><main>${inhalt}</main></body></html>`;

const fehlerSeite = (res, status, text) => seite(res, status, rahmen('Montix', `<div class="karte"><h1>${esc(text)}</h1></div>`));

function findeLink(speicher, schluessel) {
  if (!LINK.test(schluessel)) return null;
  for (const b of speicher.alleBetriebe()) {
    tabelle(b.db);
    const e = einstellungLesen(b.db);
    if (e.schluessel === schluessel) return { b, e };
  }
  return null;
}

function findeEigene(speicher, schluessel) {
  if (!EIGEN.test(schluessel)) return null;
  for (const b of speicher.alleBetriebe()) {
    tabelle(b.db);
    const z = b.db.prepare('select * from buchungen where schluessel = ?').get(schluessel);
    if (z) return { b, z, e: einstellungLesen(b.db) };
  }
  return null;
}

const zaehler = new Map();
/** true, wenn von dieser Adresse schon zu viele Buchungen kamen (je 10 Minuten und je Tag). */
function zuViel(ip, grenze10 = 5, grenzeTag = 20) {
  const jetzt = Date.now();
  if (zaehler.size > 10000) zaehler.clear();
  const a = `${ip}|${Math.floor(jetzt / 600000)}`;
  const t = `${ip}|${new Date(jetzt).toISOString().slice(0, 10)}`;
  const n10 = (zaehler.get(a) ?? 0) + 1;
  const nTag = (zaehler.get(t) ?? 0) + 1;
  zaehler.set(a, n10);
  zaehler.set(t, nTag);
  return n10 > grenze10 || nTag > grenzeTag;
}

/** Formularmarke: Zeitpunkt, Leistung und Beginn, verschlüsselt — nicht zu fälschen, nicht wiederzuverwenden für eine andere Zeit. */
const markeMachen = (geheim, leistung, start) => geheim.verschluesseln(`${Date.now()}|${leistung}|${start}`);
function markePruefen(geheim, marke, leistung, start, mindestMs) {
  try {
    const [zeit, l, s] = geheim.entschluesseln(String(marke ?? '')).split('|');
    const alter = Date.now() - Number(zeit);
    return l === leistung && s === start && alter >= mindestMs && alter <= 2 * 3600000;
  } catch {
    return false;
  }
}

/**
 * Tage mit freien Zeiten als Liste. `zeitHref(start)` = Link einer Zeit, `blaettern(ab|null)` = Link
 * auf eine andere Woche. Zeiten im Link ohne Doppelpunkt (JJJJ-MM-TTHHMM), damit er überall heil bleibt.
 */
function tageHtml(tage, { zeitHref, blaettern, ab, heute, letzter }) {
  const liste = tage
    .map((t) => {
      const kopf = `<div><strong>${KURZ[wochentag(t.tag)]}, ${tagDe(t.tag)}</strong></div>`;
      if (t.feiertag) return `<div class="tag">${kopf}<small>Feiertag</small></div>`;
      if (!t.zeiten.length) return `<div class="tag">${kopf}<small>keine freie Zeit</small></div>`;
      return `<div class="tag">${kopf}<div class="zeiten">${t.zeiten.map((z) => `<a class="zeit" href="${zeitHref(startKurz(z.start))}">${z.start.slice(11, 16)}</a>`).join('')}</div></div>`;
    })
    .join('');
  const frueher = ab && ab > heute ? `<a href="${blaettern(plusTage(ab, -7) > heute ? plusTage(ab, -7) : null)}">← frühere Tage</a>` : '<span></span>';
  const naechste = plusTage(ab ?? heute, 7);
  const spaeter = naechste <= letzter ? `<a href="${blaettern(naechste)}">weitere Tage →</a>` : '<span></span>';
  return `${liste || '<p class="grau">In diesem Zeitraum ist nichts frei. Bitte rufen Sie uns an.</p>'}<div class="weiter">${frueher}${spaeter}</div>`;
}

const startKurz = (start) => `${start.slice(0, 10)}${start.slice(11, 13)}${start.slice(14, 16)}`;
/** „2026-12-01T08:30“ oder „2026-12-010830“ → „2026-12-01T08:30“, sonst null. */
const startLang = (v) => {
  const s = String(v ?? '');
  if (START.test(s)) return s;
  return /^\d{4}-\d{2}-\d{2}\d{4}$/.test(s) ? `${s.slice(0, 10)}T${s.slice(10, 12)}:${s.slice(12)}` : null;
};

function kopfHtml(firma, e) {
  const kontakt = [firma.telefon, firma.email].filter(Boolean).map(esc).join(' · ');
  return `<div class="karte"><small>Termin online buchen</small><h1>${esc(firma.name)}</h1>${kontakt ? `<p class="grau">${kontakt}</p>` : ''}${e.hinweis ? `<p>${esc(e.hinweis).replace(/\n/g, '<br>')}</p>` : ''}</div>`;
}

function datenschutzHtml(firma, e) {
  return `<p class="grau"><small>Verantwortlich für Ihre Angaben ist ${esc(firma.name)}. Wir verwenden sie nur für diesen Termin. Die Buchungsdaten werden ${AUFBEWAHRUNG_TAGE} Tage nach dem Termin gelöscht; ein bestätigter Termin steht danach im Kalender des Betriebs wie jeder andere Auftrag. Montix verarbeitet die Angaben im Auftrag.${e.datenschutzUrl ? ` Mehr in der <a href="${esc(e.datenschutzUrl)}" target="_blank" rel="noopener">Datenschutzerklärung</a>.` : ''}</small></p>`;
}

/** Postleitzahl als Teil eines Links: „&plz=01067“, ohne Angabe „&plz=-“, bei Leistungen im Betrieb leer. */
const plzTeil = (plz) => (plz ? `&plz=${encodeURIComponent(plz)}` : '');

/** Erster Schritt bei Leistungen beim Kunden: Postleitzahl, damit nur erreichbare Zeiten erscheinen. */
function plzHtml(firma, e, leistung, { fehler, wert, zurueck }) {
  return `${kopfHtml(firma, e)}${fehler ? `<div class="fehler">${esc(fehler)}</div>` : ''}<div class="karte"><h2>${esc(leistung.name)}</h2><p class="grau">${leistung.dauerMin} Minuten${leistung.beschreibung ? ` · ${esc(leistung.beschreibung)}` : ''}</p>${zurueck}
<form method="get" action=""><input type="hidden" name="leistung" value="${esc(leistung.id)}">
<label>Ihre Postleitzahl (wo wir hinkommen sollen)</label><input type="text" name="plz" inputmode="numeric" pattern="[0-9]{5}" maxlength="5" required autocomplete="postal-code" value="${esc(wert)}">
<p class="grau"><small>Damit wir nur Zeiten anbieten, zu denen wir auch rechtzeitig bei Ihnen sein können.</small></p>
<p><button>Freie Zeiten ansehen</button></p></form>
<p class="grau"><small>Nicht in Deutschland? <a href="?leistung=${encodeURIComponent(leistung.id)}&plz=-">Ohne Postleitzahl weiter</a></small></p></div>`;
}

function formularHtml(firma, e, leistung, start, marke, fehler, alt = {}, plz = '') {
  const mitMail = !!e.postfach;
  const beimKunden = leistung.beimKunden !== false;
  const mitPlz = PLZ.test(plz);
  const adressFelder = !beimKunden
    ? ''
    : `<label>Straße und Hausnummer (wo wir hinkommen sollen) *</label><input type="text" name="strasse" required maxlength="120" autocomplete="street-address" value="${esc(alt.strasse)}">
<label>${mitPlz ? `Ort (PLZ ${esc(plz)})` : 'Postleitzahl und Ort'} *</label><input type="text" name="ort" required maxlength="80" autocomplete="${mitPlz ? 'address-level2' : 'postal-code'}" value="${esc(alt.ort)}">
${mitPlz ? `<p class="grau"><small><a href="?leistung=${encodeURIComponent(leistung.id)}">andere Postleitzahl</a></small></p>` : ''}`;
  return `${kopfHtml(firma, e)}${fehler ? `<div class="fehler">${esc(fehler)}</div>` : ''}
<div class="karte"><h2>${esc(leistung.name)}</h2><p class="gross">${esc(wannText(start, leistung.dauerMin))}</p><p><a href="?leistung=${encodeURIComponent(leistung.id)}${plzTeil(plz)}&ab=${start.slice(0, 10)}">andere Zeit wählen</a></p></div>
<div class="karte"><form method="post" action="" enctype="multipart/form-data">
<input type="hidden" name="leistung" value="${esc(leistung.id)}"><input type="hidden" name="start" value="${esc(start)}"><input type="hidden" name="marke" value="${esc(marke)}"><input type="hidden" name="plz" value="${esc(plz)}">
<div class="honig" aria-hidden="true"><label>Website</label><input type="text" name="webseite" tabindex="-1" autocomplete="off"></div>
<label>Ihr Name *</label><input type="text" name="name" required maxlength="80" autocomplete="name" value="${esc(alt.name)}">
<label>Telefon</label><input type="tel" name="telefon" maxlength="40" autocomplete="tel" value="${esc(alt.telefon)}">
<label>E-Mail${mitMail ? ' (für die Bestätigung)' : ''}</label><input type="email" name="email" maxlength="200" autocomplete="email" value="${esc(alt.email)}">
<p class="grau"><small>Bitte Telefon oder E-Mail angeben, damit wir Sie erreichen.</small></p>
${adressFelder}<label>Worum geht es?</label><textarea name="anliegen" maxlength="2000">${esc(alt.anliegen)}</textarea>
<label>Foto (freiwillig, höchstens 8 MB)</label><input type="file" name="foto" accept="image/jpeg,image/png,image/webp">
<label><input type="checkbox" name="einwilligung" value="1" required> Ich bin einverstanden, dass ${esc(firma.name)} meine Angaben für diesen Termin verarbeitet. *</label>
${datenschutzHtml(firma, e)}
<p><button>${e.modus === 'direkt' ? 'Termin verbindlich buchen' : 'Termin anfragen'}</button></p></form></div>`;
}

const STATUS = {
  unbestaetigt: 'Bitte bestätigen Sie die Buchung über den Link in der E-Mail, die wir Ihnen eben geschickt haben.',
  anfrage: 'Ihre Anfrage ist angekommen. Der Termin steht, sobald wir ihn bestätigen.',
  bestaetigt: 'Ihr Termin ist bestätigt.',
  abgelehnt: 'Diesen Termin können wir leider nicht übernehmen. Gern finden wir telefonisch einen anderen.',
  abgesagt: 'Dieser Termin ist abgesagt.',
};

function eigeneHtml(firma, e, z, { meldung, fehler, code, verschieben }) {
  const offen = z.status === 'anfrage' || z.status === 'bestaetigt';
  const leistung = e.leistungen.find((l) => l.id === z.leistung);
  const frist = minuten(z.start) - (leistung?.vorlaufStd ?? 24) * 60;
  const aenderbar = offen && minuten(jetztLokal()) <= frist;
  const kontakt = [firma.telefon, firma.email].filter(Boolean).map(esc).join(' · ');
  return `<div class="karte"><small>${esc(firma.name)}</small><h1>Ihr Termin</h1><p class="gross">${esc(wannText(z.start, z.dauer))}</p><p><strong>${esc(z.leistung_name)}</strong>${z.adresse ? `<br>${esc(z.adresse)}` : ''}</p>
${meldung ? `<div class="hinweis">${esc(meldung)}</div>` : ''}${fehler ? `<div class="fehler">${esc(fehler)}</div>` : ''}<p>${esc(STATUS[z.status] ?? '')}</p>
${z.status === 'unbestaetigt' && code ? `<form method="post"><input type="hidden" name="aktion" value="bestaetigen"><input type="hidden" name="code" value="${esc(code)}"><button>Buchung bestätigen</button></form>` : ''}
${aenderbar && !verschieben ? `<p><a href="?verschieben=1">Termin verschieben</a></p><details><summary>Termin absagen</summary><form method="post"><input type="hidden" name="aktion" value="absagen"><p><button class="leise">Ja, Termin absagen</button></p></form></details>` : ''}
${offen && !aenderbar ? `<p class="grau"><small>Online ändern geht jetzt nicht mehr. Bitte rufen Sie uns an${kontakt ? `: ${kontakt}` : ''}.</small></p>` : ''}
<p class="grau"><small>Speichern Sie diese Seite als Lesezeichen: Hier können Sie Ihren Termin absagen oder verschieben. Die Seite wird ${AUFBEWAHRUNG_TAGE} Tage nach dem Termin gelöscht.</small></p></div>`;
}

const formularFehler = (e) => e instanceof BuchungFehler || (e?.status >= 400 && e.status < 500);

/**
 * Öffentliche Wege /buchen/… und /gebucht/…; `true`, wenn bearbeitet.
 * Optionen: push, post (Mail über das Postfach des Betriebs), basis (öffentliche Adresse für Links in Mails),
 * geheim (Formularmarken), mindestMs (Mindestzeit zum Ausfüllen, Tests 0), jetzt (lokale Zeit, Tests).
 */
export async function buchungOeffentlich(speicher, req, res, pfad, url, { push = null, post = null, basis = '', geheim, mindestMs = 3000, jetzt = () => jetztLokal(), ortung = null } = {}) {
  const m = pfad.match(/^\/(buchen|gebucht)\/([A-Za-z0-9_-]+)$/);
  if (!m) return false;
  if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'HEAD') return false;
  const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim();

  if (m[1] === 'gebucht') return eigeneBuchung(speicher, req, res, m[2], url, { push, post, basis, geheim, mindestMs, jetzt, ip, ortung });

  const gefunden = findeLink(speicher, m[2]);
  if (!gefunden || !gefunden.e.aktiv) return fehlerSeite(res, 404, 'Die Online-Buchung gibt es hier nicht (mehr). Bitte rufen Sie den Betrieb an.');
  const { b, e } = gefunden;
  const db = b.db;
  const firma = firmaVon(db, b);
  const leistungen = e.leistungen.filter((l) => l.aktiv);
  const schluessel = m[2];

  if (req.method === 'POST') {
    let f;
    try {
      f = await formularMitDatei(req);
    } catch (x) {
      if (!formularFehler(x)) throw x;
      return fehlerSeite(res, 413, 'Das Foto ist zu groß. Bitte ohne Foto oder mit einem kleineren noch einmal versuchen.');
    }
    const leistung = leistungen.find((l) => l.id === f.get('leistung'));
    const start = String(f.get('start') ?? '');
    if (!leistung || !START.test(start)) return fehlerSeite(res, 400, 'Diese Leistung ist nicht mehr buchbar.');
    const beimKunden = leistung.beimKunden !== false;
    const plz = beimKunden && PLZ.test(String(f.get('plz') ?? '')) ? String(f.get('plz')) : beimKunden ? '-' : '';
    const alt = { name: kurz(f.get('name'), 80), telefon: kurz(f.get('telefon'), 40), email: kurz(f.get('email'), 200).toLowerCase(), strasse: kurz(f.get('strasse'), 120), ort: kurz(f.get('ort'), 80), anliegen: kurz(f.get('anliegen'), 2000) };
    alt.adresse = beimKunden ? [alt.strasse, [PLZ.test(plz) ? plz : '', alt.ort].filter(Boolean).join(' ')].filter(Boolean).join(', ').slice(0, 200) : '';
    const nochmal = (status, text) => seite(res, status, rahmen(`${firma.name} – Termin buchen`, formularHtml(firma, e, leistung, start, markeMachen(geheim, leistung.id, start), text, alt, plz)));
    // Honeypot gefüllt oder Marke falsch/zu schnell: freundlich so tun, als wäre nichts — keine Buchung.
    if (kurz(f.get('webseite'), 200) || !markePruefen(geheim, f.get('marke'), leistung.id, start, mindestMs)) return nochmal(400, 'Bitte das Formular noch einmal absenden.');
    if (zuViel(ip)) return fehlerSeite(res, 429, 'Von hier kamen gerade viele Buchungen. Bitte später noch einmal oder telefonisch.');
    if (!alt.name) return nochmal(400, 'Bitte Ihren Namen eintragen.');
    if (!alt.telefon && !alt.email) return nochmal(400, 'Bitte Telefon oder E-Mail angeben, damit wir Sie erreichen.');
    if (beimKunden && (!alt.strasse || !alt.ort)) return nochmal(400, 'Bitte die Adresse angeben, wo wir hinkommen sollen.');
    if (alt.email && !emailOk(alt.email)) return nochmal(400, 'Die E-Mail-Adresse sieht nicht richtig aus.');
    if (f.get('einwilligung') !== '1') return nochmal(400, 'Bitte das Häkchen zur Einwilligung setzen.');
    const foto = f.datei?.daten?.length ? f.datei : null;
    if (foto && !(foto.typ in FOTO)) return nochmal(400, 'Bitte nur Fotos (JPG, PNG, WebP) anhängen.');
    if (foto && foto.daten.length > FOTO_MAX) return nochmal(413, 'Das Foto ist zu groß (höchstens 8 MB).');
    const offen = db.prepare("select count(*) as n from buchungen where status in ('anfrage', 'unbestaetigt')").get().n;
    if (offen >= OFFEN_MAX) return fehlerSeite(res, 503, 'Zurzeit sind sehr viele Anfragen offen. Bitte rufen Sie uns an.');

    // Noch frei? (Gleichzeitig zwei Kunden: die Prüfung und das Eintragen laufen ohne await dazwischen —
    // die Fahrzeiten von openrouteservice kommen deshalb vorher.)
    const kundeOrt = beimKunden ? ortZurPlz(plz) : null;
    const fahrtMin = await fahrtMessen(db, ortung, leistung, firma, kundeOrt, jetzt());
    const eingabe = eingabeFuer(db, leistung, firma, { jetzt: jetzt(), kundeOrt, fahrtMin });
    const frei = buchbar(eingabe, start);
    if (!frei.length) return seite(res, 409, rahmen(`${firma.name} – Termin buchen`, `${kopfHtml(firma, e)}<div class="fehler">Diese Zeit ist inzwischen vergeben. Bitte eine andere wählen.</div><div class="karte"><a href="?leistung=${encodeURIComponent(leistung.id)}${plzTeil(plz)}&ab=${start.slice(0, 10)}">Freie Zeiten ansehen</a></div>`));
    const person = personWaehlen(frei, eingabe.belegt, start.slice(0, 10));
    const mitBestaetigung = !!(e.postfach && post && alt.email && e.emailBestaetigen);
    const status = mitBestaetigung ? 'unbestaetigt' : e.modus === 'direkt' ? 'bestaetigt' : 'anfrage';
    const jetztWert = jetztIso();
    const z = {
      id: `bu_${randomBytes(6).toString('hex')}`,
      schluessel: `g${zufall(17).slice(0, 22)}`,
      leistung: leistung.id,
      leistung_name: leistung.name,
      start,
      dauer: leistung.dauerMin,
      puffer: leistung.pufferMin,
      person,
      status,
      name: alt.name,
      telefon: alt.telefon || null,
      email: alt.email || null,
      adresse: alt.adresse || null,
      anliegen: alt.anliegen || null,
      foto: foto?.daten ?? null,
      foto_typ: foto?.typ ?? null,
      code: mitBestaetigung ? zufall(18) : null,
      ablauf: mitBestaetigung ? new Date(Date.now() + BESTAETIGEN_MIN * 60000).toISOString() : null,
      termin: null,
      grund: null,
      erstellt: jetztWert,
      geaendert: jetztWert,
    };
    db.prepare(
      'insert into buchungen (id, schluessel, leistung, leistung_name, start, dauer, puffer, person, status, name, telefon, email, adresse, anliegen, foto, foto_typ, code, ablauf, termin, grund, erstellt, geaendert) values (@id, @schluessel, @leistung, @leistung_name, @start, @dauer, @puffer, @person, @status, @name, @telefon, @email, @adresse, @anliegen, @foto, @foto_typ, @code, @ablauf, @termin, @grund, @erstellt, @geaendert)',
    ).run(z);
    const link = `${basis}/gebucht/${z.schluessel}`;
    if (mitBestaetigung) void post(db, e.postfach, { an: z.email, ...kundenMail('bestaetigen', z, firma, `${link}?code=${z.code}`) }).catch(() => {});
    else nachEingang(speicher, db, e, z, firma, { push, post, link });
    res.writeHead(303, { location: `../gebucht/${z.schluessel}?ok=${status}`, ...KOPF });
    res.end();
    return true;
  }

  // GET: Leistungen → Zeiten → Formular
  if (!leistungen.length) return fehlerSeite(res, 404, 'Zurzeit sind keine Termine online buchbar. Bitte rufen Sie uns an.');
  const leistung = leistungen.length === 1 ? leistungen[0] : leistungen.find((l) => l.id === url.searchParams.get('leistung'));
  const titel = `${firma.name} – Termin buchen`;
  if (!leistung) {
    const liste = leistungen.map((l) => `<a class="leistung" href="${esc(schluessel)}?leistung=${encodeURIComponent(l.id)}"><span class="gross">${esc(l.name)}</span><br><small>${l.dauerMin} Minuten${l.beschreibung ? ` · ${esc(l.beschreibung)}` : ''}</small></a>`).join('');
    return seite(res, 200, rahmen(titel, `${kopfHtml(firma, e)}<div class="karte"><h2>Was dürfen wir für Sie tun?</h2>${liste}</div>`));
  }
  const jetztWert = jetzt();
  const zurueckLeistungen = leistungen.length > 1 ? `<p><a href="${esc(schluessel)}">← andere Leistung</a></p>` : '';
  // Beim Kunden: zuerst die Postleitzahl („-“ = ohne, etwa außerhalb Deutschlands).
  const beimKunden = leistung.beimKunden !== false;
  const plzRoh = String(url.searchParams.get('plz') ?? '').trim();
  if (beimKunden && plzRoh !== '-' && !PLZ.test(plzRoh)) {
    const fehler = plzRoh ? 'Bitte eine Postleitzahl mit fünf Ziffern eingeben.' : null;
    return seite(res, fehler ? 400 : 200, rahmen(titel, plzHtml(firma, e, leistung, { fehler, wert: plzRoh.slice(0, 5), zurueck: zurueckLeistungen })));
  }
  const plz = beimKunden ? plzRoh : '';
  const kundeOrt = beimKunden ? ortZurPlz(plz) : null;
  const fahrtMin = await fahrtMessen(db, ortung, leistung, firma, kundeOrt, jetztWert);
  const eingabe = eingabeFuer(db, leistung, firma, { jetzt: jetztWert, kundeOrt, fahrtMin });
  const start = startLang(url.searchParams.get('start'));
  const zuLeistung = `${esc(schluessel)}?leistung=${encodeURIComponent(leistung.id)}${plzTeil(plz)}`;
  if (start) {
    const frei = buchbar(eingabe, start);
    if (!frei.length) return seite(res, 409, rahmen(titel, `${kopfHtml(firma, e)}<div class="fehler">Diese Zeit ist nicht (mehr) frei.</div><div class="karte"><a href="${zuLeistung}&ab=${start.slice(0, 10)}">Freie Zeiten ansehen</a></div>`));
    return seite(res, 200, rahmen(titel, formularHtml(firma, e, leistung, start, markeMachen(geheim, leistung.id, start), null, {}, plz)));
  }
  const ab = TAG.test(url.searchParams.get('ab') ?? '') ? url.searchParams.get('ab') : null;
  const tage = freieZeiten({ ...eingabe, ab, tage: 7 });
  const heute = jetztWert.slice(0, 10);
  const liste = tageHtml(tage, { zeitHref: (s) => `${zuLeistung}&start=${s}`, blaettern: (x) => (x ? `${zuLeistung}&ab=${x}` : zuLeistung), ab, heute, letzter: plusTage(heute, leistung.fensterTage) });
  const ortZeile = beimKunden ? `<p class="grau"><small>${PLZ.test(plz) ? `Für PLZ ${esc(plz)} · ` : ''}<a href="${esc(schluessel)}?leistung=${encodeURIComponent(leistung.id)}">${PLZ.test(plz) ? 'ändern' : 'Postleitzahl angeben'}</a></small></p>` : '';
  return seite(res, 200, rahmen(titel, `${kopfHtml(firma, e)}<div class="karte"><h2>${esc(leistung.name)}</h2><p class="grau">${leistung.dauerMin} Minuten${leistung.beschreibung ? ` · ${esc(leistung.beschreibung)}` : ''}</p>${zurueckLeistungen}${ortZeile}${liste}</div>`));
}

/** Nach Eingang (direkt oder nach Mailbestätigung): Termin eintragen bzw. Anfrage melden, Mail an den Kunden. */
function nachEingang(speicher, db, e, z, firma, { push, post, link }) {
  const wann = wannText(z.start, z.dauer);
  if (z.status === 'bestaetigt') {
    const termin = terminSchreiben(speicher, db, z);
    db.prepare('update buchungen set termin = ? where id = ?').run(termin, z.id);
    pushAnBetrieb(db, push, z.person, 'Neuer Termin online gebucht', `${z.name}: ${z.leistung_name}, ${wann}`);
  } else pushAnBetrieb(db, push, z.person, 'Neue Terminanfrage', `${z.name}: ${z.leistung_name}, ${wann} – bitte bestätigen`);
  if (post && e.postfach && z.email) void post(db, e.postfach, { an: z.email, ...kundenMail(z.status === 'bestaetigt' ? 'bestaetigt' : 'anfrage', z, firma, link) }).catch(() => {});
}

async function eigeneBuchung(speicher, req, res, schluessel, url, { push, post, basis, geheim, mindestMs, jetzt, ip, ortung }) {
  const g = findeEigene(speicher, schluessel);
  if (!g) return fehlerSeite(res, 404, 'Diese Buchung gibt es nicht (mehr).');
  const { b, e } = g;
  let z = g.z;
  const db = b.db;
  const firma = firmaVon(db, b);
  const titel = `${firma.name} – Ihr Termin`;
  const link = `${basis}/gebucht/${schluessel}`;
  const leistung = e.leistungen.find((l) => l.id === z.leistung);
  const meldungen = { anfrage: 'Vielen Dank! Ihre Anfrage ist angekommen.', bestaetigt: 'Vielen Dank! Ihr Termin ist gebucht.', unbestaetigt: 'Fast geschafft: Bitte bestätigen Sie die Buchung über den Link in Ihrer E-Mail.', abgesagt: 'Ihr Termin ist abgesagt.', verschoben: 'Ihr Termin ist verschoben.' };
  const zeigen = (status, extra = {}) => seite(res, status, rahmen(titel, eigeneHtml(firma, e, z, { meldung: meldungen[url.searchParams.get('ok') ?? ''], code: url.searchParams.get('code'), ...extra })));
  const weiter = (ok) => {
    res.writeHead(303, { location: `${schluessel}?ok=${ok}`, ...KOPF });
    res.end();
    return true;
  };
  const frist = minuten(z.start) - (leistung?.vorlaufStd ?? 24) * 60;
  const aenderbar = (z.status === 'anfrage' || z.status === 'bestaetigt') && minuten(jetzt()) <= frist;

  if (req.method === 'POST') {
    if (zuViel(`g|${ip}`, 10, 40)) return fehlerSeite(res, 429, 'Zu viele Versuche. Bitte später noch einmal.');
    let f;
    try {
      f = await formularMitDatei(req);
    } catch (x) {
      if (!formularFehler(x)) throw x;
      return fehlerSeite(res, 413, 'Zu groß.');
    }
    const aktion = f.get('aktion');
    if (aktion === 'bestaetigen') {
      if (z.status !== 'unbestaetigt' || !z.code || f.get('code') !== z.code) return zeigen(400, { fehler: 'Dieser Bestätigungslink gilt nicht (mehr).' });
      if (z.ablauf && z.ablauf < jetztIso()) return zeigen(400, { fehler: 'Die Zeit zum Bestätigen ist abgelaufen. Bitte buchen Sie noch einmal.' });
      const status = e.modus === 'direkt' ? 'bestaetigt' : 'anfrage';
      db.prepare('update buchungen set status = ?, code = null, ablauf = null, geaendert = ? where id = ?').run(status, jetztIso(), z.id);
      z = { ...z, status };
      nachEingang(speicher, db, e, z, firma, { push, post, link });
      return weiter(status);
    }
    if (!aenderbar) return zeigen(400, { fehler: 'Online ändern geht jetzt nicht mehr. Bitte rufen Sie uns an.' });
    if (aktion === 'absagen') {
      terminEntfernen(speicher, db, z);
      db.prepare("update buchungen set status = 'abgesagt', geaendert = ? where id = ?").run(jetztIso(), z.id);
      pushAnBetrieb(db, push, z.person, 'Termin vom Kunden abgesagt', `${z.name}: ${z.leistung_name}, ${wannText(z.start, z.dauer)}`);
      if (post && e.postfach && z.email) void post(db, e.postfach, { an: z.email, ...kundenMail('abgesagt', z, firma, link) }).catch(() => {});
      return weiter('abgesagt');
    }
    if (aktion === 'verschieben') {
      const start = String(f.get('start') ?? '');
      if (!leistung || !leistung.aktiv || !START.test(start) || !markePruefen(geheim, f.get('marke'), leistung.id, start, 0)) return zeigen(400, { fehler: 'Bitte die neue Zeit noch einmal wählen.' });
      const kundeOrt = leistung.beimKunden !== false ? ortZurAdresse(z.adresse) : null;
      const fahrtMin = await fahrtMessen(db, ortung, leistung, firma, kundeOrt, jetzt());
      const eingabe = eingabeFuer(db, leistung, firma, { jetzt: jetzt(), ohne: z, kundeOrt, fahrtMin });
      const frei = buchbar(eingabe, start);
      if (!frei.length) return zeigen(409, { fehler: 'Diese Zeit ist inzwischen vergeben. Bitte eine andere wählen.' });
      const person = frei.includes(z.person) ? z.person : personWaehlen(frei, eingabe.belegt, start.slice(0, 10));
      // Bestätigt + Anfrage-Betrieb: neue Zeit muss wieder bestätigt werden; der alte Termin geht.
      const status = e.modus === 'direkt' ? z.status : 'anfrage';
      if (status !== 'bestaetigt') terminEntfernen(speicher, db, z);
      db.prepare('update buchungen set start = ?, dauer = ?, person = ?, status = ?, termin = ?, geaendert = ? where id = ?').run(start, leistung.dauerMin, person, status, status === 'bestaetigt' ? z.termin : null, jetztIso(), z.id);
      const neu = { ...z, start, dauer: leistung.dauerMin, person, status, termin: status === 'bestaetigt' ? z.termin : null };
      if (status === 'bestaetigt') db.prepare('update buchungen set termin = ? where id = ?').run(terminSchreiben(speicher, db, neu), z.id);
      pushAnBetrieb(db, push, person, status === 'bestaetigt' ? 'Termin vom Kunden verschoben' : 'Terminanfrage verschoben', `${z.name}: ${z.leistung_name}, jetzt ${wannText(start, neu.dauer)}`);
      if (post && e.postfach && z.email) void post(db, e.postfach, { an: z.email, ...kundenMail(status === 'bestaetigt' ? 'verschoben' : 'anfrage', neu, firma, link) }).catch(() => {});
      return weiter('verschoben');
    }
    return zeigen(400, { fehler: 'Unbekannte Aktion.' });
  }

  // Verschieben: freie Zeiten der Leistung (ohne die eigene Buchung), dann Bestätigen per Formular.
  if (url.searchParams.get('verschieben') === '1' && aenderbar && leistung?.aktiv) {
    const jetztWert = jetzt();
    const kundeOrt = leistung.beimKunden !== false ? ortZurAdresse(z.adresse) : null;
    const fahrtMin = await fahrtMessen(db, ortung, leistung, firma, kundeOrt, jetztWert);
    const eingabe = eingabeFuer(db, leistung, firma, { jetzt: jetztWert, ohne: z, kundeOrt, fahrtMin });
    const start = startLang(url.searchParams.get('start'));
    const basisLink = `${esc(schluessel)}?verschieben=1`;
    if (start) {
      if (!buchbar(eingabe, start).length) return zeigen(409, { fehler: 'Diese Zeit ist nicht (mehr) frei.', verschieben: true });
      return seite(res, 200, rahmen(titel, `${eigeneHtml(firma, e, z, { verschieben: true })}<div class="karte"><h2>Neue Zeit</h2><p class="gross">${esc(wannText(start, leistung.dauerMin))}</p><form method="post"><input type="hidden" name="aktion" value="verschieben"><input type="hidden" name="start" value="${esc(start)}"><input type="hidden" name="marke" value="${esc(markeMachen(geheim, leistung.id, start))}"><button>Auf diese Zeit verschieben</button></form><p><a href="${basisLink}&ab=${start.slice(0, 10)}">andere Zeit wählen</a></p></div>`));
    }
    const ab = TAG.test(url.searchParams.get('ab') ?? '') ? url.searchParams.get('ab') : null;
    const heute = jetztWert.slice(0, 10);
    const liste = tageHtml(freieZeiten({ ...eingabe, ab, tage: 7 }), { zeitHref: (s) => `${basisLink}&start=${s}`, blaettern: (x) => (x ? `${basisLink}&ab=${x}` : basisLink), ab, heute, letzter: plusTage(heute, leistung.fensterTage) });
    return seite(res, 200, rahmen(titel, `${eigeneHtml(firma, e, z, { verschieben: true })}<div class="karte"><h2>Neue Zeit wählen</h2>${liste}<p><a href="${esc(schluessel)}">Abbrechen</a></p></div>`));
  }
  return zeigen(200);
}
