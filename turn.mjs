// Verbindungsserver für die Anrufe in Montix (WebRTC), übernommen aus ForSafe (server/src/lib/turn.ts).
//
// STUN reicht in vielen WLANs. Im Mobilfunk sitzen Handys aber oft hinter symmetrischem NAT, dann
// kommt ohne TURN-Relay kein Ton zustande. Uberspace öffnet keine eigenen UDP-/TCP-Ports, deshalb
// kommt TURN von Cloudflare Realtime: Der Server holt dort kurzlebige Zugangsdaten, die App bekommt
// sie über GET /rtc/ice-servers. Der dauerhafte Schlüssel bleibt auf dem Server (turn.env).
//
//   CLOUDFLARE_TURN_KEY_ID      TURN-Schlüssel (Cloudflare → Realtime → TURN)
//   CLOUDFLARE_TURN_API_TOKEN   zugehöriges API-Token
//
// Eigener Server eines Betriebs: stattdessen ein eigener TURN mit festen Zugangsdaten (TURN_URL,
// TURN_USERNAME, TURN_PASSWORD) — oder gar keiner, dann nur STUN (STUN_URLS, Komma-getrennt).
//
// Die Werte werden nie ausgegeben oder protokolliert; bei einem Fehler steht nur der HTTP-Status im Log.
// Über den Relay läuft nur verschlüsselter Ton (DTLS-SRTP); Cloudflare sieht keine Inhalte.

/** So lange gelten die Zugangsdaten — länger als jedes Gespräch. */
const GUELTIG_S = 4 * 3600;
/** Wiederverwenden, solange noch reichlich Zeit bleibt. */
const CACHE_MS = 30 * 60 * 1000;
/** Nach einem Fehler nicht bei jedem Anruf neu fragen. */
const FEHLER_PAUSE_MS = 60 * 1000;

const STUN_VORGABE = 'stun:stun.cloudflare.com:3478';

/**
 * Port 53 blockieren Browser (Chrome, Firefox); ICE wartet dann auf eine Zeitüberschreitung.
 * Cloudflare empfiehlt, diese Adressen für Browser wegzulassen — ohne sie geht es überall.
 */
const ohnePort53 = (urls) => (Array.isArray(urls) ? urls : [urls]).filter((u) => typeof u === 'string' && !/:53(\?|$)/.test(u));

export function erstelleTurn({ umgebung = process.env, holen = fetch, jetzt = () => Date.now() } = {}) {
  let cache = null;
  let pauseBis = 0;

  const stun = () => [
    {
      urls: String(umgebung.STUN_URLS ?? STUN_VORGABE)
        .split(',')
        .map((u) => u.trim())
        .filter(Boolean),
    },
  ];

  async function cloudflare(schluessel, token) {
    if (cache && cache.bis > jetzt()) return cache.server;
    const r = await holen(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(schluessel)}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: GUELTIG_S }),
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error(`Cloudflare TURN antwortet ${r.status}`);
    const daten = await r.json();
    const server = (Array.isArray(daten?.iceServers) ? daten.iceServers : [daten?.iceServers])
      .filter((s) => s && s.urls)
      .map((s) => ({ ...s, urls: ohnePort53(s.urls) }))
      .filter((s) => s.urls.length);
    if (!server.length) throw new Error('Cloudflare TURN: keine Server in der Antwort');
    cache = { server, bis: jetzt() + CACHE_MS };
    return server;
  }

  /** { iceServers, turn } — turn: false heißt nur STUN, im Mobilfunk kann der Ton dann ausbleiben. */
  async function iceServers() {
    const schluessel = umgebung.CLOUDFLARE_TURN_KEY_ID;
    const token = umgebung.CLOUDFLARE_TURN_API_TOKEN;
    if (schluessel && token && (cache?.bis > jetzt() || pauseBis <= jetzt())) {
      try {
        return { iceServers: await cloudflare(schluessel, token), turn: true };
      } catch (e) {
        pauseBis = jetzt() + FEHLER_PAUSE_MS;
        // Nur die Meldung, nie Schlüssel oder Token.
        console.error('[rtc] TURN-Zugangsdaten nicht abrufbar, nur STUN:', e instanceof Error ? e.message : 'Fehler');
      }
    }
    if (umgebung.TURN_URL) {
      return {
        iceServers: [...stun(), { urls: String(umgebung.TURN_URL).split(',').map((u) => u.trim()).filter(Boolean), username: umgebung.TURN_USERNAME, credential: umgebung.TURN_PASSWORD }],
        turn: true,
      };
    }
    return { iceServers: stun(), turn: false };
  }

  return { iceServers };
}
