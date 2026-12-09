// Online-Terminbuchung: freie Zeitfenster berechnen — rein, ohne Datenbank und ohne Uhr.
//
// Alle Zeiten sind lokale Zeiten des Betriebs ohne Zone („JJJJ-MM-TTTHH:MM“), so wie Montix Termine
// speichert. Gerechnet wird in Minuten seit 1970 auf genau diesen Werten (als wäre es UTC) — damit gibt
// es keine Sprünge bei Sommer-/Winterzeit; „jetzt“ kommt von außen als lokale Zeit (jetztLokal()).
//
// Eingaben:
//   leistung  { id, name, dauerMin, pufferMin, mitarbeiter[], vorlaufStd, fensterTage, rasterMin, zeiten }
//             zeiten: { "1": [{ von: "08:00", bis: "12:00" }, …], … }  Wochentag 0 = Sonntag … 6 = Samstag
//   personen  wer die Leistung übernehmen kann (IDs, schon gefiltert auf aktive Mitarbeiter)
//   belegt    [{ person | null, von, bis }] in Minuten; person null = blockiert alle (Termin ohne Zuständige, Feiertag)
//   abwesend  Map person → Set(JJJJ-MM-TT)   (Urlaub, krank, frei aus der Arbeitszeit)
//   feiertage Set oder Map mit JJJJ-MM-TT
//
// Der Puffer gilt vor und nach dem neuen Termin (Anfahrt, Aufräumen): Zwischen ihm und allem, was die
// Person sonst hat, liegen mindestens `pufferMin` Minuten.

const z2 = (n) => String(n).padStart(2, '0');

/** Minuten seit 1970 für eine lokale Zeit „JJJJ-MM-TTTHH:MM“ (oder einen Tag „JJJJ-MM-TT“ = 00:00). */
export function minuten(lokal) {
  const [d, h = '00:00'] = String(lokal).split('T');
  const [j, m, t] = d.split('-').map(Number);
  const [hh, mm] = h.split(':').map(Number);
  return Date.UTC(j, m - 1, t, hh, mm) / 60000;
}

/** Umkehrung von minuten(): „JJJJ-MM-TTTHH:MM“. */
export const lokalAus = (min) => new Date(min * 60000).toISOString().slice(0, 16);

export const plusTage = (tag, n) => new Date(minuten(tag) * 60000 + n * 86400000).toISOString().slice(0, 10);

/** 0 = Sonntag … 6 = Samstag */
export const wochentag = (tag) => new Date(minuten(tag) * 60000).getUTCDay();

/** „08:30“ → 510 */
export const uhrMin = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
};

/** Jetzt als lokale Zeit des Betriebs (Vorgabe Europe/Berlin). */
export function jetztLokal(ms = Date.now(), zone = 'Europe/Berlin') {
  const s = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
  return s.replace(' ', 'T');
}

// ——— Feiertage ———
// Dieselbe Regel wie src/features/zeiten/konto.ts (feiertage), hier ohne TypeScript für den Server.
// scripts/terminbuchung-probe.mts vergleicht beide über viele Jahre und alle Länder.

export function ostern(jahr) {
  const a = jahr % 19;
  const b = Math.floor(jahr / 100);
  const c = jahr % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const monat = Math.floor((h + l - 7 * m + 114) / 31);
  const tag = ((h + l - 7 * m + 114) % 31) + 1;
  return `${jahr}-${z2(monat)}-${z2(tag)}`;
}

