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
 *   belege        positionen[].kalk      (Positionskalkulation: Lohnminuten, Material-EK, Fremdleistung)
 */
import { hatRecht } from './kasse.mjs';

export const RECHT_EK = 'recht:einkaufspreise';
export const EK_SAMMLUNGEN = ['artikel', 'lager', 'berichte', 'bestellungen', 'belege'];

export const darfEk = (m) => m.rolle === 'verwalter' || hatRecht(m, RECHT_EK);

const ohneKalk = (o) => {
  if (!o || typeof o !== 'object' || !('kalk' in o)) return o;
  const { kalk: _kalk, ...rest } = o;
  return rest;
};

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
  if (sammlung === 'belege') return Array.isArray(inhalt.positionen) ? { ...inhalt, positionen: inhalt.positionen.map(ohneKalk) } : inhalt;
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
  if (sammlung === 'belege') {
    if (!Array.isArray(neu.positionen)) return neu;
    const je = new Map((Array.isArray(alt.positionen) ? alt.positionen : []).map((p) => [p?.id, p]));
    return { ...neu, positionen: neu.positionen.map((p) => (p && je.get(p.id)?.kalk && !p.kalk ? { ...p, kalk: je.get(p.id).kalk } : p)) };
  }
  return neu;
}

/** Basiseinheiten je Gebinde, auch verschachtelt (Kiste in Palette) — wie faktorVon in src/features/articles/einheiten.ts. */
function faktorVon(a, gebindeId) {
  let faktor = 1;
  let id = gebindeId;
  const gesehen = new Set();
  while (id) {
    if (gesehen.has(id)) return 1;
    gesehen.add(id);
    const g = Array.isArray(a?.gebinde) ? a.gebinde.find((x) => x?.id === id) : undefined;
    if (!g || !(g.menge > 0)) return gebindeId === id ? 1 : faktor;
    faktor *= g.menge;
    id = g.in;
  }
  return Math.round(faktor * 1000) / 1000;
}

/** Einkaufspreis je Basiseinheit beim Hauptlieferanten (erster Bezug mit Preis) — wie ekJeBasis in der App. */
export function ekJeBasis(a) {
  const b = Array.isArray(a?.bezug) ? a.bezug.find((x) => typeof x?.ek === 'number') : undefined;
  if (!b) return null;
  const ek = b.ek / faktorVon(a, b.gebindeId);
  return Number.isFinite(ek) ? Math.round(ek * 10000) / 10000 : null;
}

const ABGANG = new Set(['entnahme', 'verbrauch', 'verkauf']);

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
  const json = (z) => {
    try {
      return z ? JSON.parse(z.inhalt) : undefined;
    } catch {
      return undefined;
    }
  };
  // Das Gerät ohne Recht kennt den Einkaufspreis nicht: neue Abgänge und neue Berichtspositionen
  // bekommen ihn hier, damit die Nachkalkulation mit dem Preis des Tages rechnet (EK zur Zeit des Einbaus).
  const artikel = new Map();
  const ekVon = (id) => {
    if (!id) return null;
    if (!artikel.has(id)) artikel.set(id, ekJeBasis(json(lies.get('artikel', id))));
    return artikel.get(id);
  };
  return liste.map((a) => {
    if (!EK_SAMMLUNGEN.includes(a.sammlung) || a.geloescht || !a.inhalt) return a;
    const alt = json(lies.get(a.sammlung, a.id));
    let inhalt = alt ? ekBewahren(a.sammlung, a.inhalt, alt) : a.inhalt;
    if (a.sammlung === 'lager' && !alt && ABGANG.has(inhalt.art) && typeof inhalt.ek !== 'number') {
      const ek = ekVon(inhalt.artikelId);
      if (ek !== null) inhalt = { ...inhalt, ek };
    }
    if (a.sammlung === 'berichte' && Array.isArray(inhalt.positionen)) {
      const bekannt = new Set((Array.isArray(alt?.positionen) ? alt.positionen : []).map((p) => p?.id));
      inhalt = {
        ...inhalt,
        positionen: inhalt.positionen.map((p) => {
          if (!p?.artikelId || typeof p.ek === 'number' || bekannt.has(p.id)) return p;
          const ek = ekVon(p.artikelId);
          return ek === null ? p : { ...p, ek };
        }),
      };
    }
    return inhalt === a.inhalt ? a : { ...a, inhalt };
  });
}
