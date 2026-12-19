import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';

import { erstelleDienst } from '../dienst.mjs';
import { pythonHelfer } from '../mail.mjs';
import { oeffneSpeicher } from '../speicher.mjs';

let server;
let basis;
let speicher;
let betrieb;
const auftraege = [];
let antwortVon = () => ({ ok: true });

before(async () => {
  speicher = oeffneSpeicher(':memory:');
  betrieb = speicher.betriebAnlegen('Muster GmbH');
  const helfer = async (a) => (auftraege.push(a), antwortVon(a));
  server = erstelleDienst(speicher, { zeitgeber: false, senden: () => {}, push: async () => {}, mailHelfer: helfer, netzPruefen: async () => {} });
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
  return { status: r.status, daten: await r.json() };
}
async function geraet(name, rolle) {
  const { code } = speicher.einladen(betrieb, name, rolle);
  return (await rufe('/anmelden', { body: { code, geraet: `Handy ${name}` } })).daten;
}

const KONTO = { name: 'Anna Muster', adresse: 'anna@muster.de', imapHost: 'imap.muster.de', imapPort: 993, smtpHost: 'smtp.muster.de', smtpPort: 465, passwort: 'geheim123' };

test('Postfach je Mitarbeiter: einrichten, Passwort nie zurück, anderer sieht es nicht', async () => {
  const a = await geraet('Anna', 'mitarbeiter');
  const b = await geraet('Bernd', 'mitarbeiter');
  assert.deepEqual((await rufe('/mail/konto', { token: a.token })).daten, { eingerichtet: false });

  antwortVon = () => ({ ok: true, ordner: [{ pfad: 'INBOX', name: 'Posteingang', rolle: 'eingang' }] });
  let r = await rufe('/mail/konto', { token: a.token, body: KONTO });
  assert.equal(r.status, 200, JSON.stringify(r.daten));
  assert.equal(r.daten.eingerichtet, true);
  assert.equal(r.daten.passwort, undefined);
  assert.equal(r.daten.benutzer, 'anna@muster.de');
  assert.equal(auftraege.at(-1).aktion, 'pruefen');
  assert.equal(auftraege.at(-1).konto.passwort, 'geheim123');

  r = await rufe('/mail/konto', { token: a.token });
  assert.equal(r.daten.adresse, 'anna@muster.de');
  assert.equal(r.daten.passwort, undefined);
  assert.equal((await rufe('/mail/konto', { token: b.token })).daten.eingerichtet, false);
  assert.equal((await rufe('/mail/liste', { token: b.token })).status, 409);

  // Ändern ohne Passwort behält das alte.
  await rufe('/mail/konto', { token: a.token, body: { ...KONTO, passwort: '', name: 'Anna M.' } });
  assert.equal(auftraege.at(-1).konto.passwort, 'geheim123');
  assert.equal((await rufe('/mail/konto', { token: a.token })).daten.name, 'Anna M.');

  // Liste, Senden: der Helfer bekommt die Zugangsdaten, die App nur das Ergebnis.
  antwortVon = (x) => (x.aktion === 'liste' ? { ok: true, gesamt: 1, mails: [{ uid: 7, betreff: 'Hallo' }] } : { ok: true, messageId: '<1@muster.de>' });
  r = await rufe('/mail/liste?ordner=INBOX', { token: a.token });
  assert.equal(r.daten.mails[0].betreff, 'Hallo');
  assert.equal(auftraege.at(-1).suche, undefined, 'ohne Suche kein Suchwort');

  // Suchen und Verschieben: Suchwort gekürzt an den Helfer, Zielordner Pflicht.
  await rufe(`/mail/liste?ordner=INBOX&suche=${encodeURIComponent('  Müller ')}`, { token: a.token });
  assert.equal(auftraege.at(-1).suche, 'Müller');
  antwortVon = () => ({ ok: true });
  r = await rufe('/mail/verschieben', { token: a.token, body: { ordner: 'INBOX', uid: 7, ziel: 'Archiv/2026' } });
  assert.equal(r.status, 200, JSON.stringify(r.daten));
  assert.deepEqual([auftraege.at(-1).aktion, auftraege.at(-1).ordner, auftraege.at(-1).uid, auftraege.at(-1).ziel], ['verschieben', 'INBOX', 7, 'Archiv/2026']);
  assert.equal((await rufe('/mail/verschieben', { token: a.token, body: { ordner: 'INBOX', ziel: 'Archiv' } })).status, 400);
  antwortVon = (x) => (x.aktion === 'liste' ? { ok: true, gesamt: 1, mails: [{ uid: 7, betreff: 'Hallo' }] } : { ok: true, messageId: '<1@muster.de>' });

  // Anhänge bis 25 MB (Base64 gut 33 Mio. Zeichen) kommen durch, mehr nicht.
  const anhang = (zeichen) => ({ an: 'kunde@example.org', betreff: 'Pläne', text: 'Anbei', anhaenge: [{ name: 'plan.pdf', typ: 'application/pdf', daten: 'A'.repeat(zeichen) }] });
  r = await rufe('/mail/senden', { token: a.token, body: anhang(34_000_000) });
  assert.equal(r.status, 200, JSON.stringify(r.daten));
  assert.equal(auftraege.at(-1).anhaenge[0].daten.length, 34_000_000);
  r = await rufe('/mail/senden', { token: a.token, body: anhang(36_000_000) });
  assert.equal(r.status, 413);

  r = await rufe('/mail/senden', { token: a.token, body: { an: 'kunde@example.org; zwei@example.org', betreff: 'Angebot', text: 'Guten Tag' } });
  assert.equal(r.status, 200, JSON.stringify(r.daten));
  assert.deepEqual(auftraege.at(-1).an, ['kunde@example.org', 'zwei@example.org']);
  assert.equal(auftraege.at(-1).html, undefined, 'ohne HTML nur Text');
  assert.equal(auftraege.at(-1).lesebestaetigung, undefined, 'ohne Bitte keine Lesebestätigung');

  // Lesebestätigung: nur ein echtes true geht an den Helfer (er setzt Disposition-Notification-To).
  await rufe('/mail/senden', { token: a.token, body: { an: 'kunde@example.org', betreff: 'Angebot', text: 'Guten Tag', lesebestaetigung: true } });
  assert.equal(auftraege.at(-1).lesebestaetigung, true);
  await rufe('/mail/senden', { token: a.token, body: { an: 'kunde@example.org', betreff: 'Angebot', text: 'Guten Tag', lesebestaetigung: 'ja' } });
  assert.equal(auftraege.at(-1).lesebestaetigung, undefined);

  // Gestaltete Mail: HTML und Logo gehen an den Helfer; nur Bilder, Content-ID bereinigt.
  r = await rufe('/mail/senden', {
    token: a.token,
    body: {
      an: 'kunde@example.org',
      betreff: 'Rechnung',
      text: 'Guten Tag',
      html: '<p>Guten Tag</p><img src="cid:logo@montix">',
      eingebettet: [
        { cid: 'logo@montix>\r\nX-Evil: 1', typ: 'image/png', daten: 'iVBORw0KGgo=' },
        { cid: 'skript', typ: 'text/javascript', daten: 'YWxlcnQoMSk=' },
      ],
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.daten));
  assert.match(auftraege.at(-1).html, /cid:logo@montix/);
  assert.deepEqual(auftraege.at(-1).eingebettet, [{ cid: 'logo@montixX-Evil1', typ: 'image/png', daten: 'iVBORw0KGgo=' }]);

  // Ablehnung durch den Mailserver kommt als Meldung an.
  antwortVon = () => ({ ok: false, fehler: 'Anmeldung am Posteingangsserver abgelehnt' });
  r = await rufe('/mail/liste', { token: a.token });
  assert.equal(r.status, 502);
  assert.match(r.daten.fehler, /abgelehnt/);

  await rufe('/mail/konto/loeschen', { token: a.token, body: {} });
  assert.equal((await rufe('/mail/konto', { token: a.token })).daten.eingerichtet, false);
});

test('Eingaben: nur Mail-Ports, gültige Adressen, Passwort nötig', async () => {
  const a = await geraet('Clara', 'mitarbeiter');
  antwortVon = () => ({ ok: true, ordner: [] });
  assert.equal((await rufe('/mail/konto', { token: a.token, body: { ...KONTO, imapPort: 8790 } })).status, 400);
  assert.equal((await rufe('/mail/konto', { token: a.token, body: { ...KONTO, imapHost: '127.0.0.1:22' } })).status, 400);
  assert.equal((await rufe('/mail/konto', { token: a.token, body: { ...KONTO, passwort: '' } })).status, 400);
  assert.equal((await rufe('/mail/konto', { token: a.token, body: { ...KONTO, adresse: 'kein-at' } })).status, 400);
  await rufe('/mail/konto', { token: a.token, body: KONTO });
  assert.equal((await rufe('/mail/senden', { token: a.token, body: { an: 'quatsch', text: 'x' } })).status, 400);
  assert.equal((await rufe('/mail/senden', { token: a.token, body: { an: [], text: 'x' } })).status, 400);
});

const python = ['python3', 'python'].find((p) => spawnSync(p, ['--version']).status === 0);
test('mail-helfer.py: Syntax und saubere Fehlermeldung ohne Server', { skip: !python }, async () => {
  const r = await pythonHelfer({ aktion: 'ordner', konto: { imapHost: 'imap.ungueltig.invalid', imapPort: 993, benutzer: 'x', passwort: 'y' } }, { python });
  assert.equal(r.ok, false);
  assert.match(r.fehler, /nicht erreichbar/);
});

test('Mitteilung bei neuer Mail: erst Stand merken, dann Absender und Betreff; aus, ohne Gerät, Fehlerpause', async () => {
  const sp = oeffneSpeicher(':memory:');
  const bt = sp.betriebAnlegen('Melde GmbH');
  const gepusht = [];
  const auftr = [];
  let neu = () => ({ ok: true, uidnext: 10, gueltig: 1, mails: [], anzahl: 0 });
  const helfer = async (a) => (auftr.push(a), a.aktion === 'neu' ? neu(a) : { ok: true, ordner: [] });
  const srv = erstelleDienst(sp, { zeitgeber: false, senden: () => {}, push: async (n) => void gepusht.push(...n), mailHelfer: helfer, netzPruefen: async () => {} });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const ruf = async (pfad, token, body) => {
    const r = await fetch(b + pfad, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, daten: await r.json() };
  };
  const anmelden = async (name) => {
    const { code } = sp.einladen(bt, name, 'mitarbeiter');
    const r = await fetch(`${b}/anmelden`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, geraet: `Handy ${name}` }) });
    return (await r.json()).token;
  };
  try {
    const dora = await anmelden('Dora');
    const emil = await anmelden('Emil');
    await ruf('/mail/konto', dora, { ...KONTO, adresse: 'dora@muster.de' });
    await ruf('/mail/konto', emil, { ...KONTO, adresse: 'emil@muster.de' });
    assert.equal((await ruf('/push/token', dora, { token: 'ExponentPushToken[dora1234567]', plattform: 'android' })).status, 200);
    assert.equal((await ruf('/mail/konto', dora)).daten.meldungen, true, 'Vorgabe: an');
    const neuAuftraege = () => auftr.filter((a) => a.aktion === 'neu');

    // Erster Lauf: nur den Stand merken. Emil hat kein Gerät mit Push — sein Postfach wird nicht gefragt.
    await srv.mailMelden();
    assert.equal(neuAuftraege().length, 1);
    assert.equal(neuAuftraege()[0].konto.adresse, 'dora@muster.de');
    assert.equal(neuAuftraege()[0].seit, null);
    assert.equal(gepusht.length, 0, 'nichts Altes melden');

    // Eine neue Mail: Absender als Titel, Betreff als Text, Kanal „mail“, Antippen öffnet die Mails.
    neu = () => ({ ok: true, uidnext: 11, gueltig: 1, anzahl: 1, mails: [{ uid: 10, von: 'Kunde Albrecht', betreff: 'Termin morgen?' }] });
    await srv.mailMelden();
    assert.equal(neuAuftraege().at(-1).seit, 10);
    assert.equal(neuAuftraege().at(-1).gueltig, 1);
    assert.deepEqual(
      gepusht.map((n) => [n.to, n.title, n.body, n.data.url, n.channelId]),
      [['ExponentPushToken[dora1234567]', 'Kunde Albrecht', 'Termin morgen?', '/mail', 'mail']],
    );
    assert.equal(neuAuftraege().at(-1).konto.passwort, 'geheim123', 'Zugangsdaten nur an den Helfer');

    // Mehrere: Zahl im Titel, die neuesten zuerst.
    neu = () => ({ ok: true, uidnext: 14, gueltig: 1, anzahl: 3, mails: [{ uid: 11, von: 'A', betreff: 'eins' }, { uid: 12, von: 'B', betreff: 'zwei' }, { uid: 13, von: 'C', betreff: '' }] });
    await srv.mailMelden();
    assert.equal(neuAuftraege().at(-1).seit, 11);
    assert.equal(gepusht.at(-1).title, '3 neue E-Mails');
    assert.equal(gepusht.at(-1).body, 'C: (ohne Betreff)\nB: zwei\nA: eins');

    // Postfach neu aufgebaut (andere UIDVALIDITY): nur Stand, keine Meldung.
    const vorher = gepusht.length;
    neu = () => ({ ok: true, uidnext: 3, gueltig: 2, anzahl: 2, mails: [{ uid: 1, von: 'X', betreff: 'alt' }] });
    await srv.mailMelden();
    assert.equal(gepusht.length, vorher);

    // Ausgeschaltet: nicht mehr fragen.
    assert.equal((await ruf('/mail/meldungen', dora, { an: false })).daten.meldungen, false);
    assert.equal((await ruf('/mail/konto', dora)).daten.meldungen, false);
    const zahl = neuAuftraege().length;
    await srv.mailMelden();
    assert.equal(neuAuftraege().length, zahl);

    // Wieder an, Anmeldung scheitert: Pause bis zum nächsten Versuch.
    await ruf('/mail/meldungen', dora, { an: true });
    neu = () => ({ ok: false, fehler: 'Anmeldung abgelehnt' });
    await srv.mailMelden();
    await srv.mailMelden();
    assert.equal(neuAuftraege().length, zahl + 1, 'nach einem Fehler wartet der nächste Versuch');

    // Postfach entfernt: kein Stand mehr, nichts zu fragen.
    await ruf('/mail/konto/loeschen', dora, {});
    await srv.mailMelden();
    assert.equal(neuAuftraege().length, zahl + 1);
  } finally {
    srv.close();
  }
});
