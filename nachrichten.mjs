// Nachrichten zwischen den Mitarbeitern eines Betriebs (Text und Sprachnachricht).
// Anders als der Abgleich bekommt jedes Gerät nur, was an alle, an die Person selbst oder von
// ihr ist — eine Nachricht an Max liegt nicht auf dem Handy von Erika.
//
//   GET  /kollegen                         → [{ id, name, rolle }]       (aktive Mitarbeiter)
//   GET  /nachrichten?seit=<rev>           → { rev, nachrichten[] }      (ohne Aufnahme, nur Kennzeichen)
//   POST /nachricht {an, text?, audio?, dauerMs?, sprache?, id?, foto?, fotoTyp?, bezug?, bezugTitel?, erwaehnt?, beteiligte?}
//                                          → { id, rev }   an = Mitarbeiter-ID, '*' oder 'g:<Gruppe>'
//   GET  /nachricht/<id>/audio             → { daten }                   Base64 der Aufnahme
//   GET  /nachricht/<id>/foto              → { daten, typ }              Base64 des Fotos
//   POST /nachricht/<id>/loeschen          → { ok }                      nur Absender: für alle löschen
//   GET  /gruppen                          → [{ id, name, mitglieder[] }] eigene Gruppen (Verwalter: alle)
//   POST /gruppe {id?, name, mitglieder[]} → { id }                      nur Verwalter
//   POST /gruppe/loeschen {id}             → { ok }                      nur Verwalter
//
// Gelöschte Nachrichten bleiben als leere Zeile mit neuer rev stehen (geloescht = 1), damit die
// Geräte der Empfänger sie beim nächsten Abruf ebenfalls entfernen.
//
// Vorgangsnachrichten (Team-Verlauf an einem Kunden, Projekt oder Termin): `bezug` = 'kunde:<id>',
// 'projekt:<id>' oder 'termin:<id>'. Sie sieht nur das Team (Verwalter und Mitarbeiter) — Fremdfahrer,
// Partnerbetriebe und Angehörige bekommen auch im Abgleich keine Kundendaten und deshalb auch diese
// Nachrichten nicht, selbst wenn sie an „Alle“ gehen. Push geht dabei nicht an alle, sondern an die
// Beteiligten: wer im Verlauf schon geschrieben hat, wen das Gerät mitgibt (z. B. die Zuständigen
// eines Termins) und wer erwähnt ist.
//
// Gruppen („Baustelle Nord“, „Büro“) legt der Verwalter an. Eine Nachricht an 'g:<id>' sehen die
// aktuellen Mitglieder (auch ältere Nachrichten, wie im Gruppenchat üblich) und der Absender. Eine
// gelöschte Gruppe nimmt keine neuen Nachrichten an; die alten bleiben für die Mitglieder lesbar.
//
// Erwähnte (@Kollege) sehen die Nachricht immer und bekommen einen eigenen Push.
//
// Rechte wie bisher: Der Server entscheidet je Gerät, was es bekommt; Inhalte liegen wie alle Daten
// des Betriebs unverschlüsselt in seiner Datenbank (keine Ende-zu-Ende-Verschlüsselung), der Weg
// dorthin ist TLS. Ältere Apps kennen die neuen Felder nicht und zeigen solche Nachrichten wie
// gewöhnliche (Gruppe als Empfängername).

import { randomBytes } from 'node:crypto';

const AUDIO_MAX = 4_000_000; // Base64-Zeichen, gut 2,5 Minuten
const FOTO_MAX = 6_000_000; // Base64-Zeichen, gut 4 MB
const FOTO_TYPEN = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'];
/** Rollen des Teams. Gäste (Fremdfahrer, Partner, Angehörige) sehen keine Vorgänge und sind in keiner Gruppe. */
const TEAM = ['verwalter', 'mitarbeiter'];
const BEZUG = /^(kunde|projekt|termin):[^\s:]{1,100}$/;
const ID = /^nm_[a-f0-9]{16}$/;
/** Ziel in der App beim Antippen eines Push zu einem Vorgang. */
export const bezugUrl = (bezug) => {
  const [art, id] = String(bezug ?? '').split(':');
  if (!id) return '/nachrichten';
  return `${art === 'kunde' ? '/clients' : art === 'projekt' ? '/projekte' : '/calendar'}/${encodeURIComponent(id)}`;
};
/** Nachrichten samt Sprachaufnahme werden nach dieser Frist gelöscht (wie auf dem Gerät). */
export const AUFBEWAHRUNG_TAGE = 90;