/** Feiertage eines Jahres: Map JJJJ-MM-TT → Name. region = { land?: 'BW'|…, ort?: ['fronleichnam', …] } */
export function feiertage(jahr, region = {}) {
  const land = region?.land;
  const ort = region?.ort ?? [];
  const o = ostern(jahr);
  const j = (md) => `${jahr}-${md}`;
  const in_ = (...l) => !!land && l.includes(land);
  const f = new Map([
    [j('01-01'), 'Neujahr'],
    [plusTage(o, -2), 'Karfreitag'],
    [plusTage(o, 1), 'Ostermontag'],
    [j('05-01'), 'Tag der Arbeit'],
    [plusTage(o, 39), 'Christi Himmelfahrt'],
    [plusTage(o, 50), 'Pfingstmontag'],
    [j('10-03'), 'Tag der Deutschen Einheit'],
    [j('12-25'), '1. Weihnachtstag'],
    [j('12-26'), '2. Weihnachtstag'],
  ]);
  if (in_('BW', 'BY', 'ST')) f.set(j('01-06'), 'Heilige Drei Könige');
  if (in_('BE') || (in_('MV') && jahr >= 2023)) f.set(j('03-08'), 'Internationaler Frauentag');
  if (in_('BB')) {
    f.set(o, 'Ostersonntag');
    f.set(plusTage(o, 49), 'Pfingstsonntag');
  }
  if (in_('BW', 'BY', 'HE', 'NW', 'RP', 'SL')) f.set(plusTage(o, 60), 'Fronleichnam');
  if (in_('SL')) f.set(j('08-15'), 'Mariä Himmelfahrt');
  if (in_('TH') && jahr >= 2019) f.set(j('09-20'), 'Weltkindertag');
  if (in_('BB', 'MV', 'SN', 'ST', 'TH') || (in_('HB', 'HH', 'NI', 'SH') && jahr >= 2018)) f.set(j('10-31'), 'Reformationstag');
  if (in_('BW', 'BY', 'NW', 'RP', 'SL')) f.set(j('11-01'), 'Allerheiligen');
  if (in_('SN')) {
    // Buß- und Bettag: der Mittwoch vor dem 23. November.
    let d = j('11-22');
    while (wochentag(d) !== 3) d = plusTage(d, -1);
    f.set(d, 'Buß- und Bettag');
  }
  if (ort.includes('fronleichnam')) f.set(plusTage(o, 60), 'Fronleichnam');
  if (ort.includes('mariae')) f.set(j('08-15'), 'Mariä Himmelfahrt');
  if (ort.includes('augsburg')) f.set(j('08-08'), 'Augsburger Friedensfest');
  if (ort.includes('heiligabend')) f.set(j('12-24'), 'Heiligabend');
  if (ort.includes('silvester')) f.set(j('12-31'), 'Silvester');
  return f;
}

/** Feiertage für einen Zeitraum (Tage von–bis einschließlich) als Set. */
export function feiertageIm(von, bis, region) {
  const s = new Set();
  for (let jahr = Number(von.slice(0, 4)); jahr <= Number(bis.slice(0, 4)); jahr++) for (const tag of feiertage(jahr, region).keys()) if (tag >= von && tag <= bis) s.add(tag);
  return s;
}

// ——— Leistung prüfen ———

const UHR = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const zahl = (v, min, max, vorgabe) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : vorgabe;
};
const text = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

/**
 * Eine buchbare Leistung aus der App säubern. Wirft einen Fehler mit deutschem Text, wenn etwas
 * Wesentliches fehlt; Zahlen werden in sinnvolle Grenzen gezogen.
 */
export function leistungPruefen(l) {
  const name = text(l?.name, 80);
  if (!name) throw new Error('Bitte der Leistung einen Namen geben.');
  const id = /^[A-Za-z0-9_-]{1,40}$/.test(String(l?.id ?? '')) ? l.id : `l${Math.random().toString(36).slice(2, 10)}`;
  const zeiten = {};
  for (let wd = 0; wd <= 6; wd++) {
    const liste = Array.isArray(l?.zeiten?.[wd]) ? l.zeiten[wd] : [];
    const ok = liste
      .filter((f) => UHR.test(String(f?.von)) && UHR.test(String(f?.bis)) && uhrMin(f.bis) > uhrMin(f.von))
      .map((f) => ({ von: f.von, bis: f.bis }))
      .sort((a, b) => uhrMin(a.von) - uhrMin(b.von))
      .slice(0, 6);
    if (ok.length) zeiten[wd] = ok;
  }
  if (!Object.keys(zeiten).length) throw new Error(`„${name}“: bitte mindestens einen Wochentag mit Uhrzeit angeben.`);
  return {
    id,
    name,
    beschreibung: text(l?.beschreibung, 400),
    dauerMin: zahl(l?.dauerMin, 5, 720, 60),
    pufferMin: zahl(l?.pufferMin, 0, 240, 0),
    mitarbeiter: Array.isArray(l?.mitarbeiter) ? l.mitarbeiter.filter((x) => typeof x === 'string' && x.length <= 80).slice(0, 50) : [],
    vorlaufStd: zahl(l?.vorlaufStd, 0, 24 * 60, 24),
    fensterTage: zahl(l?.fensterTage, 1, 365, 30),
    rasterMin: zahl(l?.rasterMin, 5, 240, 30),
    zeiten,
    aktiv: l?.aktiv !== false,
    beimKunden: l?.beimKunden !== false,
  };
}

// ——— Belegung aus den Daten des Betriebs ———

