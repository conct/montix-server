// Lkw-Parkplätze: Raststätten, Autohöfe, Rastplätze und ausgewiesene Lkw- und Busparkplätze aus
// OpenStreetMap, dazu „frei / wenige frei / alles belegt“, gemeldet von Fahrern.
//
//   GET  /parkplaetze?lat=&lon=            → { plaetze: [...] }, nächste zuerst (ohne Anmeldung)
//   GET  /parkplaetze?q=<Ort oder A 4>     → dasselbe um einen Ort bzw. an einer Autobahn
//        dazu: fahrzeug=lkw|bus|transporter, will=dusche,adblue,…, ids=<id,id>, kasten=süd,west,nord,ost
//   GET  /parkplaetze/info                 → { daten, stand, laender, anzahl }
//   GET  /parkplaetze/karte                → Kartenseite (App: WebView, Browser: iframe)
//   POST /parkplaetze/meldung {platz, stand: frei|wenige|voll, kennung}
//
// Die App fragt immer den zentralen Montix-Server, auch wenn der Betrieb einen eigenen hat: Eine
// Meldung nützt nur, wenn alle Fahrer sie sehen. Datei: `parkplaetze/parkplaetze.sqlite` oder
// MONTIX_PARKPLAETZE, erzeugt mit scripts/parkplaetze-erzeugen.py.
//
// Gespeichert wird von einer Meldung: Platz, Stand, Uhrzeit und eine Prüfsumme der Kennung. Die Kennung
// würfelt die App jeden Tag neu; sie verhindert nur, dass ein Handy mehrfach zählt. Kein Name, kein
// Betrieb, keine Position. Nach 24 Stunden wird gelöscht. Die gesuchte Position wird nicht gespeichert.

import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { suchen } from './adressen.mjs';
import { kachelLayerJs, kachelnDa } from './karte.mjs';

const ORDNER = join(dirname(fileURLToPath(import.meta.url)), 'parkplaetze');
export const parkplatzDatei = () => process.env.MONTIX_PARKPLAETZE ?? join(ORDNER, 'parkplaetze.sqlite');

export const STAENDE = ['frei', 'wenige', 'voll'];
/** So lange gilt eine Meldung; danach sagt sie nichts mehr über den Platz. */
export const GUELTIG_MIN = 120;
/** Meldungen in diesem Abstand zur neuesten entscheiden gemeinsam (Mehrheit). */
const ZUSAMMEN_MIN = 30;
const LOESCHEN_STUNDEN = 24;
const GRENZE = 60;
const GRENZE_KARTE = 400;

const FAHRZEUG = {
  // Raststätten und Rastplätze ohne Angabe bleiben drin (die App schreibt „Lkw nicht eingetragen“ dazu).
  lkw: '(lkw = 1 or (art < 2 and lkw is null)) and (hoehe is null or hoehe >= 4)',
  bus: '(bus = 1 or (art < 2 and bus is null)) and (hoehe is null or hoehe >= 3.8)',
  transporter: '(hoehe is null or hoehe >= 2.8)',
};
const WUENSCHE = {
  toilette: 'toilette = 1', dusche: 'dusche = 1', essen: 'essen = 1', laden: 'laden = 1', tanken: 'tanken = 1',
  adblue: 'adblue = 1', strom: 'strom = 1', licht: 'licht = 1', bewacht: 'bewacht = 1', kostenlos: 'gebuehr = 0',
};

export class ParkFehler extends Error {
  constructor(status, text) {
    super(text);
    this.status = status;
  }
}

let offen = null;
/** Datei lesend öffnen; nach einem Austausch (neuer Stand) neu öffnen. */
function datenbank() {
  const pfad = parkplatzDatei();
  if (!existsSync(pfad)) return null;
  const mtime = statSync(pfad).mtimeMs;
  if (offen && offen.pfad === pfad && offen.mtime === mtime) return offen.db;
  offen?.db.close();
  offen = { pfad, mtime, db: new DatabaseSync(pfad, { readOnly: true }) };
  return offen.db;
}

