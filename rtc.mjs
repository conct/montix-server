// Anrufe in Montix: Vermittlung für Sprachanrufe zwischen Kollegen (WebRTC), nach dem Vorbild von
// ForSafe (server/src/rtc.ts), aber ohne npm-Abhängigkeit (WebSocket aus websocket.mjs).
//
// Der Server vermittelt nur: Er lässt es beim Angerufenen klingeln und reicht die SDP-Beschreibungen
// und ICE-Kandidaten zwischen den beiden Geräten durch, ohne hineinzusehen. Der Ton selbst läuft
// peer-to-peer (bei Bedarf über das TURN-Relay, turn.mjs) und nie über diesen Server.
//
// Gespeichert wird nichts: Laufende Anrufe stehen nur im Arbeitsspeicher und sind nach dem Auflegen
// weg. Kein Mitschnitt, keine Anrufliste auf dem Server.
//
//   WebSocket /rtc
//   ANMELDUNG: Die erste Nachricht muss {typ:'anmelden', token} sein (Geräte-Token wie beim Abgleich),
//   sonst trennt der Server nach 10 s. Warum nicht ?token= in der Adresse: Browser können beim
//   WebSocket keinen Authorization-Header setzen, aber Adressen samt Abfrage landen in den Zugriffs-
//   protokollen des Proxys, im Verlauf und in Fehlerberichten — und das Geräte-Token läuft nicht ab.
//   In der ersten Nachricht steckt es nur im verschlüsselten Datenstrom (TLS), wie ein Header.
//   Ein Cookie gibt es nicht, deshalb kann eine fremde Webseite auch keine Verbindung „mitbenutzen“.
//
//   Gerät → Server                         Server → Gerät
//   {typ:'anmelden', token}                {typ:'bereit', ich}
//   {typ:'anrufen', an}                    {typ:'klingelt', anruf, an:{id,name}, weg:'verbunden'|'push'}
//                                          {typ:'eingehend', anruf, von:{id,name}, bisMs}
//   {typ:'annehmen', anruf}                {typ:'angenommen', anruf, anrufer, gegenueber:{id,name}}
//   {typ:'ablehnen', anruf}
//   {typ:'auflegen', anruf}                {typ:'vorbei', anruf, grund}
//   {typ:'signal', anruf, daten}           {typ:'signal', anruf, daten}
//   {typ:'ping'}                           {typ:'pong'}
//                                          {typ:'gegenueber-weg', anruf} / {typ:'gegenueber-zurueck', anruf}
//
//   grund: abgelehnt, besetzt, keine-antwort, aufgelegt, abgebrochen, anderswo (an einem anderen Gerät
//   angenommen), nicht-erreichbar (keine Verbindung und kein Push), verbindung (Gegenüber nicht
//   zurückgekommen), verboten, unbekannt (Anruf gibt es nicht mehr), schon-im-gespraech, zu-viele.
//
// Rechte: Anrufen darf jede Person im Betrieb, die in /kollegen jemanden sieht — dieselbe Regel
// (kollegeSichtbar in nachrichten.mjs): Fremdfahrer und Partnerbetriebe nur die Disposition.
// Angehörige (Empfänger) und Privatkonten haben keine Kollegen. Mit MONTIX_VERTRAG=pflicht erst nach
// Zustimmung zum Vertrag zur Auftragsverarbeitung, wie /kollegen.
//
// Klingeln: Ist der Angerufene verbunden (App offen), über den WebSocket an alle seine Geräte; sonst
// eine Push-Mitteilung „<Name> ruft an“. Wer per Push kommt, bekommt den Anruf beim Anmelden
// nachgereicht, solange er noch klingelt (45 s). Danach, und wenn der Anrufer vorher auflegt, geht
// „Verpasster Anruf“ als Push an den Angerufenen.

import { randomBytes } from 'node:crypto';

import { hash } from './speicher.mjs';
import { kollegeSichtbar } from './nachrichten.mjs';
import { tokensVon } from './push.mjs';
import { annehmen } from './websocket.mjs';