export class NachrichtFehler extends Error {
  constructor(status, text) {
    super(text);
    this.status = status;
  }
}

const tabelle = (db) => {
  db.exec(`
    create table if not exists nachrichten (
      rev integer primary key autoincrement, id text unique not null, von text not null, an text not null,
      text text, audio text, dauer_ms integer, zeit text not null
    );
    create index if not exists nachrichten_an on nachrichten (an, rev);
  `);
  db.exec(`create table if not exists nachricht_gruppen (
    id text primary key, name text not null, mitglieder text not null, geaendert text not null, geloescht integer not null default 0
  )`);
  for (const spalte of ['geloescht integer not null default 0', 'sprache text', 'bezug text', 'bezug_titel text', 'foto text', 'foto_typ text', 'erwaehnt text']) {
    try {
      db.exec(`alter table nachrichten add column ${spalte}`);
    } catch {
      // schon vorhanden
    }
  }
};

const json = (s, ersatz) => {
  try {
    return s ? JSON.parse(s) : ersatz;
  } catch {
    return ersatz;
  }
};

/** Gruppen, in denen die Person Mitglied ist (auch gelöschte: deren alte Nachrichten bleiben lesbar). */
const gruppenVon = (db, ich) =>
  db
    .prepare('select id, mitglieder from nachricht_gruppen')
    .all()
    .filter((g) => json(g.mitglieder, []).includes(ich))
    .map((g) => `g:${g.id}`);

/**
 * Wen eine Person in /kollegen sieht (und damit anrufen darf, siehe rtc.mjs). `m` ist eine Zeile aus
 * `mitarbeiter` mit rolle und bereiche. Fremdfahrer und Partnerbetriebe sehen nur die Disposition
 * (Verwalter, Recht „Disposition“), nicht die ganze Belegschaft.
 */
export function kollegeSichtbar(ich, m) {
  const gast = ich.rolle === 'fremdfahrer' || ich.rolle === 'partner';
  return !gast || m.rolle === 'verwalter' || String(m.bereiche ?? '').includes('recht:dispo');
}

/**
 * nachPost(ziele, vonName, text, ort?) — Push an die Mitarbeiter-IDs; ort = { titel?, url? }. Ohne ort
 * wie bisher („Nachricht von …“, Ziel /nachrichten).
 */
