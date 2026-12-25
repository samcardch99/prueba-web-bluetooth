// Protocolo del panel (v2): órdenes, ensamblado de líneas NDJSON y emparejado de acks.
// Sin dependencias: lo usan panel.html (navegador) y test/panel.test.mjs (Node).

export const SERVICE = '01827c4f-0000-4681-89f7-7ad211bcfff2';
export const CHAR_STATE = 'a950e646-38cd-477f-8917-b93f7fe17b58'; // notify
export const CHAR_CMD = '0398085c-9d3d-4b64-87c2-d220f81cdb8e'; // write

export const WRITE_CHUNK = 180; // el maestro junta los trozos hasta el '\n'
export const LINE_MAX = 255; // json::LineBuffer::CAP - 1: una línea más larga se pierde sin id
export const NAME_MAX_BYTES = 15; // config.h NAME_LEN - 1
export const ACK_TIMEOUT_MS = 8000;

export const REASONS = {
  low: 'Batería baja',
  high: 'Batería recuperada',
  band: 'Entre umbrales (sigue igual)',
  manual: 'Manual',
  no_rule: 'Sin regla',
  stale_hold: 'Sin datos: se mantiene',
  stale_off: 'Sin datos: apagado',
  starting: 'Arrancando',
  wait_gap: 'Esperando para no cambiar seguido',
  '': '—',
};

export const ERRORS = {
  BAD_JSON: 'El maestro no entendió el mensaje',
  BAD_COMMAND: 'Orden desconocida',
  BAD_VALUE: 'Valor fuera de rango',
  BAD_HYSTERESIS: 'El umbral de encendido debe ser al menos 5 puntos mayor que el de apagado',
  NOT_CONFIGURED: 'Ese enchufe o batería no está configurado',
  TIMEOUT: 'El maestro no respondió',
  DISCONNECTED: 'Desconectado',
};

// ── órdenes (sin id: lo pone el cliente) ──
export const cmd = {
  get: () => ({ cmd: 'get' }),
  getRules: () => ({ cmd: 'getRules' }),
  plug: (plug, on) => ({ cmd: 'plug', plug, on }),
  rule: ({ plug, enabled, src, off, on, stale }) => ({ cmd: 'rule', plug, enabled, src, off, on, stale }),
  release: (minutes) => ({ cmd: 'release', minutes }),
  read: (bat) => ({ cmd: 'read', bat }),
  ac: (on) => ({ cmd: 'ac', on }),
  wifi: (minutes) => ({ cmd: 'wifi', minutes }),
  interval: (bat, s) => ({ cmd: 'interval', bat, s }),
  slave: (plug, mac, name) => ({ cmd: 'slave', plug, mac: normalizeMac(mac), name }),
  slaveRemove: (plug) => ({ cmd: 'slave', plug, mac: null }),
  scanSlaves: () => ({ cmd: 'scan_slaves' }),
  found: () => ({ cmd: 'found' }),
  scanBms: () => ({ cmd: 'scan_bms' }),
  foundBms: () => ({ cmd: 'found_bms' }),
  bms: (type, mac) => (mac === undefined ? { cmd: 'bms', type } : { cmd: 'bms', type, mac: mac === null ? null : normalizeMac(mac) }),
};

export function normalizeMac(s) {
  const hex = String(s).replace(/[^0-9a-f]/gi, '').toUpperCase();
  if (hex.length !== 12) throw new Error('MAC inválida: deben ser 12 cifras hexadecimales');
  return hex.match(/../g).join(':');
}

export const utf8Len = (s) => new TextEncoder().encode(s).length;

export function nameProblem(name) {
  if (!name.trim()) return 'Pon un nombre';
  if (utf8Len(name) > NAME_MAX_BYTES) return `Nombre demasiado largo (máximo ${NAME_MAX_BYTES} letras sin tilde; las tildes y la ñ cuentan doble)`;
  if (/[\\\u0000-\u001f]/.test(name)) return 'El nombre no puede llevar \\ ni saltos de línea';
  return null;
}

