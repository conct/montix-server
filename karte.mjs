// Karten selbst ausliefern — ohne unpkg.com und ohne Kachelserver von OpenStreetMap.
//
//   GET /karte/leaflet.js, /karte/leaflet.css, /karte/protomaps-leaflet.js  → Bibliotheken (liegen im Repository)
//   GET /karte/karte.pmtiles   → Kartendaten (Protomaps, aus OpenStreetMap), mit Range-Anfragen
//   GET /karte/info            → { kacheln: true|false }  ob dieser Server Kartendaten hat
//
// Die Kartendatei ist mehrere GB groß und steht nicht im Repository. Sie liegt neben diesem
// Modul in `karte/karte.pmtiles` (oder unter MONTIX_KARTE). Ein eigener Server holt sie am
// einfachsten fertig vom Montix-Server (fortsetzbar, nur wenn es einen neueren Stand gibt):
//
//   node verwalten.mjs karte
//
// Selbst erzeugen geht mit dem Programm pmtiles:
//
//   pmtiles extract https://build.protomaps.com/<JJJJMMTT>.pmtiles karte.pmtiles --region=karte/sieben-laender.geojson --maxzoom=15
//
// (Sieben Länder wie die Adresssuche, etwa 13 GB; nur Deutschland: --bbox=5.86,47.27,15.04,55.06.) Fehlt die Datei — etwa auf einem eigenen
// Server eines Betriebs —, meldet /karte/info `kacheln: false`, und die Seiten nehmen die Kacheln
// von OpenStreetMap (steht so in der Datenschutzerklärung).

