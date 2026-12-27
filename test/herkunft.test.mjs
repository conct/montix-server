// Abwehr der Muster aus dem Angriff auf CHOOZY (Dezember 2026): echte Herkunft, Bremsen, Angriffsmuster, SSRF, MX.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { erstelleDienst } from '../dienst.mjs';
import { angriffsmuster, herkunft, kannPostEmpfangen, netz, oeffentlich } from '../herkunft.mjs';
import { oeffneSpeicher } from '../speicher.mjs';

test('Herkunft: letzter X-Forwarded-For-Eintrag zählt, nicht der vom Aufrufer vorangestellte', () => {
  assert.equal(herkunft({ headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' }, socket: { remoteAddress: '127.0.0.1' } }), '203.0.113.9');
  // Direkt aus dem Internet: der Kopf zählt gar nicht.
  assert.equal(herkunft({ headers: { 'x-forwarded-for': '1.2.3.4' }, socket: { remoteAddress: '198.51.100.7' } }), '198.51.100.7');
  assert.equal(herkunft({ headers: {}, socket: { remoteAddress: '::ffff:198.51.100.7' } }), '198.51.100.7');
  assert.equal(netz('2a09:bac5:1:2:aaaa:bbbb:cccc:dddd'), '2a09:bac5:1:2::/64');
  assert.equal(netz('2a09:bac5::1'), '2a09:bac5:0:0::/64');
  assert.equal(netz('203.0.113.9'), '203.0.113.9');
});

test('Angriffsmuster in Pfad und Query werden erkannt, normale Anfragen nicht', () => {
  for (const u of ['/karte/../../etc/passwd', '/x?a=%2e%2e%2fetc%2fpasswd', '/x?q=${jndi:ldap://a}', '/adresse?q=%3Cscript%3E', "/x?id=1 union select 1", '/x?url=https://abc.webhook.site/', '/x?u=a.oast.fun', '/x?f%00=1', '/anmelden?code[$ne]=1'])
    assert.ok(angriffsmuster(u), u);
  for (const u of ['/adresse?q=Hauptstr%2012%20Dresden', '/karte/karte.pmtiles', '/abgleich?seit=12', '/buchen/abc-DEF_1', '/adresse?q=M%C3%BCnchen'])
    assert.equal(angriffsmuster(u), null, u);
});

test('oeffentlich: lokale und private Ziele werden abgelehnt, Internet-Adressen nicht', async () => {
  for (const h of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '169.254.169.254', '::1', 'fd00::1', 'localhost', 'x.localhost', '100.65.28.2'])
    await assert.rejects(oeffentlich(h, { umgebung: {} }), /nicht im Internet/, h);
  await assert.rejects(oeffentlich('heimlich.example', { umgebung: {}, suchen: async () => [{ address: '127.0.0.1' }] }), /nicht im Internet/);
  await oeffentlich('imap.example', { umgebung: {}, suchen: async () => [{ address: '93.184.216.34' }] });
  await oeffentlich('127.0.0.1', { umgebung: { MONTIX_NETZ_INTERN: 'an' } });
});

test('kannPostEmpfangen: kein MX, Null-MX und unbekannte Domain nein; DNS-Ausfall und Wartezeit ja', async () => {
  const fehler = (code) => async () => { throw Object.assign(new Error(code), { code }); };
  assert.equal(await kannPostEmpfangen('a@gut.de', { mx: async () => [{ exchange: 'mx.gut.de', priority: 10 }] }), true);
  assert.equal(await kannPostEmpfangen('a@null.de', { mx: async () => [{ exchange: '', priority: 0 }] }), false);
  assert.equal(await kannPostEmpfangen('a@i949lab.dev', { mx: fehler('ENOTFOUND') }), false);
  assert.equal(await kannPostEmpfangen('a@ohne.de', { mx: fehler('ENODATA') }), false);
  assert.equal(await kannPostEmpfangen('a@x.de', { mx: fehler('ETIMEOUT') }), true);
  assert.equal(await kannPostEmpfangen('a@x.de', { mx: () => new Promise(() => {}), wartezeit: 20 }), true);
});

test('Dienst: Muster abgelehnt, Bremse nicht per X-Forwarded-For umgehbar, Kontenbremse, MX beim Testbetrieb, SSRF bei Partner und Mail', async () => {
  const sp = oeffneSpeicher(mkdtempSync(join(tmpdir(), 'herkunft-')));
  const warnungen = [];
  const warn = console.warn;
  console.warn = (...a) => warnungen.push(a.join(' '));
  const srv = erstelleDienst(sp, {
    zeitgeber: false, vertragPflicht: true, senden: () => {}, push: async () => {}, postfachUmgebung: {},
    privatJeTag: 2, kontenJeStunde: 4, fehlerJeStunde: 2,
    postPruefen: async (m) => !m.endsWith('@i949lab.dev'),
    netzPruefen: (h) => oeffentlich(h, { umgebung: {}, suchen: async () => [{ address: '93.184.216.34' }] }),
  });
  await new Promise((ok) => srv.listen(0, ok));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const post = (pfad, body, kopf = {}) => fetch(`${b}${pfad}`, { method: 'POST', headers: { 'content-type': 'application/json', ...kopf }, body: JSON.stringify(body) });
  try {
    const r = await fetch(`${b}/karte/..%2f..%2fetc%2fpasswd`);
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { fehler: 'Anfrage abgelehnt' });
    assert.ok(warnungen.some((w) => w.startsWith('Angriffsmuster abgelehnt: ')));

    // Typverwechslung: Objekte statt Text werden abgewiesen.
    assert.equal((await post('/anmelden', { code: { $ne: 1 }, geraet: 'x' })).status, 400);
    assert.equal((await post('/privat', { name: 'A', geraet: { a: 1 } })).status, 400);

    // Wechselnde vorangestellte X-Forwarded-For-Einträge ändern nichts: der Proxy hängt die echte Adresse an.
    assert.equal((await post('/privat', { name: 'A' }, { 'x-forwarded-for': '1.1.1.1, 203.0.113.9' })).status, 200);
    assert.equal((await post('/privat', { name: 'B' }, { 'x-forwarded-for': '2.2.2.2, 203.0.113.9' })).status, 200);
    assert.equal((await post('/privat', { name: 'C' }, { 'x-forwarded-for': '3.3.3.3, 203.0.113.9' })).status, 429);

    // Testbetrieb: Mail-Domain ohne Post abgewiesen.
    const ohnePost = await post('/testbetrieb', { betrieb: 'X', name: 'Y', email: 'a@i949lab.dev' });
    assert.equal(ohnePost.status, 400);
    assert.match((await ohnePost.json()).fehler, /keine Post zugestellt/);

    // Kontenbremse über alle Herkünfte: insgesamt vier je Stunde (zwei Privatkonten sind schon angelegt).
    const t = await (await post('/testbetrieb', { betrieb: 'Elektro', name: 'Erika', email: 'e@gut.de' })).json();
    assert.ok(t.token);
    assert.equal((await post('/testbetrieb', { betrieb: 'Zwei', name: 'Z' })).status, 200);
    const zuViel = await post('/testbetrieb', { betrieb: 'Drei', name: 'Z' });
    assert.equal(zuViel.status, 429);
    assert.ok(warnungen.some((w) => w.startsWith('Kontenbremse: ')));

    // Fehlermeldungen ohne Anmeldung: insgesamt zwei je Stunde, auch von wechselnden Adressen; angemeldet weiter möglich.
    const melde = (ip, kopf = {}) => post('/fehler', { text: 'Etwas hakt' }, { 'x-forwarded-for': ip, ...kopf });
    assert.equal((await melde('203.0.113.1')).status, 200);
    assert.equal((await melde('203.0.113.2')).status, 200);
    assert.equal((await melde('203.0.113.3')).status, 429);
    assert.equal((await melde('203.0.113.4', { authorization: `Bearer ${t.token}` })).status, 200);

    // SSRF: Server der Spedition im eigenen Netz und Mailserver auf 127.0.0.1 werden abgelehnt.
    const auth = { authorization: `Bearer ${t.token}` };
    const { VERTRAG_FASSUNG } = await import('../dienst.mjs');
    assert.equal((await post('/vertrag', { fassung: VERTRAG_FASSUNG }, auth)).status, 200);
    const p = await post('/touren/uebernehmen', { adresse: 'http://127.0.0.1:22', token: 'x', tour: { id: 't', stopps: [] } }, auth);
    assert.equal(p.status, 400);
    assert.match((await p.json()).fehler, /nicht im Internet/);
    const m = await post('/mail/konto', { name: 'E', adresse: 'e@gut.de', imapHost: '127.0.0.1', imapPort: 993, smtpHost: 'smtp.gut.de', smtpPort: 465, passwort: 'x' }, auth);
    assert.equal(m.status, 400);
    assert.match((await m.json()).fehler, /nicht im Internet/);
  } finally {
    console.warn = warn;
    srv.close();
  }
});