/**
 * Belegte Zeiten und Abwesenheiten aus Terminen (Sammlung `termine`), Arbeitszeit (`zeiten`) und noch
 * nicht eingetragenen Buchungen. Nur der Zeitraum von–bis (Tage) zählt.
 *   termine:   [{ start, dauerMin, bis?, mitarbeiter?, buchung? }]   ohne Zuständige → blockiert alle
 *   zeiten:    [{ mitarbeiter, art, beginn, ende?, storniert?, antrag? }]  Urlaub, krank, frei
 *   buchungen: [{ person, start, dauer }]  offene Anfragen und unbestätigte Buchungen
 * Termine und Buchungen dürfen `_ort` ({lat, lon}) tragen — wo sie stattfinden (für die Fahrzeit).
 */
export function belegung({ termine = [], zeiten = [], buchungen = [], von, bis }) {
  const belegt = [];
  for (const t of termine) {
    if (!t?.start || t.buchung?.abgesagt) continue;
    const erster = t.start.slice(0, 10);
    const letzter = t.bis && t.bis > erster ? t.bis : erster;
    if (letzter < von || erster > bis) continue;
    const dauer = Math.max(1, Number(t.dauerMin) || 60);
    const uhr = t.start.length > 10 ? t.start.slice(11, 16) : '00:00';
    const leute = Array.isArray(t.mitarbeiter) && t.mitarbeiter.length ? t.mitarbeiter : [null];
    for (let tag = erster > von ? erster : von; tag <= letzter && tag <= bis; tag = plusTage(tag, 1)) {
      const a = minuten(`${tag}T${uhr}`);
      for (const p of leute) belegt.push({ person: p, von: a, bis: a + dauer, ort: t._ort ?? null });
    }
  }
  for (const b of buchungen) {
    if (!b?.start) continue;
    const a = minuten(b.start);
    belegt.push({ person: b.person ?? null, von: a, bis: a + Math.max(1, Number(b.dauer) || 60), ort: b._ort ?? null });
  }
  const abwesend = new Map();
  // Arbeitsvertrag: an Tagen, die laut Vertrag keine Arbeitstage sind (oder vor Vertragsbeginn), ist die
  // Person nicht buchbar. Ohne Vertrag oder ohne festgelegte Arbeitstage gilt keine Einschränkung.
  for (const v of zeiten) {
    if (v?.art !== 'vertrag' || !v.mitarbeiter || !Array.isArray(v.perioden) || !v.perioden.length) continue;
    const tage = abwesend.get(v.mitarbeiter) ?? new Set();
    for (let tag = von; tag <= bis; tag = plusTage(tag, 1)) if (!arbeitstagLautVertrag(v, tag)) tage.add(tag);
    abwesend.set(v.mitarbeiter, tage);
  }
  for (const z of zeiten) {
    if (!z || z.storniert || z.art === 'arbeit' || z.art === 'vertrag' || !z.mitarbeiter || z.antrag?.status === 'abgelehnt') continue;
    const a = String(z.beginn ?? '').slice(0, 10);
    const e = String(z.ende ?? z.beginn ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a) || e < von || a > bis) continue;
    const tage = abwesend.get(z.mitarbeiter) ?? new Set();
    for (let tag = a > von ? a : von; tag <= e && tag <= bis; tag = plusTage(tag, 1)) tage.add(tag);
    abwesend.set(z.mitarbeiter, tage);
  }
  return { belegt, abwesend };
}

/**
 * Arbeitet die Person laut Vertrag an diesem Tag? Wie periodeAm/sollMin in src/features/zeiten/konto.ts:
 * es gilt der jüngste Zeitraum mit `ab` ≤ Tag; vor dem ersten Zeitraum kein Arbeitstag. Ein Schichtplan
 * (`schichten`) entscheidet hier nicht — Schichten legen Uhrzeiten fest, nicht die Buchbarkeit.
 */
export function arbeitstagLautVertrag(v, tag) {
  const p = v.perioden.filter((x) => x?.ab && x.ab <= tag).sort((a, b) => b.ab.localeCompare(a.ab))[0];
  if (!p) return false;
  if (!Array.isArray(p.tage) || !p.tage.length) return true;
  return p.tage.includes(wochentag(tag));
}

// ——— Fahrzeit zwischen Kunden ———

/** Transporter im Mischverkehr (Stadt und Land), km/h, und Umweg gegenüber der Luftlinie. */
const FAHRT_KMH = 50;
const FAHRT_UMWEG = 1.3;

