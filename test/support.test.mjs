import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { erstelleDienst } from '../dienst.mjs';
import { oeffneSpeicher, SUPPORT_ID } from '../speicher.mjs';

test('Support-Zugang: Freigabe durch den Verwalter, befristet, sichtbar, beendbar', async () => {
  const ordner = mkdtempSync(join(tmpdir(), 'support-'));
  const sp = oeffneSpeicher(ordner);
  const mails = [];
  const srv = erstelleDienst(sp, { zeitgeber: false, vertragPflicht: true, senden: (an, m) => mails.push({ an, ...m }), push: async () => {}, postfachUmgebung: {}, aboUmgebung: {} });
  await new Promise((ok) => srv.listen(0, ok));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rufe = async (pfad, body, token) => {
    const r = await fetch(`${b}${pfad}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, d: await r.json() };
  };
  try {
    const betrieb = sp.betriebAnlegen('Muster GmbH');
    const chefin = sp.anmelden(sp.einladen(betrieb, 'Erika', 'verwalter').code, 'Handy').token;
    const kollege = sp.anmelden(sp.einladen(betrieb, 'Max', 'mitarbeiter').code, 'Handy').token;

    // Ohne Freigabe gibt es keinen Code.
    assert.throws(() => sp.supportEinladen(betrieb), /Keine laufende Freigabe/);
    assert.deepEqual((await rufe('/support', undefined, chefin)).d, { freigabe: null });
    assert.equal((await rufe('/support', { aktion: 'freigeben' }, kollege)).status, 403, 'nur Verwalter');

    // Freigeben: 24 Stunden, Mail an den Support mit Anliegen und Befehl.
    const f = await rufe('/support', { aktion: 'freigeben', anliegen: 'Firmenname ändern' }, chefin);
    assert.equal(f.status, 200, JSON.stringify(f.d));
    const stunden = (Date.parse(f.d.freigabe.bis) - Date.now()) / 3600000;
    assert.ok(stunden > 23.9 && stunden <= 24, `${stunden} Stunden`);
    assert.equal(f.d.freigabe.vonName, 'Erika');
    await new Promise((ok) => setTimeout(ok, 20));
    assert.equal(mails.length, 1);
    assert.match(mails[0].text, /Firmenname ändern/);
    assert.match(mails[0].text, new RegExp(`verwalten\\.mjs support ${betrieb}`));

    // Code einlösen: Konto „Montix Support“, Verwalter, sichtbar in der Liste.
    const e = sp.supportEinladen(betrieb);
    assert.equal(e.gueltigBis, f.d.freigabe.bis, 'Code gilt nur bis zum Ende der Freigabe');
    const support = sp.anmelden(e.code, 'Browser');
    assert.equal(support.mitarbeiter.id, SUPPORT_ID);
    assert.equal(support.mitarbeiter.name, 'Montix Support');
    assert.equal(support.mitarbeiter.rolle, 'verwalter');
    const liste = (await rufe('/mitarbeiter', undefined, chefin)).d;
    assert.ok(liste.some((m) => m.id === SUPPORT_ID && m.aktiv && m.geraete.length === 1));

    // Der Support darf Profile bearbeiten, aber nicht kaufen, löschen, Verträge schließen oder sich verlängern.
    assert.equal((await rufe('/mitarbeiter', undefined, support.token)).status, 200);
    for (const [pfad, body] of [
      ['/support', { aktion: 'freigeben' }],
      ['/konto/loeschen', { art: 'betrieb', bestaetigung: 'Muster GmbH' }],
      ['/vertrag', { fassung: 'x' }],
      ['/kauf/pruefen', { store: 'play', token: 'x' }],
    ])
      assert.equal((await rufe(pfad, body, support.token)).status, 403, pfad);

    // Eine Einladung mit dem Namen „Montix Support“ trifft das Support-Konto nicht.
    const falsch = sp.einladen(betrieb, 'Montix Support', 'mitarbeiter');
    assert.notEqual(falsch.mitarbeiter, SUPPORT_ID);

    // Der Verwalter beendet: Gerät abgemeldet, Konto gesperrt, Code ungültig.
    const zweiter = sp.supportEinladen(betrieb).code;
    assert.deepEqual((await rufe('/support', { aktion: 'beenden' }, chefin)).d, { freigabe: null });
    assert.equal((await rufe('/ich', undefined, support.token)).status, 401);
    assert.equal(sp.anmelden(zweiter, 'Browser'), null);

    // Ablauf: nach 24 Stunden gilt das Support-Gerät nicht mehr, auch ohne Aufräumen.
    await rufe('/support', { aktion: 'freigeben' }, chefin);
    const neu = sp.anmelden(sp.supportEinladen(betrieb).code, 'Browser').token;
    assert.equal((await rufe('/ich', undefined, neu)).status, 200);
    const spaeter = new Date(Date.now() + 25 * 3600000).toISOString();
    assert.equal(sp.supportStand(betrieb, spaeter), null);
    sp.supportAufraeumen(spaeter);
    assert.equal((await rufe('/ich', undefined, neu)).status, 401);
    assert.equal((await rufe('/support', undefined, chefin)).d.freigabe, null);
  } finally {
    srv.close();
  }
});

test('Support-Zugang gibt es nur auf dem zentralen Server', async () => {
  const sp = oeffneSpeicher(mkdtempSync(join(tmpdir(), 'support-eigen-')));
  const srv = erstelleDienst(sp, { zeitgeber: false, vertragPflicht: false, senden: () => {}, push: async () => {}, postfachUmgebung: {}, aboUmgebung: {} });
  await new Promise((ok) => srv.listen(0, ok));
  try {
    const betrieb = sp.betriebAnlegen('Eigen GmbH');
    const token = sp.anmelden(sp.einladen(betrieb, 'Erika', 'verwalter').code, 'Handy').token;
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/support`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(r.status, 404);
  } finally {
    srv.close();
  }
});