const ANMELDE_MS = 10_000;
const KLINGEL_MS = 45_000;
/** So lange darf eine Seite im laufenden Gespräch die Verbindung zum Server verlieren. */
const NACHFRIST_MS = 120_000;
const JE_PERSON = 5;
const GESAMT = 5000;
/** Höchstens so viele Nachrichten je Verbindung in 10 s (ICE-Kandidaten kommen in Schüben). */
const NACHRICHTEN_JE_10S = 300;
/** Höchstens so viele Anrufe je Verbindung und Minute — sonst ließe sich mit Push nerven. */
const ANRUFE_JE_MINUTE = 10;

const TEAM_ROLLEN = ['verwalter', 'mitarbeiter', 'fremdfahrer', 'partner'];

export function erstelleRtc({
  speicher,
  push = async () => {},
  vertragOk = () => true,
  klingelMs = KLINGEL_MS,
  nachfristMs = NACHFRIST_MS,
  anmeldeMs = ANMELDE_MS,
  pingMs = 25_000,
  grenze = 64 * 1024,
} = {}) {
  /** Person (Betrieb:Mitarbeiter) → Set der angemeldeten Verbindungen. */
  const verbindungen = new Map();
  /** Anruf-ID → laufender oder klingelnder Anruf. Nur hier, nur im Arbeitsspeicher. */
  const anrufe = new Map();
  /** Alle offenen Verbindungen, auch noch nicht angemeldete. */
  const alle = new Set();

  const senden = (v, n) => v.ws.senden(JSON.stringify(n));
  const vonPerson = (person) => verbindungen.get(person) ?? new Set();
  const anPerson = (person, n, ausser) => {
    let zahl = 0;
    for (const v of vonPerson(person)) {
      if (v === ausser) continue;
      senden(v, n);
      zahl++;
    }
    return zahl;
  };
  /** An das eine Gerät einer Seite, das im Gespräch ist. */
  const anGeraet = (seite, n) => {
    for (const v of vonPerson(seite.person)) if (v.geraet === seite.geraet) senden(v, n);
  };
  const imAnruf = (person) => [...anrufe.values()].some((a) => a.von.person === person || a.an.person === person);

  /** art 'klingeln' oder 'verpasst' — die App räumt nach dem Anruf nur das Klingeln weg. */
  const pushAn = (a, art, titel, text) => {
    try {
      const ziele = tokensVon(a.db, [a.an.id]);
      if (!ziele.length) return 0;
      const url = `/anruf/${a.id}?von=${encodeURIComponent(a.von.id)}`;
      void push(
        ziele.map((to) => ({
          to,
          title: titel,
          body: text,
          data: { url, anruf: a.id, art },
          sound: 'default',
          priority: 'high',
          channelId: 'anrufe',
          // Ein Klingeln, das erst nach dem Anruf ankommt, nützt niemandem.
          ...(art === 'klingeln' ? { ttl: Math.max(1, Math.round((a.bis - Date.now()) / 1000)) } : {}),
        })),
      );
      return ziele.length;
    } catch (e) {
      console.error('[rtc] Push', e instanceof Error ? e.message : e);
      return 0;
    }
  };
  const klingelPush = (a) => {
    a.gepusht = true;
    return pushAn(a, 'klingeln', `${a.von.name} ruft an`, 'Antippen, um das Gespräch in Montix anzunehmen.');
  };
  const verpasstPush = (a) => pushAn(a, 'verpasst', 'Verpasster Anruf', `${a.von.name} hat Sie in Montix angerufen.`);

  /** Anruf beenden und aus dem Speicher nehmen. */
  function beenden(a, grund, { anVon = true, anAn = true, verpasst = false, ausser } = {}) {
    if (!anrufe.has(a.id)) return;
    anrufe.delete(a.id);
    clearTimeout(a.uhr);
    clearTimeout(a.nachfrist);
    const n = { typ: 'vorbei', anruf: a.id, grund };
    if (anVon) a.zustand === 'laeuft' ? anGeraet(a.von, n) : anPerson(a.von.person, n, ausser);
    if (anAn) a.zustand === 'laeuft' ? anGeraet(a.an, n) : anPerson(a.an.person, n, ausser);
    if (verpasst) verpasstPush(a);
  }

  function anrufen(v, n) {
    const jetzt = Date.now();
    v.anrufZeiten = v.anrufZeiten.filter((z) => z > jetzt - 60_000);
    if (v.anrufZeiten.length >= ANRUFE_JE_MINUTE) return senden(v, { typ: 'vorbei', anruf: null, grund: 'zu-viele' });
    v.anrufZeiten.push(jetzt);
    // Gerät noch angemeldet, Person noch aktiv? (Verwalter kann es inzwischen entfernt haben.)
    const wer = speicher.pruefe(v.token);
    if (!wer) return v.ws.schliessen(4001, 'Nicht angemeldet');
    v.wer = wer;
    const zielId = typeof n.an === 'string' ? n.an.slice(0, 100) : '';
    const ziel = zielId && wer.db.prepare('select id, name, rolle, bereiche, aktiv from mitarbeiter where id = ?').get(zielId);
    if (!ziel || !ziel.aktiv || !TEAM_ROLLEN.includes(ziel.rolle) || ziel.id === wer.mitarbeiter.id || !kollegeSichtbar(wer.mitarbeiter, ziel)) {
      console.log('[rtc] Anruf verboten', wer.betrieb.id, zielId ? 'Ziel unpassend' : 'ohne Ziel');
      return senden(v, { typ: 'vorbei', anruf: null, grund: 'verboten' });
    }
    if (imAnruf(v.person)) return senden(v, { typ: 'vorbei', anruf: null, grund: 'schon-im-gespraech' });
    const zielPerson = `${wer.betrieb.id}:${ziel.id}`;
    if (imAnruf(zielPerson)) return senden(v, { typ: 'vorbei', anruf: null, grund: 'besetzt' });

    const a = {
      id: randomBytes(12).toString('hex'),
      db: wer.db,
      zustand: 'klingelt',
      bis: jetzt + klingelMs,
      gepusht: false,
      von: { person: v.person, id: wer.mitarbeiter.id, name: wer.mitarbeiter.name, geraet: v.geraet },
      an: { person: zielPerson, id: ziel.id, name: ziel.name, geraet: null },
    };
    const eingehend = { typ: 'eingehend', anruf: a.id, von: { id: a.von.id, name: a.von.name }, bisMs: klingelMs };
    const verbunden = anPerson(zielPerson, eingehend);
    let weg = 'verbunden';
    if (!verbunden) {
      if (!klingelPush(a)) {
        console.log('[rtc] Anruf nicht erreichbar (keine Verbindung, kein Push-Token)', wer.betrieb.id);
        return senden(v, { typ: 'vorbei', anruf: null, grund: 'nicht-erreichbar' });
      }
      weg = 'push';
    }
    anrufe.set(a.id, a);
    a.uhr = setTimeout(() => beenden(a, 'keine-antwort', { verpasst: true }), klingelMs);
    a.uhr.unref?.();
    console.log('[rtc] Anruf klingelt', wer.betrieb.id, 'über', weg);
    senden(v, { typ: 'klingelt', anruf: a.id, an: { id: ziel.id, name: ziel.name }, weg });
  }

  function annehmenAnruf(v, id) {
    const a = anrufe.get(id);
    if (!a || a.an.person !== v.person) return senden(v, { typ: 'vorbei', anruf: id, grund: 'unbekannt' });
    // Rennen: Klingelt es auf Handy und PC und beide nehmen an, gewinnt die erste Nachricht.
    // Node arbeitet eine nach der anderen ab — die zweite sieht schon 'laeuft'.
    if (a.zustand !== 'klingelt') return senden(v, { typ: 'vorbei', anruf: id, grund: a.an.geraet === v.geraet ? 'unbekannt' : 'anderswo' });
    a.zustand = 'laeuft';
    a.an.geraet = v.geraet;
    clearTimeout(a.uhr);
    for (const andere of vonPerson(v.person)) if (andere.geraet !== v.geraet) senden(andere, { typ: 'vorbei', anruf: id, grund: 'anderswo' });
    // Der Anrufer baut die Verbindung auf (anrufer: true) und schickt das Angebot.
    anGeraet(a.von, { typ: 'angenommen', anruf: id, anrufer: true, gegenueber: { id: a.an.id, name: a.an.name } });
    anGeraet(a.an, { typ: 'angenommen', anruf: id, anrufer: false, gegenueber: { id: a.von.id, name: a.von.name } });
  }

  function ablehnen(v, id) {
    const a = anrufe.get(id);
    if (!a || a.zustand !== 'klingelt' || a.an.person !== v.person) return;
    beenden(a, 'abgelehnt');
  }

  function auflegen(v, id) {
    const a = anrufe.get(id);
    if (!a) return;
    const istVon = a.von.person === v.person && a.von.geraet === v.geraet;
    if (a.zustand === 'klingelt') {
      if (istVon) return beenden(a, 'abgebrochen', { anVon: false, verpasst: true });
      if (a.an.person === v.person) return beenden(a, 'abgelehnt');
      return;
    }
    const istAn = a.an.person === v.person && a.an.geraet === v.geraet;
    if (!istVon && !istAn) return;
    beenden(a, 'aufgelegt', { anVon: !istVon, anAn: !istAn });
  }

  function signal(v, id, daten) {
    const a = anrufe.get(id);
    if (!a || a.zustand !== 'laeuft' || !daten || typeof daten !== 'object') return;
    const istVon = a.von.person === v.person && a.von.geraet === v.geraet;
    const istAn = a.an.person === v.person && a.an.geraet === v.geraet;
    if (!istVon && !istAn) return;
    anGeraet(istVon ? a.an : a.von, { typ: 'signal', anruf: id, daten });
  }

  function angemeldet(v) {
    console.log('[rtc] angemeldet', v.wer?.betrieb?.id ?? '');
    const satz = verbindungen.get(v.person) ?? new Set();
    // Zu viele Verbindungen derselben Person (alte Tabs, Wiederverbinden): die älteste geht.
    if (satz.size >= JE_PERSON) [...satz][0].ws.schliessen(4008, 'Zu viele Verbindungen');
    satz.add(v);
    verbindungen.set(v.person, satz);
    senden(v, { typ: 'bereit', ich: v.wer.mitarbeiter.id });
    for (const a of anrufe.values()) {
      // Per Push geweckt: Anruf nachreichen, solange er noch klingelt.
      if (a.zustand === 'klingelt' && a.an.person === v.person) {
        senden(v, { typ: 'eingehend', anruf: a.id, von: { id: a.von.id, name: a.von.name }, bisMs: Math.max(0, a.bis - Date.now()) });
      }
      // Im Gespräch kurz weg gewesen (Funkloch): wieder da.
      if (a.zustand === 'laeuft' && a.nachfrist) {
        for (const [seite, andere] of [
          [a.von, a.an],
          [a.an, a.von],
        ]) {
          if (seite.person === v.person && seite.geraet === v.geraet) {
            clearTimeout(a.nachfrist);
            a.nachfrist = null;
            anGeraet(andere, { typ: 'gegenueber-zurueck', anruf: a.id });
          }
        }
      }
    }
  }

  function getrennt(v) {
    const satz = verbindungen.get(v.person);
    satz?.delete(v);
    if (satz && !satz.size) verbindungen.delete(v.person);
    const nochDa = (seite) => [...vonPerson(seite.person)].some((x) => x.geraet === seite.geraet);
    for (const a of [...anrufe.values()]) {
      if (a.zustand === 'klingelt') {
        // Anrufer weg (Netz, App zu): abbrechen, beim Angerufenen als verpasst.
        if (a.von.person === v.person && a.von.geraet === v.geraet && !nochDa(a.von)) beenden(a, 'abgebrochen', { anVon: false, verpasst: true });
        // Angerufener hat die App beim Klingeln zugemacht: dann eben per Push weiterklingeln.
        else if (a.an.person === v.person && !vonPerson(v.person).size && !a.gepusht) klingelPush(a);
        continue;
      }
      for (const [seite, andere] of [
        [a.von, a.an],
        [a.an, a.von],
      ]) {
        if (seite.person !== v.person || seite.geraet !== v.geraet || nochDa(seite)) continue;
        // Der Ton läuft direkt zwischen den Geräten und übersteht eine kurze Trennung vom Server.
        anGeraet(andere, { typ: 'gegenueber-weg', anruf: a.id });
        clearTimeout(a.nachfrist);
        a.nachfrist = setTimeout(() => beenden(a, 'verbindung', { anVon: andere === a.von, anAn: andere === a.an }), nachfristMs);
        a.nachfrist.unref?.();
      }
    }
  }

  function nachricht(v, roh) {
    const jetzt = Date.now();
    if (jetzt - v.eimerSeit > 10_000) {
      v.eimerSeit = jetzt;
      v.eimer = 0;
    }
    if (++v.eimer > NACHRICHTEN_JE_10S) return v.ws.schliessen(1008, 'Zu viele Nachrichten');
    let n;
    try {
      n = JSON.parse(roh);
    } catch {
      return senden(v, { typ: 'fehler', text: 'Ungültige Nachricht' });
    }
    if (!n || typeof n !== 'object') return;
    if (process.env.MONTIX_RTC_DEBUG) console.log('[rtc] Nachricht', n.typ, v.wer ? v.wer.betrieb.id : '(nicht angemeldet)');
    if (!v.wer) {
      if (n.typ !== 'anmelden' || typeof n.token !== 'string' || n.token.length > 500) return v.ws.schliessen(4001, 'Erst anmelden');
      const wer = speicher.pruefe(n.token);
      if (!wer) return v.ws.schliessen(4001, 'Nicht angemeldet');
      if (wer.mitarbeiter.rolle === 'empfaenger' || wer.betrieb.art === 'privat') return v.ws.schliessen(4003, 'Keine Kollegen');
      if (!vertragOk(wer)) return v.ws.schliessen(4451, 'Vertrag zur Auftragsverarbeitung fehlt');
      clearTimeout(v.anmeldeUhr);
      v.wer = wer;
      v.token = n.token;
      v.person = `${wer.betrieb.id}:${wer.mitarbeiter.id}`;
      // Kennung des Geräts (wie bei der Kasse): dasselbe Gerät erkennt der Server nach einem Funkloch wieder.
      v.geraet = hash(n.token).slice(0, 16);
      return angemeldet(v);
    }
    const id = typeof n.anruf === 'string' ? n.anruf : '';
    switch (n.typ) {
      case 'ping':
        return senden(v, { typ: 'pong' });
      case 'anrufen':
        return anrufen(v, n);
      case 'annehmen':
        return annehmenAnruf(v, id);
      case 'ablehnen':
        return ablehnen(v, id);
      case 'auflegen':
        return auflegen(v, id);
      case 'signal':
        return signal(v, id, n.daten);
      default:
        return senden(v, { typ: 'fehler', text: 'Unbekannter Typ' });
    }
  }

  /** Für server.on('upgrade'): nimmt den WebSocket an und kümmert sich um ihn. */
  function upgrade(req, socket, head) {
    if (alle.size >= GESAMT) {
      socket.on('error', () => {});
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const ws = annehmen(req, socket, head, { grenze, pingMs });
    if (process.env.MONTIX_RTC_DEBUG) console.log('[rtc] Upgrade', ws ? 'angenommen' : 'abgelehnt', String(req.headers['user-agent'] ?? '').slice(0, 60));
    if (!ws) return;
    const v = { ws, wer: null, token: null, person: null, geraet: null, eimer: 0, eimerSeit: Date.now(), anrufZeiten: [] };
    alle.add(v);
    v.anmeldeUhr = setTimeout(() => ws.schliessen(4001, 'Nicht angemeldet'), anmeldeMs);
    v.anmeldeUhr.unref?.();
    ws.on('nachricht', (roh) => {
      try {
        nachricht(v, roh);
      } catch (e) {
        console.error('[rtc]', e instanceof Error ? e.message : e);
        senden(v, { typ: 'fehler', text: 'Serverfehler' });
      }
    });
    ws.once('schliessen', (...x) => {
      if (process.env.MONTIX_RTC_DEBUG) console.log('[rtc] geschlossen', JSON.stringify(x).slice(0, 80));
      alle.delete(v);
      clearTimeout(v.anmeldeUhr);
      if (v.person) getrennt(v);
    });
  }

  /** Alles beenden (Server fährt herunter, Tests). */
  function schliessen() {
    for (const a of anrufe.values()) {
      clearTimeout(a.uhr);
      clearTimeout(a.nachfrist);
    }
    anrufe.clear();
    for (const v of [...alle]) v.ws.trennen();
    verbindungen.clear();
  }

  return { upgrade, schliessen, laufend: () => anrufe.size, verbunden: () => alle.size };
}
