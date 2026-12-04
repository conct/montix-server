/**
 * Einkaufspreise nur an Berechtigte (Warenwirtschaft, Recht „Einkaufspreise“ — src/features/abgleich/rechte.ts).
 *
 * Wer das Recht nicht hat (und nicht Verwalter ist), bekommt Artikel, Lagerbewegungen, Berichte und
 * Bestellungen ohne die Einkaufspreise. Schreibt so jemand einen Eintrag zurück, fehlen die Preise
 * darin — der Server setzt sie dann aus dem gespeicherten Stand wieder ein, statt sie zu löschen.
 *
 * Felder mit Einkaufspreis:
 *   artikel       bezug[].ek             (je Lieferant)
 *   lager         ek                     (EK zur Zeit des Abgangs)
 *   berichte      positionen[].ek        (EK beim ersten Speichern)
 *   bestellungen  positionen[].ek        (EK je Bestellgebinde)
 */
import { hatRecht } from './kasse.mjs';

export const RECHT_EK = 'recht:einkaufspreise';
export const EK_SAMMLUNGEN = ['artikel', 'lager', 'berichte', 'bestellungen'];

export const darfEk = (m) => m.rolle === 'verwalter' || hatRecht(m, RECHT_EK);

const ohneEk = (o) => {
  if (!o || typeof o !== 'object' || !('ek' in o)) return o;
  const { ek: _ek, ...rest } = o;
  return rest;
};

/** Inhalt eines Eintrags ohne Einkaufspreise. */
export function ekEntfernen(sammlung, inhalt) {
  if (!inhalt || typeof inhalt !== 'object') return inhalt;
  if (sammlung === 'artikel') return Array.isArray(inhalt.bezug) ? { ...inhalt, bezug: inhalt.bezug.map(ohneEk) } : inhalt;
  if (sammlung === 'lager') return ohneEk(inhalt);
  if (sammlung === 'berichte' || sammlung === 'bestellungen') return Array.isArray(inhalt.positionen) ? { ...inhalt, positionen: inhalt.positionen.map(ohneEk) } : inhalt;
  return inhalt;
}

/**
 * Einkaufspreise aus dem gespeicherten Stand `alt` in den neuen Inhalt übernehmen — für Einträge von
 * Personen ohne das Recht. Gesendete Preise zählen nur, wo der Server noch keinen kennt (etwa ein
 * neuer Artikel aus einem Datanorm-Import).
 */
export function ekBewahren(sammlung, neu, alt) {
  if (!neu || typeof neu !== 'object' || !alt || typeof alt !== 'object') return neu;
  const mit = (n, a) => (a && typeof a.ek === 'number' ? { ...n, ek: a.ek } : n);
  if (sammlung === 'artikel') {
    if (!Array.isArray(neu.bezug)) return neu;
    const je = new Map((Array.isArray(alt.bezug) ? alt.bezug : []).map((b) => [b?.lieferantId, b]));
    return { ...neu, bezug: neu.bezug.map((b) => mit(b, je.get(b?.lieferantId))) };
  }
  if (sammlung === 'lager') return mit(neu, alt);
  if (sammlung === 'berichte' || sammlung === 'bestellungen') {
    if (!Array.isArray(neu.positionen)) return neu;
    const je = new Map((Array.isArray(alt.positionen) ? alt.positionen : []).map((p) => [p?.id, p]));
    return { ...neu, positionen: neu.positionen.map((p) => mit(p, je.get(p?.id))) };
  }
  return neu;
}

/** Lesen: die Änderungen ohne Einkaufspreise, wenn die Person sie nicht sehen darf. */
export function ekFiltern(ergebnis, m) {
  if (darfEk(m)) return ergebnis;
  return {
    ...ergebnis,
    aenderungen: ergebnis.aenderungen.map((a) => (EK_SAMMLUNGEN.includes(a.sammlung) && a.inhalt ? { ...a, inhalt: ekEntfernen(a.sammlung, a.inhalt) } : a)),
  };
}

/** Schreiben: fehlende Einkaufspreise aus dem gespeicherten Stand ergänzen (nur für Personen ohne das Recht). */
export function ekWiederherstellen(liste, m, db) {
  if (darfEk(m) || !db) return liste;
  const lies = db.prepare('select inhalt from daten where sammlung = ? and id = ?');
  return liste.map((a) => {
    if (!EK_SAMMLUNGEN.includes(a.sammlung) || a.geloescht || !a.inhalt) return a;
    const z = lies.get(a.sammlung, a.id);
    if (!z) return a;
    let alt;
    try {
      alt = JSON.parse(z.inhalt);
    } catch {
      return a;
    }
    return { ...a, inhalt: ekBewahren(a.sammlung, a.inhalt, alt) };
  });
}