export async function nachrichtenweg(methode, pfad, url, wer, koerper, nachPost = () => {}) {
  const audioId = pfad.match(/^\/nachricht\/([a-z0-9_]+)\/audio$/)?.[1];
  const fotoId = pfad.match(/^\/nachricht\/([a-z0-9_]+)\/foto$/)?.[1];
  const loeschId = pfad.match(/^\/nachricht\/([a-z0-9_]+)\/loeschen$/)?.[1];
  if (!audioId && !fotoId && !loeschId && !['/kollegen', '/nachrichten', '/nachricht', '/gruppen', '/gruppe', '/gruppe/loeschen'].includes(pfad)) return undefined;
  const db = wer.db;
  tabelle(db);
  const ich = wer.mitarbeiter.id;
  const imTeam = TEAM.includes(wer.mitarbeiter.rolle);
  const verwalter = wer.mitarbeiter.rolle === 'verwalter';
  // Ältere Nachrichten löschen — bei jedem Zugriff, damit es keinen eigenen Aufräumlauf braucht.
  db.prepare('delete from nachrichten where zeit < ?').run(new Date(Date.now() - AUFBEWAHRUNG_TAGE * 86400000).toISOString());

  /** Darf diese Person die Zeile sehen? Dieselbe Regel wie in der Abfrage von GET /nachrichten. */
  const sichtbar = (z) =>
    z.von === ich || z.an === ich || json(z.erwaehnt, []).includes(ich) || (z.an === '*' && (!z.bezug || imTeam)) || gruppenVon(db, ich).includes(z.an);

  // telefon: für den Anruf-Knopf in der App (normales Telefon, tel:-Link) — selbst gepflegt oder vom Verwalter.
  if (methode === 'GET' && pfad === '/kollegen') {
    const alle = db.prepare("select id, name, rolle, coalesce(kuerzel, '') as kuerzel, coalesce(farbe, '') as farbe, coalesce(telefon, '') as telefon, bereiche from mitarbeiter where aktiv = 1 and rolle != 'empfaenger' order by name").all();
    return alle.filter((m) => kollegeSichtbar(wer.mitarbeiter, m)).map(({ bereiche: _b, ...m }) => m);
  }

  if (methode === 'GET' && pfad === '/nachrichten') {
    const seit = Number(url.searchParams.get('seit') ?? 0);
    if (!Number.isInteger(seit) || seit < 0) throw new NachrichtFehler(400, 'seit muss eine Zahl sein');
    const namen = new Map(db.prepare('select id, name from mitarbeiter').all().map((m) => [m.id, m.name]));
    const gruppenNamen = new Map(db.prepare('select id, name from nachricht_gruppen').all().map((g) => [`g:${g.id}`, g.name]));
    const gruppen = gruppenVon(db, ich);
    const zeilen = db
      .prepare(
        `select * from nachrichten where rev > ? and (von = ? or an = ? or instr(coalesce(erwaehnt, ''), ?) > 0 or (an = '*' and (bezug is null or ? = 1))${gruppen.length ? ` or an in (${gruppen.map(() => '?').join(',')})` : ''}) order by rev limit 200`,
      )
      .all(seit, ich, ich, `"${ich}"`, imTeam ? 1 : 0, ...gruppen);
    return {
      rev: zeilen.length ? zeilen[zeilen.length - 1].rev : seit,
      nachrichten: zeilen.map((z) => ({
        id: z.id,
        von: z.von,
        vonName: namen.get(z.von) ?? 'Unbekannt',
        an: z.an,
        anName: z.an === '*' ? 'Alle' : (gruppenNamen.get(z.an) ?? namen.get(z.an) ?? 'Unbekannt'),
        text: z.text ?? '',
        audio: !!z.audio,
        dauerMs: z.dauer_ms ?? 0,
        ...(z.sprache ? { sprache: z.sprache } : {}),
        zeit: z.zeit,
        ...(z.geloescht ? { geloescht: true } : {}),
        ...(z.bezug ? { bezug: z.bezug, bezugTitel: z.bezug_titel ?? '' } : {}),
        ...(z.foto ? { foto: true } : {}),
        ...(z.erwaehnt ? { erwaehnt: json(z.erwaehnt, []) } : {}),
      })),
    };
  }

  if (methode === 'POST' && pfad === '/nachricht') {
    const { an, text, audio, dauerMs, sprache, id: wunschId, foto, fotoTyp, bezug, bezugTitel, erwaehnt, beteiligte } = await koerper();
    // Wiederholtes Senden aus der Warteschlange des Geräts: dieselbe ID liefert dieselbe Nachricht,
    // es entsteht keine doppelte.
    if (wunschId !== undefined) {
      if (typeof wunschId !== 'string' || !ID.test(wunschId)) throw new NachrichtFehler(400, 'Ungültige Nachrichten-ID');
      const da = db.prepare('select rev, von from nachrichten where id = ?').get(wunschId);
      if (da) {
        if (da.von !== ich) throw new NachrichtFehler(409, 'Nachrichten-ID schon vergeben');
        return { id: wunschId, rev: da.rev };
      }
    }
    const b = bezug === undefined || bezug === null || bezug === '' ? null : bezug;
    if (b !== null && (typeof b !== 'string' || !BEZUG.test(b))) throw new NachrichtFehler(400, 'Ungültiger Bezug');
    if (b && !imTeam) throw new NachrichtFehler(403, 'Nachrichten zu Kunden, Projekten und Terminen schreibt nur das Team.');
    const gruppe = typeof an === 'string' && an.startsWith('g:') ? db.prepare('select * from nachricht_gruppen where id = ? and geloescht = 0').get(an.slice(2)) : undefined;
    if (typeof an !== 'string' || (an !== '*' && !gruppe && !db.prepare('select 1 from mitarbeiter where id = ? and aktiv = 1').get(an))) {
      throw new NachrichtFehler(400, 'Unbekannter Empfänger');
    }
    const mitglieder = gruppe ? json(gruppe.mitglieder, []) : [];
    if (gruppe && !mitglieder.includes(ich) && !verwalter) throw new NachrichtFehler(403, 'In diese Gruppe schreiben nur ihre Mitglieder.');
    const t = typeof text === 'string' ? text.trim().slice(0, 4000) : '';
    const a = typeof audio === 'string' && audio.length ? audio : null;
    const f = typeof foto === 'string' && foto.length ? foto : null;
    if (!t && !a && !f) throw new NachrichtFehler(400, 'Nachricht ist leer');
    if (a && (a.length > AUDIO_MAX || !/^[A-Za-z0-9+/=]+$/.test(a))) throw new NachrichtFehler(413, 'Sprachnachricht zu lang');
    if (f && (f.length > FOTO_MAX || !/^[A-Za-z0-9+/=]+$/.test(f))) throw new NachrichtFehler(413, 'Foto zu groß');
    // Erwähnte und Beteiligte: nur aktive Leute; bei einem Vorgang nur das Team (Gäste sehen keine Kundendaten).
    const erlaubt = new Set(
      db
        .prepare("select id, rolle from mitarbeiter where aktiv = 1 and rolle != 'empfaenger'")
        .all()
        .filter((m) => !b || TEAM.includes(m.rolle))
        .map((m) => m.id),
    );
    const auswahl = (x) => [...new Set((Array.isArray(x) ? x : []).filter((v) => typeof v === 'string' && erlaubt.has(v) && v !== ich))].slice(0, 50);
    const erw = auswahl(erwaehnt);
    const id = wunschId ?? `nm_${randomBytes(8).toString('hex')}`;
    const titel = b ? (typeof bezugTitel === 'string' ? bezugTitel.trim().slice(0, 120) : '') : null;
    const r = db
      .prepare('insert into nachrichten (id, von, an, text, audio, dauer_ms, zeit, sprache, bezug, bezug_titel, foto, foto_typ, erwaehnt) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        id,
        ich,
        an,
        t || null,
        a,
        Number.isFinite(dauerMs) ? Math.round(dauerMs) : null,
        new Date().toISOString(),
        typeof sprache === 'string' && /^[a-z]{2}$/.test(sprache) ? sprache : null,
        b,
        titel,
        f,
        f ? (FOTO_TYPEN.includes(fotoTyp) ? fotoTyp : 'image/jpeg') : null,
        erw.length ? JSON.stringify(erw) : null,
      );
    // Push an die Empfänger: an alle (ohne Absender und ohne Angehörige), an die eine Person oder an
    // die Gruppe. Zu einem Vorgang an „Alle“ nur an die Beteiligten — sonst klingelt jedes Handy bei
    // jeder Notiz zu jedem Kunden.
    let ziele;
    if (gruppe) ziele = mitglieder.filter((m) => erlaubt.has(m));
    else if (an !== '*') ziele = [an];
    else if (b) {
      const schreiber = db.prepare('select distinct von from nachrichten where bezug = ? and geloescht = 0').all(b).map((z) => z.von);
      ziele = [...schreiber.filter((m) => erlaubt.has(m)), ...auswahl(beteiligte)];
    } else ziele = db.prepare("select id from mitarbeiter where aktiv = 1 and rolle != 'empfaenger' and id != ?").all(ich).map((z) => z.id);
    const kurz = t ? t.slice(0, 140) : a ? 'Sprachnachricht' : 'Foto';
    const ort = b ? { url: bezugUrl(b), ...(titel ? { titel: `${wer.mitarbeiter.name} · ${titel}` } : {}) } : gruppe ? { titel: `${wer.mitarbeiter.name} · ${gruppe.name}` } : undefined;
    const normal = [...new Set(ziele)].filter((m) => m !== ich && !erw.includes(m));
    if (normal.length) nachPost(normal, wer.mitarbeiter.name, kurz, ort);
    if (erw.length) nachPost(erw, wer.mitarbeiter.name, kurz, { ...(ort ?? {}), titel: `${wer.mitarbeiter.name} hat Sie erwähnt${titel ? ` · ${titel}` : ''}` });
    return { id, rev: Number(r.lastInsertRowid) };
  }

  if (methode === 'GET' && (audioId || fotoId)) {
    const z = db.prepare('select * from nachrichten where id = ?').get(audioId ?? fotoId);
    if (audioId) {
      if (!z?.audio || !sichtbar(z)) throw new NachrichtFehler(404, 'Keine Aufnahme');
      return { daten: z.audio };
    }
    if (!z?.foto || !sichtbar(z)) throw new NachrichtFehler(404, 'Kein Foto');
    return { daten: z.foto, typ: z.foto_typ ?? 'image/jpeg' };
  }

  if (methode === 'POST' && loeschId) {
    const z = db.prepare('select * from nachrichten where id = ? and geloescht = 0').get(loeschId);
    if (!z) return { ok: true };
    if (z.von !== ich) throw new NachrichtFehler(403, 'Löschen kann nur, wer die Nachricht geschickt hat.');
    db.exec('begin immediate');
    try {
      db.prepare('delete from nachrichten where id = ?').run(loeschId);
      // Bezug und Erwähnte bleiben stehen, damit genau die Geräte davon erfahren, die die Nachricht hatten.
      db.prepare('insert into nachrichten (id, von, an, zeit, geloescht, bezug, erwaehnt) values (?, ?, ?, ?, 1, ?, ?)').run(z.id, z.von, z.an, z.zeit, z.bezug ?? null, z.erwaehnt ?? null);
      db.exec('commit');
    } catch (e) {
      db.exec('rollback');
      throw e;
    }
    return { ok: true };
  }

  if (methode === 'GET' && pfad === '/gruppen') {
    return db
      .prepare('select id, name, mitglieder from nachricht_gruppen where geloescht = 0 order by name')
      .all()
      .map((g) => ({ id: g.id, name: g.name, mitglieder: json(g.mitglieder, []) }))
      .filter((g) => verwalter || g.mitglieder.includes(ich));
  }

  if (methode === 'POST' && (pfad === '/gruppe' || pfad === '/gruppe/loeschen')) {
    if (!verwalter) throw new NachrichtFehler(403, 'Gruppen legt der Verwalter an.');
    const k = (await koerper()) ?? {};
    const jetzt = new Date().toISOString();
    if (pfad === '/gruppe/loeschen') {
      db.prepare('update nachricht_gruppen set geloescht = 1, geaendert = ? where id = ?').run(jetzt, String(k.id ?? ''));
      return { ok: true };
    }
    const name = typeof k.name === 'string' ? k.name.trim().slice(0, 60) : '';
    if (!name) throw new NachrichtFehler(400, 'Bitte einen Namen für die Gruppe eintragen.');
    // Mitglieder nur aus dem Team: Gäste sehen keine Vorgänge, Gruppen sind für die Belegschaft.
    const team = new Set(db.prepare("select id from mitarbeiter where aktiv = 1 and rolle in ('verwalter', 'mitarbeiter')").all().map((m) => m.id));
    const mitglieder = [...new Set((Array.isArray(k.mitglieder) ? k.mitglieder : []).filter((m) => typeof m === 'string' && team.has(m)))];
    if (!mitglieder.length) throw new NachrichtFehler(400, 'Eine Gruppe braucht mindestens ein Mitglied.');
    if (k.id !== undefined) {
      const da = typeof k.id === 'string' ? db.prepare('select 1 from nachricht_gruppen where id = ? and geloescht = 0').get(k.id) : undefined;
      if (!da) throw new NachrichtFehler(404, 'Gruppe nicht gefunden');
      db.prepare('update nachricht_gruppen set name = ?, mitglieder = ?, geaendert = ? where id = ?').run(name, JSON.stringify(mitglieder), jetzt, k.id);
      return { id: k.id };
    }
    const id = `gr_${randomBytes(6).toString('hex')}`;
    db.prepare('insert into nachricht_gruppen (id, name, mitglieder, geaendert) values (?, ?, ?, ?)').run(id, name, JSON.stringify(mitglieder), jetzt);
    return { id };
  }

  throw new NachrichtFehler(404, 'Unbekannter Weg');
}