/** Luftlinie in Metern. */
export function abstandM(a, b) {
  const r = 6371000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

/** Auf volle 5 Minuten aufgerundet. */
export const fuenfMin = (min) => Math.ceil(Math.max(0, min) / 5) * 5;

/** Geschätzte Fahrzeit in Minuten (Luftlinie × Umweg bei Transporter-Schnitt), auf 5 Minuten aufgerundet. */
export function fahrtSchaetzen(a, b) {
  return fuenfMin((abstandM(a, b) * FAHRT_UMWEG) / ((FAHRT_KMH * 1000) / 60));
}

// ——— Freie Zeiten ———

/**
 * Wer zu diesem Beginn frei ist (Minuten), in der Reihenfolge von `personen`.
 * `fahrt(ort)` (freiwillig) = Fahrzeit in Minuten zwischen dem Kunden und einem anderen Termin; sie kommt
 * zum Puffer hinzu. Termine ohne bekannten Ort zählen nur mit dem Puffer.
 */
export function freiUm({ leistung, personen, belegt, abwesend, fahrt = null }, startMin) {
  const tag = lokalAus(startMin).slice(0, 10);
  const ende = startMin + leistung.dauerMin;
  const p = leistung.pufferMin ?? 0;
  return personen.filter((person) => {
    if (abwesend?.get(person)?.has(tag)) return false;
    return !belegt.some((b) => {
      if (b.person !== null && b.person !== person) return false;
      const weg = fahrt && b.ort ? fahrt(b.ort) || 0 : 0;
      return b.von < ende + p + weg && b.bis > startMin - p - weg;
    });
  });
}

/**
 * Freie Zeitfenster je Tag.
 *   jetzt  lokale Zeit „JJJJ-MM-TTTHH:MM“; frühester Beginn = jetzt + Vorlauf
 *   ab     erster Tag der Anzeige (Vorgabe: heute), tage = wie viele Tage ab dort
 * → [{ tag, zeiten: [{ start: „JJJJ-MM-TTTHH:MM“, personen: [...] }] }]  nur Tage im Buchungsfenster
 */
export function freieZeiten({ leistung, personen, belegt = [], abwesend = new Map(), feiertage: frei = new Set(), fahrt = null, jetzt, ab, tage = 7 }) {
  const heute = jetzt.slice(0, 10);
  const frueh = minuten(jetzt) + leistung.vorlaufStd * 60;
  const letzter = plusTage(heute, leistung.fensterTage);
  const erster = ab && ab > heute ? ab : heute;
  const raus = [];
  if (!personen.length) return raus;
  for (let i = 0, tag = erster; i < tage && tag <= letzter; i++, tag = plusTage(tag, 1)) {
    if (frei.has(tag)) {
      raus.push({ tag, zeiten: [], feiertag: true });
      continue;
    }
    const fenster = leistung.zeiten[wochentag(tag)] ?? [];
    const zeiten = [];
    const basis = minuten(tag);
    for (const f of fenster) {
      for (let s = basis + uhrMin(f.von); s + leistung.dauerMin <= basis + uhrMin(f.bis); s += leistung.rasterMin) {
        if (s < frueh) continue;
        const wer = freiUm({ leistung, personen, belegt, abwesend, fahrt }, s);
        if (wer.length) zeiten.push({ start: lokalAus(s), personen: wer });
      }
    }
    raus.push({ tag, zeiten });
  }
  return raus;
}

/**
 * Ist dieser Beginn buchbar? Prüft Raster, Wochentag, Fenster, Vorlauf und Feiertag wie freieZeiten.
 * → Liste der freien Personen (leer = nicht buchbar).
 */
export function buchbar(eingabe, start) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(start))) return [];
  const tag = freieZeiten({ ...eingabe, ab: start.slice(0, 10), tage: 1 })[0];
  if (!tag || tag.tag !== start.slice(0, 10)) return [];
  return tag.zeiten.find((z) => z.start === start)?.personen ?? [];
}

/** Aus mehreren freien Personen die mit der wenigsten Belegung an diesem Tag (bei Gleichstand die erste). */
export function personWaehlen(personen, belegt, tag) {
  const a = minuten(tag);
  const e = a + 1440;
  let beste = personen[0] ?? null;
  let wenigste = Infinity;
  for (const p of personen) {
    const n = belegt.filter((b) => b.person === p && b.von < e && b.bis > a).reduce((s, b) => s + (b.bis - b.von), 0);
    if (n < wenigste) [beste, wenigste] = [p, n];
  }
  return beste;
}
