// Herkunft einer Anfrage und Abwehr bekannter Angriffsmuster (Lehren aus dem Angriff auf CHOOZY, Dezember 2026).
//
//   herkunft(req)            → echte Adresse des Aufrufers: der LETZTE Eintrag in X-Forwarded-For (den hängt der
//                              eigene Proxy an; alles davor kann der Aufrufer selbst hineinschreiben), sonst die
//                              Adresse der Verbindung.
//   netz(adresse)            → Schlüssel für Bremsen: IPv4 die volle Adresse, IPv6 das /64-Netz (ein Anschluss
//                              bekommt ein ganzes /64 und kann darin beliebig wechseln).
//   angriffsmuster(url)      → Name des Musters in Pfad oder Query (Pfadsprünge, Nullbyte, jndi, Skript, SQL,
//                              Rückrufdienste für SSRF) oder null. Montix selbst schickt so etwas nie.
//   oeffentlich(host)        → wirft, wenn der Name auf eine lokale oder private Adresse zeigt (gegen SSRF:
//                              Mailserver und Server der Spedition sollen im Internet stehen). Abschaltbar für
//                              eigene Server im Firmennetz mit MONTIX_NETZ_INTERN=an.
//   kannPostEmpfangen(mail)  → false, wenn die Domain nicht existiert, keinen MX hat oder einen Null-MX (RFC 7505).
//                              Antwortet das DNS nicht binnen 2,5 s, gilt die Adresse als gut.

import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';

const ohneV4Hülle = (a) => String(a ?? '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');

export function herkunft(req) {
  const direkt = ohneV4Hülle(req.socket?.remoteAddress);
  // X-Forwarded-For nur glauben, wenn die Verbindung von einem Proxy im eigenen Netz kommt (leda: Webserver
  // auf demselben Rechner). Wer den Dienst direkt erreicht, könnte den Kopf sonst frei erfinden.
  if (direkt && !privat(direkt)) return direkt;
  const kette = String(req.headers?.['x-forwarded-for'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return kette.length ? ohneV4Hülle(kette[kette.length - 1]) : direkt;
}

/** IPv6 auf die ersten vier Gruppen (/64), IPv4 unverändert. */
export function netz(adresse) {
  const a = String(adresse ?? '');
  if (isIP(a) !== 6) return a;
  const [vorn, hinten = ''] = a.toLowerCase().split('::');
  const v = vorn ? vorn.split(':') : [];
  const h = hinten ? hinten.split(':') : [];
  const gruppen = a.includes('::') ? [...v, ...Array(8 - v.length - h.length).fill('0'), ...h] : v;
  return `${gruppen.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

const MUSTER = [
  ['pfadsprung', /(?:^|[/\\])\.\.(?:[/\\]|$)/],
  ['nullbyte', /\0/],
  ['systemdatei', /\/etc\/(?:passwd|shadow|hosts)|win\.ini|\/proc\/self/i],
  ['jndi', /\$\{\s*jndi/i],
  ['skript', /<\s*script|javascript:/i],
  ['sql', /\bunion\s+(?:all\s+)?select\b|\bor\s+1\s*=\s*1\b|\bsleep\s*\(\s*\d/i],
  ['rueckruf', /webhook\.site|burpcollaborator|\.oast\.|oastify|interact\.sh|requestbin|pipedream\.net/i],
  ['mongo', /\[\$(?:ne|gt|gte|lt|lte|regex|exists|eq|where|in|nin)\]/i],
];

/** Musterprüfung über den rohen und den dekodierten Pfad samt Query. */
export function angriffsmuster(rohUrl) {
  const roh = String(rohUrl ?? '');
  let klar = roh;
  try {
    klar = decodeURIComponent(roh.replace(/\+/g, ' '));
  } catch {
    return 'kodierung';
  }
  for (const [name, re] of MUSTER) if (re.test(roh) || re.test(klar)) return name;
  return null;
}

function privat(ip) {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v === '::' || v === '::1') return true;
  const gemappt = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (gemappt) return privat(gemappt[1]);
  return /^(?:fc|fd|fe[89ab]|ff)/.test(v) || v.startsWith('64:ff9b:') || v.startsWith('2001:db8:');
}

export class NetzFehler extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

/** Wirft NetzFehler, wenn `host` (Name oder Adresse) ins lokale oder private Netz zeigt. */
export async function oeffentlich(host, { umgebung = process.env, suchen = dns.lookup } = {}) {
  if (umgebung.MONTIX_NETZ_INTERN === 'an') return;
  const h = String(host ?? '').replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) throw new NetzFehler(`${host}: Diese Adresse liegt nicht im Internet.`);
  let adressen;
  try {
    adressen = isIP(h) ? [{ address: h }] : await suchen(h, { all: true, verbatim: true });
  } catch {
    throw new NetzFehler(`${host}: Diesen Server gibt es nicht.`);
  }
  if (!adressen.length || adressen.some((a) => privat(a.address))) throw new NetzFehler(`${host}: Diese Adresse liegt nicht im Internet.`);
}

/** false nur bei sicherem Befund (Domain fehlt, kein MX, Null-MX); DNS-Ausfall oder > 2,5 s → true. */
export async function kannPostEmpfangen(mail, { mx = dns.resolveMx, wartezeit = 2500 } = {}) {
  const domain = String(mail ?? '').split('@').pop()?.trim().toLowerCase();
  if (!domain) return false;
  const frage = mx(domain).then(
    (liste) => liste.some((e) => e.exchange && e.exchange !== '.'),
    (e) => (['ENOTFOUND', 'ENODATA', 'NXDOMAIN'].includes(e?.code) ? false : true),
  );
  const zeit = new Promise((ok) => setTimeout(() => ok(true), wartezeit).unref?.());
  return Promise.race([frage, zeit]);
}