export function parkplatzInfo() {
  const db = datenbank();
  if (!db) return { daten: false };
  const m = Object.fromEntries(db.prepare('select schluessel, wert from meta').all().map((z) => [z.schluessel, z.wert]));
  return { daten: true, stand: m.stand ?? null, laender: (m.laender ?? '').split(',').filter(Boolean), anzahl: db.prepare('select count(*) as n from platz').get().n };
}

const meter = (la, lo, lb, lp) => Math.round(Math.hypot((lb - la) * 111_320, (lp - lo) * 111_320 * Math.cos((la * Math.PI) / 180)));

function punkt(lat, lon) {
  if (lat == null || lon == null || lat === '' || lon === '') return null;
  const p = { lat: Number(lat), lon: Number(lon) };
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon) || Math.abs(p.lat) > 85 || Math.abs(p.lon) > 180) throw new ParkFehler(400, 'Ungültige Position.');
  return p;
}

export function erstelleParkplaetze(ordner, { jetzt = () => Date.now() } = {}) {
  const db = new DatabaseSync(ordner === ':memory:' ? ':memory:' : join(ordner, 'parkplatz-meldungen.db'));
  db.exec(`create table if not exists meldung (platz text not null, wer text not null, stand text not null, zeit integer not null, primary key (platz, wer));
    create index if not exists meldung_zeit on meldung (zeit)`);
  const holen = db.prepare('select stand, zeit from meldung where platz = ? and zeit > ? order by zeit desc');
  const aufraeumen = () => db.prepare('delete from meldung where zeit < ?').run(jetzt() - LOESCHEN_STUNDEN * 3_600_000);

  /** Aktueller Stand eines Platzes: Mehrheit der Meldungen rund um die neueste, bei Gleichstand die neueste. */
  function belegung(platz) {
    const alle = holen.all(platz, jetzt() - GUELTIG_MIN * 60_000);
    if (!alle.length) return null;
    const frisch = alle.filter((m) => alle[0].zeit - m.zeit <= ZUSAMMEN_MIN * 60_000);
    const zahl = (s) => frisch.filter((m) => m.stand === s).length;
    const stand = frisch.map((m) => m.stand).reduce((a, b) => (zahl(b) > zahl(a) ? b : a));
    return { stand, zeit: new Date(frisch.find((m) => m.stand === stand).zeit).toISOString(), anzahl: zahl(stand) };
  }

  const ausgabe = (p, von) => ({
    id: p.id, art: ['raststaette', 'rastplatz', 'parkplatz'][p.art], name: p.name, land: p.land.toUpperCase(), ort: p.ort, strasse: p.strasse, seite: p.seite,
    lat: p.lat, lon: p.lon, ...(von ? { meter: meter(von.lat, von.lon, p.lat, p.lon) } : {}),
    lkw: p.lkw, lkwPlaetze: p.lkw_plaetze, bus: p.bus, busPlaetze: p.bus_plaetze, hoehe: p.hoehe, gebuehr: p.gebuehr,
    toilette: p.toilette, dusche: p.dusche, essen: p.essen, laden: p.laden, tanken: p.tanken, adblue: p.adblue, strom: p.strom, licht: p.licht, bewacht: p.bewacht,
    offen: p.offen, telefon: p.telefon, web: p.web, betreiber: p.betreiber, belegung: belegung(p.id),
  });

  function liste(suche) {
    const d = datenbank();
    if (!d) throw new ParkFehler(503, 'Die Parkplätze sind auf diesem Server nicht eingerichtet.');
    const wo = [];
    if (suche.get('fahrzeug') in FAHRZEUG) wo.push(FAHRZEUG[suche.get('fahrzeug')]);
    for (const w of (suche.get('will') ?? '').split(',')) if (Object.hasOwn(WUENSCHE, w)) wo.push(WUENSCHE[w]);
    const alle = (bedingung, ...werte) => d.prepare(`select * from platz where ${[bedingung, ...wo].join(' and ')}`).all(...werte);
    const von = punkt(suche.get('lat'), suche.get('lon'));

    if (suche.has('ids')) {
      const ids = suche.get('ids').split(',').filter((i) => /^[nwr]\d{1,15}$/.test(i)).slice(0, 100);
      if (!ids.length) return { plaetze: [] };
      wo.length = 0;
      return { plaetze: alle(`id in (${ids.map(() => '?').join(',')})`, ...ids).map((p) => ausgabe(p, von)) };
    }
    if (suche.has('kasten')) {
      const k = suche.get('kasten').split(',').map(Number);
      if (k.length !== 4 || k.some((x) => !Number.isFinite(x))) throw new ParkFehler(400, 'Ungültiger Kartenausschnitt.');
      const p = alle('lat between ? and ? and lon between ? and ?', k[0], k[2], k[1], k[3]);
      // Zu viele für den Ausschnitt: große zuerst (Raststätten, dann nach Lkw-Plätzen).
      const kurz = p.length > GRENZE_KARTE ? p.sort((a, b) => a.art - b.art || (b.lkw_plaetze ?? 0) - (a.lkw_plaetze ?? 0)).slice(0, GRENZE_KARTE) : p;
      return { plaetze: kurz.map((x) => ausgabe(x)), mehr: p.length > GRENZE_KARTE };
    }

    const text = (suche.get('q') ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const autobahn = text.match(/^([a-z])\s?(\d{1,3})$/i);
    if (autobahn) {
      const ref = `${autobahn[1].toUpperCase()}${autobahn[2]}`;
      const p = alle("replace(upper(strasse), ' ', '') = ?", ref).map((x) => ausgabe(x, von));
      p.sort((a, b) => (von ? a.meter - b.meter : a.lat - b.lat));
      return { plaetze: p.slice(0, 200), um: `${ref[0]} ${ref.slice(1)}` };
    }
    let mitte = von;
    let um = null;
    if (text) {
      const ort = text.length >= 2 ? suchen(text, { grenze: 1 })[0] : null;
      // Eine Stadt geht vor; sonst erst der Name eines Platzes („Dresdner Tor“), dann Straße oder Adresse.
      if (ort?.art !== 2) {
        const p = alle("name like ? escape '\\'", `%${text.replace(/[\\%_]/g, '\\$&')}%`).map((x) => ausgabe(x, von));
        if (p.length || !ort) return { plaetze: p.sort((x, y) => (x.meter ?? 0) - (y.meter ?? 0)).slice(0, GRENZE), um: null };
      }
      mitte = ort;
      um = ort.text;
    }
    if (!mitte) throw new ParkFehler(400, 'Position oder Ort fehlt.');
    // Umkreis so weit öffnen, bis genug da ist (höchstens 150 km).
    for (const km of [30, 75, 150]) {
      const dLat = km / 111.32;
      const dLon = dLat / Math.cos((mitte.lat * Math.PI) / 180);
      const p = alle('lat between ? and ? and lon between ? and ?', mitte.lat - dLat, mitte.lat + dLat, mitte.lon - dLon, mitte.lon + dLon)
        .map((x) => ({ x, m: meter(mitte.lat, mitte.lon, x.lat, x.lon) }))
        .filter((e) => e.m <= km * 1000)
        .sort((a, b) => a.m - b.m);
      if (p.length >= 25 || km === 150) return { plaetze: p.slice(0, GRENZE).map((e) => ausgabe(e.x, mitte)), um };
    }
  }

  function melden({ platz, stand, kennung } = {}) {
    if (typeof platz !== 'string' || !STAENDE.includes(stand) || typeof kennung !== 'string' || !/^[\w-]{16,64}$/.test(kennung)) throw new ParkFehler(400, 'Angaben unvollständig.');
    if (!datenbank()?.prepare('select 1 from platz where id = ?').get(platz)) throw new ParkFehler(404, 'Diesen Parkplatz gibt es nicht.');
    aufraeumen();
    const wer = createHash('sha256').update(`${platz}|${kennung}`).digest('hex').slice(0, 24);
    db.prepare('insert into meldung values (?,?,?,?) on conflict (platz, wer) do update set stand = excluded.stand, zeit = excluded.zeit').run(platz, wer, stand, jetzt());
    return { belegung: belegung(platz) };
  }

  return { liste, melden, aufraeumen, schliessen: () => db.close() };
}

/**
 * Karte aller Parkplätze. Meldet das Antippen an die App (WebView) bzw. die Seite außen herum (iframe):
 * { parkplatz: '<id>' }. Texte kommen fertig übersetzt aus der App nicht mit — die Seite kennt fünf Sprachen.
 */
const WORTE = {
  de: { frei: 'Frei', wenige: 'Wenige frei', voll: 'Alles belegt', ohne: 'Keine Meldung', naeher: 'Bitte näher heranzoomen, hier liegen mehr Plätze als angezeigt.', netz: 'Keine Verbindung', plaetze: 'Lkw-Plätze', name: { raststaette: 'Raststätte', rastplatz: 'Rastplatz', parkplatz: 'Parkplatz' } },
  en: { frei: 'Free', wenige: 'Few left', voll: 'Full', ohne: 'No report', naeher: 'Please zoom in, there are more places here than shown.', netz: 'No connection', plaetze: 'truck spaces', name: { raststaette: 'Service area', rastplatz: 'Rest area', parkplatz: 'Car park' } },
  pl: { frei: 'Wolne', wenige: 'Mało wolnych', voll: 'Wszystko zajęte', ohne: 'Brak zgłoszeń', naeher: 'Przybliż mapę, jest tu więcej miejsc niż widać.', netz: 'Brak połączenia', plaetze: 'miejsc dla ciężarówek', name: { raststaette: 'MOP z usługami', rastplatz: 'Miejsce odpoczynku', parkplatz: 'Parking' } },
  cs: { frei: 'Volno', wenige: 'Málo volných', voll: 'Vše obsazeno', ohne: 'Žádné hlášení', naeher: 'Přibližte mapu, je zde více míst, než je zobrazeno.', netz: 'Bez připojení', plaetze: 'míst pro kamiony', name: { raststaette: 'Motorest', rastplatz: 'Odpočívka', parkplatz: 'Parkoviště' } },
  ru: { frei: 'Свободно', wenige: 'Мало мест', voll: 'Всё занято', ohne: 'Нет сообщений', naeher: 'Приблизьте карту: здесь больше стоянок, чем показано.', netz: 'Нет соединения', plaetze: 'мест для грузовиков', name: { raststaette: 'Зона сервиса', rastplatz: 'Место отдыха', parkplatz: 'Парковка' } },
};

export function parkplatzKarte(suche) {
  const w = WORTE[Object.hasOwn(WORTE, suche.get('sprache') ?? '') ? suche.get('sprache') : 'de'];
  const von = punkt(suche.get('lat'), suche.get('lon'));
  const filter = new URLSearchParams();
  if (suche.get('fahrzeug') in FAHRZEUG) filter.set('fahrzeug', suche.get('fahrzeug'));
  const will = (suche.get('will') ?? '').split(',').filter((x) => Object.hasOwn(WUENSCHE, x));
  if (will.length) filter.set('will', will.join(','));
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Montix – Lkw-Parkplätze</title>
<link rel="stylesheet" href="../karte/leaflet.css"><script src="../karte/leaflet.js"></script>${kachelnDa() ? '<script src="../karte/protomaps-leaflet.js"></script>' : ''}
<style>html,body{margin:0;height:100%;font-family:system-ui,sans-serif}#karte{position:absolute;inset:0}#mehr{position:absolute;z-index:1000;top:8px;left:8px;right:8px;background:#fff;border-radius:10px;padding:8px 12px;box-shadow:0 1px 4px #0003;font-size:14px}#legende{position:absolute;z-index:1000;left:8px;bottom:22px;background:#fffffff0;border-radius:10px;padding:6px 10px;font-size:12px;box-shadow:0 1px 4px #0003}#legende i{display:inline-block;width:11px;height:11px;border-radius:50%;margin:0 5px 0 0;vertical-align:-1px}#legende span{display:block;margin:2px 0}.p{width:26px;height:26px;border-radius:8px;border:2px solid #fff;box-shadow:0 1px 4px #0006;color:#fff;font:700 15px/26px system-ui;text-align:center;box-sizing:content-box}.leaflet-tooltip{font-size:13px}</style></head>
<body><div id="karte"></div><div id="mehr" hidden></div><div id="legende"></div>
<script>(function(){
var W=${JSON.stringify(w)},F={frei:'#2E7D32',wenige:'#B26A00',voll:'#C0392B',ohne:'#47617A'};
var m=L.map('karte',{zoomControl:false}).setView([${von ? `${von.lat},${von.lon}` : '51.1,10.4'}],${von ? 10 : 6});L.control.zoom({position:'bottomright'}).addTo(m);
${kachelLayerJs('..')}
${von ? `L.circleMarker([${von.lat},${von.lon}],{radius:8,color:'#fff',weight:3,fillColor:'#208AEF',fillOpacity:1}).addTo(m);` : ''}
document.getElementById('legende').innerHTML=['frei','wenige','voll','ohne'].map(function(s){return '<span><i style="background:'+F[s]+'"></i>'+W[s]+'</span>'}).join('');
var g=L.layerGroup().addTo(m),h=document.getElementById('mehr'),nr=0,uhr=null;
function e(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function hinweis(t){h.hidden=!t;h.textContent=t||''}
function waehlen(id){var n=JSON.stringify({parkplatz:id});if(window.ReactNativeWebView)window.ReactNativeWebView.postMessage(n);else if(parent!==window)parent.postMessage(n,'*')}
function laden(){var b=m.getBounds(),i=++nr;fetch('../parkplaetze?${filter.size ? `${filter}&` : ''}kasten='+[b.getSouth(),b.getWest(),b.getNorth(),b.getEast()].map(function(x){return x.toFixed(4)}).join(','),{cache:'no-store'}).then(function(r){if(!r.ok)throw 0;return r.json()}).then(function(d){
if(i!==nr)return;g.clearLayers();hinweis(d.mehr?W.naeher:'');
d.plaetze.forEach(function(p){var s=p.belegung?p.belegung.stand:'ohne';
var z=['<b>'+e(p.name||W.name[p.art]+(p.ort?' '+p.ort:''))+'</b>'+(p.strasse?' · '+e(p.strasse):''),W[s]+(p.belegung?' · '+new Date(p.belegung.zeit).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'')];
if(p.lkwPlaetze)z.push(p.lkwPlaetze+' '+W.plaetze);
L.marker([p.lat,p.lon],{icon:L.divIcon({html:'<div class="p" style="background:'+F[s]+'">P</div>',className:'',iconSize:[30,30],iconAnchor:[15,15],tooltipAnchor:[0,-14]})}).bindTooltip(z.join('<br>'),{direction:'top'}).on('click',function(){waehlen(p.id)}).addTo(g)});
}).catch(function(){if(i===nr)hinweis(W.netz)})}
m.on('moveend',function(){clearTimeout(uhr);uhr=setTimeout(laden,250)});laden();setInterval(laden,120000);
})();</script></body></html>`;
}

/** true, wenn die Anfrage beantwortet ist. `bremse(art, grenze)` zählt je Netz und Tag und wirft 429. */
export async function parkplaetzeWeg(req, res, pfad, { url, parkplaetze, antwort, koerper, bremse }) {
  if (pfad !== '/parkplaetze' && !pfad.startsWith('/parkplaetze/')) return false;
  const lesen = req.method === 'GET' || req.method === 'HEAD';
  if (lesen && pfad === '/parkplaetze/info') antwort(res, 200, parkplatzInfo());
  else if (lesen && pfad === '/parkplaetze/karte') {
    const html = parkplatzKarte(url.searchParams);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
    res.end(html);
  } else if (lesen && pfad === '/parkplaetze') {
    bremse('p', 5000);
    antwort(res, 200, parkplaetze.liste(url.searchParams));
  } else if (req.method === 'POST' && pfad === '/parkplaetze/meldung') {
    // Mobilfunk teilt sich Adressen, darum nicht zu knapp; ein Handy zählt je Platz nur einmal.
    bremse('pm', 200);
    antwort(res, 200, parkplaetze.melden(await koerper(req)));
  } else return false;
  return true;
}
