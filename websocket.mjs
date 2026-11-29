// Kleiner WebSocket-Server nach RFC 6455, ohne npm-Abhängigkeit — für die Anrufe (rtc.mjs).
//
// Er kann genau, was die Vermittlung der Anrufe braucht:
//   - Handshake über das upgrade-Event des vorhandenen HTTP-Servers (Sec-WebSocket-Accept),
//   - Text-Nachrichten, auch in Stücken (Fortsetzungs-Frames), als UTF-8 geprüft,
//   - Maskierung: Frames vom Gerät müssen maskiert sein (RFC 6455, 5.1), eigene gehen unmaskiert,
//   - Ping/Pong in beide Richtungen; wer auf zwei Pings nicht antwortet, fliegt raus,
//   - Close mit Code und Grund,
//   - eine Obergrenze je Nachricht (Standard 64 KiB): Eine SDP-Beschreibung hat wenige KB.
//
// Nicht dabei: Binär-Nachrichten (Close 1003), Erweiterungen wie permessage-deflate (das Angebot des
// Browsers wird einfach nicht angenommen) und Unterprotokolle.

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

/** Sec-WebSocket-Accept zum Schlüssel des Geräts (RFC 6455, 4.2.2). */
export const annahmeSchluessel = (schluessel) => createHash('sha1').update(schluessel + GUID).digest('base64');

/** Frame bauen (vom Server: unmaskiert). Für Tests mit maske = 4 Bytes auch maskiert wie vom Gerät. */
export function frame(opcode, nutzlast = Buffer.alloc(0), { fin = true, maske = null } = {}) {
  const daten = Buffer.isBuffer(nutzlast) ? nutzlast : Buffer.from(String(nutzlast), 'utf8');
  const laenge = daten.length;
  const kopf = laenge < 126 ? 2 : laenge < 65536 ? 4 : 10;
  const aus = Buffer.alloc(kopf + (maske ? 4 : 0) + laenge);
  aus[0] = (fin ? 0x80 : 0) | opcode;
  const m = maske ? 0x80 : 0;
  if (laenge < 126) aus[1] = m | laenge;
  else if (laenge < 65536) {
    aus[1] = m | 126;
    aus.writeUInt16BE(laenge, 2);
  } else {
    aus[1] = m | 127;
    aus.writeBigUInt64BE(BigInt(laenge), 2);
  }
  if (maske) {
    maske.copy(aus, kopf);
    for (let i = 0; i < laenge; i++) aus[kopf + 4 + i] = daten[i] ^ maske[i & 3];
  } else daten.copy(aus, kopf);
  return aus;
}

function ablehnen(socket, status, text) {
  try {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
  } catch {
    socket.destroy();
  }
  return null;
}

/**
 * Upgrade-Anfrage annehmen. Gibt die Verbindung zurück oder null (dann ist schon mit 400/426
 * geantwortet). `head` sind Bytes, die schon hinter dem Handshake ankamen.
 */