import { createReadStream, createWriteStream, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { datenStand } from './datenstand-wert.mjs';

const ORDNER = join(dirname(fileURLToPath(import.meta.url)), 'karte');
const BIBLIOTHEKEN = { 'leaflet.js': 'text/javascript; charset=utf-8', 'leaflet.css': 'text/css; charset=utf-8', 'protomaps-leaflet.js': 'text/javascript; charset=utf-8' };

export const kartenDatei = () => process.env.MONTIX_KARTE ?? join(ORDNER, 'karte.pmtiles');
export const kachelnDa = () => existsSync(kartenDatei());
/** Woher `node verwalten.mjs karte` die Datei holt. */
export const KARTE_QUELLE = process.env.MONTIX_KARTE_QUELLE ?? 'https://montix.feif.space/karte/karte.pmtiles';

const mb = (n) => `${(n / 1e6).toFixed(0)} MB`;

/**
 * Kartendatei von `quelle` holen: fortsetzbar (Teil liegt als `<ziel>.teil`), nichts tun, wenn der
 * Stand (ETag) schon da ist. Die fertige Datei ersetzt die alte erst am Ende — der Dienst läuft
 * währenddessen mit der alten weiter.
 */
export function karteHolen(optionen = {}) {
  return dateiHolen({ quelle: KARTE_QUELLE, ziel: kartenDatei(), was: 'Kartendatei', ...optionen });
}

/** Große Datei (Karte, Adressen) fortsetzbar holen; siehe karteHolen. */
export async function dateiHolen({ quelle, ziel, was = 'Datei', holen = fetch, melden = console.log }) {
  const kopf = await holen(quelle, { headers: { range: 'bytes=0-0' } });
  if (kopf.status !== 206 && kopf.status !== 200) throw new Error(`${quelle} antwortet mit ${kopf.status}`);
  const gesamt = Number(String(kopf.headers.get('content-range') ?? '').split('/')[1] ?? kopf.headers.get('content-length'));
  const etag = kopf.headers.get('etag') ?? '';
  await kopf.body?.cancel();
  if (!Number.isFinite(gesamt) || gesamt <= 0) throw new Error('Größe der Kartendatei unbekannt');
  const merk = `${ziel}.etag`;
  // Gleiche Größe ohne Merkzettel (z. B. von Hand abgelegt): als aktuell nehmen und merken.
  if (existsSync(ziel) && statSync(ziel).size === gesamt && !existsSync(merk)) writeFileSync(merk, etag);
  if (existsSync(ziel) && statSync(ziel).size === gesamt && existsSync(merk) && readFileSync(merk, 'utf8') === etag) {
    melden(`${was} ist aktuell (${mb(gesamt)}).`);
    return { neu: false, groesse: gesamt };
  }
  const teil = `${ziel}.teil`;
  const teilMerk = `${teil}.etag`;
  // Ein Teil von einem anderen Stand taugt nicht zum Fortsetzen.
  if (existsSync(teil) && (!existsSync(teilMerk) || readFileSync(teilMerk, 'utf8') !== etag)) rmSync(teil);
  writeFileSync(teilMerk, etag);
  let start = existsSync(teil) ? statSync(teil).size : 0;
  if (start > gesamt) {
    rmSync(teil);
    start = 0;
  }
  melden(start ? `Setze fort bei ${mb(start)} von ${mb(gesamt)} …` : `Lade ${mb(gesamt)} von ${quelle} …`);
  if (start < gesamt) {
    const r = await holen(quelle, { headers: { range: `bytes=${start}-`, ...(etag ? { 'if-range': etag } : {}) } });
    if (r.status === 200) start = 0;
    else if (r.status !== 206) throw new Error(`${quelle} antwortet mit ${r.status}`);
    const aus = createWriteStream(teil, { flags: start ? 'a' : 'w' });
    // Schreibfehler (Platte voll, Kontingent) als verständliche Meldung statt Absturz.
    let schreibfehler = null;
    aus.on('error', (e) => (schreibfehler = e));
    let da = start;
    let schritt = 0;
    for await (const stueck of r.body) {
      if (schreibfehler) break;
      if (!aus.write(stueck)) await new Promise((ok) => (schreibfehler ? ok() : aus.once('drain', ok)));
      if (schreibfehler) break;
      da += stueck.length;
      const p = Math.floor((da / gesamt) * 20);
      if (p > schritt) {
        schritt = p;
        melden(`  ${p * 5} % (${mb(da)})`);
      }
    }
    if (!schreibfehler) await new Promise((ok) => aus.end(ok));
    if (schreibfehler) {
      aus.destroy();
      const voll = ['ENOSPC', 'EDQUOT'].includes(schreibfehler.code) || schreibfehler.errno === -122 || schreibfehler.errno === -28;
      rmSync(teil, { force: true });
      rmSync(teilMerk, { force: true });
      throw new Error(voll ? `Kein Platz für ${mb(gesamt)} (Platte oder Kontingent voll). Der angefangene Teil ist gelöscht.` : `Schreiben ging nicht: ${schreibfehler.message}`);
    }
  }
  const groesse = statSync(teil).size;
  if (groesse !== gesamt) throw new Error(`Unvollständig (${mb(groesse)} von ${mb(gesamt)}) — noch einmal aufrufen, es geht dort weiter.`);
  renameSync(teil, ziel);
  writeFileSync(merk, etag);
  rmSync(teilMerk, { force: true });
  melden(`Fertig: ${ziel} (${mb(gesamt)}). Der Dienst nutzt sie sofort, ohne Neustart.`);
  return { neu: true, groesse: gesamt };
}

export function dateiSenden(req, res, datei, typ, cache) {
  const st = statSync(datei);
  const kopf = {
    'content-type': typ,
    'accept-ranges': 'bytes',
    'cache-control': cache,
    etag: `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`,
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'content-length, content-range, etag, accept-ranges',
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  if (m && (m[1] !== '' || m[2] !== '')) {
    let start;
    let ende;
    if (m[1] === '') {
      start = Math.max(0, st.size - Number(m[2]));
      ende = st.size - 1;
    } else {
      start = Number(m[1]);
      ende = m[2] === '' ? st.size - 1 : Math.min(Number(m[2]), st.size - 1);
    }
    if (start > ende || start >= st.size) {
      res.writeHead(416, { ...kopf, 'content-range': `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, { ...kopf, 'content-range': `bytes ${start}-${ende}/${st.size}`, 'content-length': ende - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return void createReadStream(datei, { start, end: ende }).pipe(res);
  }
  res.writeHead(200, { ...kopf, 'content-length': st.size });
  if (req.method === 'HEAD') return res.end();
  createReadStream(datei).pipe(res);
}

/** true, wenn die Anfrage beantwortet ist. */
export function karteWeg(req, res, pfad) {
  if (!pfad.startsWith('/karte/') || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  const name = pfad.slice('/karte/'.length);
  if (name === 'info') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'max-age=300', 'access-control-allow-origin': '*' });
    const da = kachelnDa();
    const neu = datenStand.karte?.neu ?? (da ? false : 'fehlt');
    res.end(JSON.stringify(da ? { kacheln: true, stand: statSync(kartenDatei()).mtime.toISOString().slice(0, 10), neu, ...(neu ? { holen: 'node verwalten.mjs karte' } : {}) } : { kacheln: false, neu, holen: 'node verwalten.mjs karte' }));
    return true;
  }
  if (BIBLIOTHEKEN[name]) {
    dateiSenden(req, res, join(ORDNER, name), BIBLIOTHEKEN[name], 'public, max-age=604800');
    return true;
  }
  if (name === 'karte.pmtiles') {
    if (!kachelnDa()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' });
      res.end('Keine Kartendaten auf diesem Server');
      return true;
    }
    dateiSenden(req, res, kartenDatei(), 'application/octet-stream', 'public, max-age=86400');
    return true;
  }
  return false;
}

/**
 * Fahrzeugsymbole (Lkw, Zug, Schiff), gleiche Zeichnung wie src/features/touren/symbole.ts. Definiert
 * im Browser `fz(mittel, farbe, rand)` → L.divIcon. Bei Änderungen beide anpassen.
 */
export const FAHRZEUG_JS = `var FZ={lkw:'<path d="M1.5 6h12.5v10H1.5z M14 9h4.6l3.9 4.2V16H14z"/><circle cx="5.5" cy="17.5" r="2.2"/><circle cx="17.5" cy="17.5" r="2.2"/>',bahn:'<path fill-rule="evenodd" d="M6.5 2.5h11a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-11a3 3 0 0 1-3-3v-10a3 3 0 0 1 3-3zM6 5.5v4.5h12V5.5zM7.5 13.5a1.3 1.3 0 1 0 0 .1zM16.5 13.5a1.3 1.3 0 1 0 0 .1z"/><path d="M7.5 19h2.2l-1.8 3H5.4zM14.3 19h2.2l2.1 3h-2.5z"/>',schiff:'<path d="M1.5 14h21l-3.4 6.5H4.9z M5 9h4v4H5z M10 9h4v4h-4z M15 9h4v4h-4z M10 4.5h4v4h-4z"/>'};
function fz(v,f,r){return L.divIcon({className:'',iconSize:[32,32],iconAnchor:[16,16],tooltipAnchor:[0,-14],html:'<div style="width:32px;height:32px;border-radius:50%;background:'+f+';border:3px solid '+r+';box-sizing:border-box;display:flex;align-items:center;justify-content:center;box-shadow:0 1px 4px rgba(0,0,0,.35)"><svg viewBox="0 0 24 24" width="18" height="18" fill="#fff">'+(FZ[v]||FZ.lkw)+'</svg></div>'})}`;

/**
 * Script-Teil für eine Seite mit Leaflet-Karte `m` (schon erzeugt): eigene Kacheln, wenn der Server
 * sie hat, sonst OpenStreetMap. `basis` ist der Pfad zum Dienst aus Sicht der Seite (z. B. '..').
 */
export function kachelLayerJs(basis) {
  return kachelnDa()
    ? `protomapsL.leafletLayer({url:'${basis}/karte/karte.pmtiles',flavor:'light',lang:'de',attribution:'© OpenStreetMap · Protomaps'}).addTo(m);`
    : `L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:17,attribution:'© OpenStreetMap'}).addTo(m);`;
}