// Comprobaciones de la página antes de enviar (el maestro vuelve a validar todo).
export function ruleProblem(r) {
  if (!Number.isInteger(r.off) || r.off < 0 || r.off > 95) return 'Apagar debe estar entre 0 y 95 %';
  if (!Number.isInteger(r.on) || r.on < 0 || r.on > 100) return 'Encender debe estar entre 0 y 100 %';
  if (r.on < r.off + 5) return ERRORS.BAD_HYSTERESIS;
  return null;
}

// Convierte una orden en bytes para escribir, partidos en trozos que caben en una escritura.
export function encode(obj, chunk = WRITE_CHUNK) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj) + '\n');
  if (bytes.length - 1 > LINE_MAX) throw Object.assign(new Error('Orden demasiado larga'), { code: 'TOO_LONG' });
  const chunks = [];
  for (let i = 0; i < bytes.length; i += chunk) chunks.push(bytes.slice(i, i + chunk));
  return chunks;
}

// Junta notificaciones (trozos de 160 bytes) en líneas completas.
export class LineAssembler {
  constructor(onLine) {
    this.onLine = onLine;
    this.buf = '';
    this.dec = new TextDecoder();
  }
  feed(data) {
    this.buf += typeof data === 'string' ? data : this.dec.decode(data, { stream: true });
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this.onLine(line);
    }
    if (this.buf.length > 8192) this.buf = ''; // basura: no crecer sin límite
  }
  reset() {
    this.buf = '';
  }
}

// Cliente independiente del transporte. `transport.write(Uint8Array)` envía un trozo.
export class PanelClient {
  constructor(transport, { onState, onRules, onFound, onFoundBms, onLog, timeoutMs = ACK_TIMEOUT_MS, chunk = WRITE_CHUNK } = {}) {
    this.t = transport;
    this.chunk = chunk;
    this.nextId = 1;
    this.pending = new Map();
    this.onState = onState || (() => {});
    this.onRules = onRules || (() => {});
    this.onFound = onFound || (() => {});
    this.onFoundBms = onFoundBms || (() => {});
    this.onLog = onLog || (() => {});
    this.timeoutMs = timeoutMs;
    this.lines = new LineAssembler((l) => this.handleLine(l));
    this.queue = Promise.resolve(); // una escritura detrás de otra
  }

  receive(data) {
    this.lines.feed(data);
  }

  handleLine(line) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      this.onLog(`línea no válida: ${line.slice(0, 80)}`);
      return;
    }
    if (m.t === 'state') this.onState(m);
    else if (m.t === 'rules') this.onRules(m);
    else if (m.t === 'found') this.onFound(m);
    else if (m.t === 'foundBms') this.onFoundBms(m);
    else if (m.t === 'ack') {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m);
      else p.reject(Object.assign(new Error(ERRORS[m.err] || m.err || 'Error'), { code: m.err }));
    } else this.onLog(`mensaje desconocido: ${line.slice(0, 80)}`);
  }

  send(order) {
    const id = this.nextId++;
    const msg = { id, ...order };
    let chunks;
    try {
      chunks = encode(msg, this.chunk);
    } catch (e) {
      return Promise.reject(e);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(ERRORS.TIMEOUT), { code: 'TIMEOUT' }));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.queue = this.queue
        .then(async () => {
          for (const c of chunks) await this.t.write(c);
        })
        .catch((e) => {
          const p = this.pending.get(id);
          if (!p) return;
          this.pending.delete(id);
          clearTimeout(p.timer);
          p.reject(e);
        });
    });
  }

  disconnected() {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error(ERRORS.DISCONNECTED), { code: 'DISCONNECTED' }));
    }
    this.pending.clear();
    this.lines.reset();
  }
}