export function annehmen(req, socket, head, { grenze = 64 * 1024, pingMs = 25_000 } = {}) {
  socket.on('error', () => {});
  if (req.method !== 'GET') return ablehnen(socket, 405, 'Method Not Allowed');
  if (String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') return ablehnen(socket, 400, 'Bad Request');
  if (!/(^|,)\s*upgrade\s*(,|$)/i.test(String(req.headers.connection ?? ''))) return ablehnen(socket, 400, 'Bad Request');
  if (req.headers['sec-websocket-version'] !== '13') {
    try {
      socket.end('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    } catch {
      socket.destroy();
    }
    return null;
  }
  const schluessel = String(req.headers['sec-websocket-key'] ?? '');
  if (!/^[A-Za-z0-9+/]{22}==$/.test(schluessel) || Buffer.from(schluessel, 'base64').length !== 16) return ablehnen(socket, 400, 'Bad Request');

  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${annahmeSchluessel(schluessel)}\r\n\r\n`);
  const v = new Verbindung(socket, { grenze, pingMs });
  if (head?.length) v._daten(head);
  return v;
}

/**
 * Eine offene WebSocket-Verbindung. Ereignisse: 'nachricht' (Text), 'pong', 'schliessen' (code, grund)
 * — 'schliessen' kommt genau einmal, egal wie die Verbindung endet.
 */
export class Verbindung extends EventEmitter {
  constructor(socket, { grenze, pingMs }) {
    super();
    this.socket = socket;
    this.grenze = grenze;
    this.zustand = OPEN;
    this.lebt = true;
    this._puffer = Buffer.alloc(0);
    this._stuecke = null; // laufende Nachricht in Fortsetzungs-Frames: Buffer[]
    this._stueckLaenge = 0;
    this._zu = false;
    socket.setNoDelay?.(true);
    socket.on('data', (d) => this._daten(d));
    const weg = () => this._beendet(this._schlussCode ?? 1006, this._schlussGrund ?? '');
    socket.on('close', weg);
    socket.on('end', () => {
      socket.end();
      weg();
    });
    if (pingMs > 0) {
      this._uhr = setInterval(() => {
        if (!this.lebt) return this.trennen();
        this.lebt = false;
        this.ping();
      }, pingMs);
      this._uhr.unref?.();
    }
  }

  get offen() {
    return this.zustand === OPEN;
  }

  /** Text senden; nach dem Schließen still verworfen. */
  senden(text) {
    if (this.zustand !== OPEN) return false;
    this.socket.write(frame(0x1, Buffer.from(String(text), 'utf8')));
    return true;
  }

  ping(daten = '') {
    if (this.zustand === OPEN) this.socket.write(frame(0x9, Buffer.from(daten)));
  }

  /** Geordnet schließen: Close-Frame schicken, auf die Antwort warten (höchstens 2 s). */
  schliessen(code = 1000, grund = '') {
    if (this.zustand !== OPEN) return;
    this.zustand = CLOSING;
    const g = Buffer.from(String(grund), 'utf8').subarray(0, 120);
    const n = Buffer.alloc(2 + g.length);
    n.writeUInt16BE(code, 0);
    g.copy(n, 2);
    try {
      this.socket.write(frame(0x8, n));
    } catch {
      // Socket schon weg
    }
    this._schlussCode = code;
    this._schlussGrund = String(grund);
    const t = setTimeout(() => this.trennen(), 2000);
    t.unref?.();
  }

  /** Sofort trennen, ohne Close-Handschlag. */
  trennen() {
    this.socket.destroy();
    this._beendet(this._schlussCode ?? 1006, this._schlussGrund ?? '');
  }

  _beendet(code, grund) {
    if (this._zu) return;
    this._zu = true;
    this.zustand = CLOSED;
    clearInterval(this._uhr);
    this.emit('schliessen', code, grund);
  }

  _protokollfehler(code, grund) {
    this._puffer = Buffer.alloc(0);
    this.schliessen(code, grund);
    // Nach einem Fehler nichts mehr lesen.
    this._kaputt = true;
  }

  _daten(stueck) {
    if (this._kaputt || this.zustand === CLOSED) return;
    this._puffer = this._puffer.length ? Buffer.concat([this._puffer, stueck]) : stueck;
    for (;;) {
      const p = this._puffer;
      if (p.length < 2) return;
      const fin = (p[0] & 0x80) !== 0;
      const rsv = p[0] & 0x70;
      const opcode = p[0] & 0x0f;
      const maskiert = (p[1] & 0x80) !== 0;
      let laenge = p[1] & 0x7f;
      let pos = 2;
      if (rsv) return this._protokollfehler(1002, 'RSV gesetzt');
      if (!maskiert) return this._protokollfehler(1002, 'Frame nicht maskiert');
      const steuer = opcode >= 0x8;
      if (steuer && (!fin || laenge > 125)) return this._protokollfehler(1002, 'Steuer-Frame ungültig');
      if (laenge === 126) {
        if (p.length < 4) return;
        laenge = p.readUInt16BE(2);
        pos = 4;
      } else if (laenge === 127) {
        if (p.length < 10) return;
        const gross = p.readBigUInt64BE(2);
        if (gross > BigInt(this.grenze)) return this._protokollfehler(1009, 'Nachricht zu groß');
        laenge = Number(gross);
        pos = 10;
      }
      // Grenze prüfen, BEVOR gepuffert wird — sonst könnte ein Gerät den Speicher füllen.
      if (!steuer && laenge + (this._stuecke ? this._stueckLaenge : 0) > this.grenze) return this._protokollfehler(1009, 'Nachricht zu groß');
      if (p.length < pos + 4 + laenge) return;
      const maske = p.subarray(pos, pos + 4);
      const nutz = Buffer.allocUnsafe(laenge);
      for (let i = 0; i < laenge; i++) nutz[i] = p[pos + 4 + i] ^ maske[i & 3];
      this._puffer = p.subarray(pos + 4 + laenge);
      this._frame(fin, opcode, nutz);
      if (this._kaputt || this.zustand === CLOSED) return;
    }
  }

  _frame(fin, opcode, nutz) {
    switch (opcode) {
      case 0x0: // Fortsetzung
        if (!this._stuecke) return this._protokollfehler(1002, 'Fortsetzung ohne Anfang');
        this._stuecke.push(nutz);
        this._stueckLaenge += nutz.length;
        if (fin) {
          const ganz = Buffer.concat(this._stuecke);
          this._stuecke = null;
          this._stueckLaenge = 0;
          this._text(ganz);
        }
        return;
      case 0x1: // Text
        if (this._stuecke) return this._protokollfehler(1002, 'Neue Nachricht vor Ende der alten');
        if (fin) return this._text(nutz);
        this._stuecke = [nutz];
        this._stueckLaenge = nutz.length;
        return;
      case 0x2:
        return this._protokollfehler(1003, 'Nur Text');
      case 0x8: {
        // Close: antworten (falls nicht schon selbst geschlossen) und den Socket beenden.
        let code = 1005;
        let grund = '';
        if (nutz.length === 1) return this._protokollfehler(1002, 'Close ungültig');
        if (nutz.length >= 2) {
          code = nutz.readUInt16BE(0);
          try {
            grund = new TextDecoder('utf-8', { fatal: true }).decode(nutz.subarray(2));
          } catch {
            return this._protokollfehler(1007, 'Grund kein UTF-8');
          }
        }
        if (this.zustand === OPEN) {
          this.zustand = CLOSING;
          try {
            this.socket.write(frame(0x8, nutz.subarray(0, 2)));
          } catch {
            // egal
          }
        }
        this._schlussCode = code;
        this._schlussGrund = grund;
        this.socket.end();
        this._beendet(code, grund);
        return;
      }
      case 0x9: // Ping → Pong mit derselben Nutzlast
        if (this.zustand === OPEN) this.socket.write(frame(0xa, nutz));
        this.lebt = true;
        return;
      case 0xa: // Pong
        this.lebt = true;
        this.emit('pong', nutz);
        return;
      default:
        return this._protokollfehler(1002, 'Unbekannter Opcode');
    }
  }

  _text(buf) {
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return this._protokollfehler(1007, 'Kein UTF-8');
    }
    this.lebt = true;
    this.emit('nachricht', text);
  }
}
