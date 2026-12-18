// Connexion temps réel à Discord (« Gateway »). Elle ne sert qu'à une chose : recevoir les
// clics sur les boutons et les menus du salon de réglages. Les annonces, elles, partent
// toujours par les webhooks.
//
// Le protocole, en bref : Discord dit « Hello » et donne un rythme de battement de cœur ;
// on s'identifie avec le jeton du bot ; on renvoie un battement à ce rythme. Si la connexion
// tombe, on la reprend là où elle s'était arrêtée (« Resume »), avec un délai croissant.

const GATEWAY_URL = 'wss://gateway.discord.gg';
const QUERY = '/?v=10&encoding=json';
// Codes de fermeture après lesquels réessayer ne sert à rien (jeton refusé, réglages invalides…).
const FATAL_CLOSE = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const OPEN = 1;

export class Gateway {
  /**
   * @param {object} deps
   * @param {string} deps.token jeton du bot
   * @param {(type: string, data: object) => void} deps.onDispatch
   * @param {number} [deps.intents] 0 suffit : les clics arrivent sans abonnement particulier
   */
  constructor({
    token,
    onDispatch,
    intents = 0,
    log,
    WebSocketImpl = globalThis.WebSocket,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    random = Math.random,
  }) {
    this.token = String(token).trim().replace(/^Bot\s+/i, '');
    this.onDispatch = onDispatch;
    this.intents = intents;
    this.log = log;
    this.WebSocketImpl = WebSocketImpl;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.random = random;
    this.ws = null;
    this.seq = null;
    this.sessionId = null;
    this.resumeUrl = null;
    this.user = null;
    this.applicationId = null;
    this.acked = true;
    this.attempts = 0;
    this.stopped = true;
    this.dead = false;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
  }

  start() {
    if (!this.WebSocketImpl) throw new Error('WebSocket indisponible : il faut Node.js 22 ou plus récent.');
    this.stopped = false;
    this.dead = false;
    this._connect();
  }

  stop() {
    this.stopped = true;
    this._clearTimers();
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close(1000);
    } catch {
      /* déjà fermée */
    }
  }

  _clearTimers() {
    if (this.heartbeatTimer) this.clearTimer(this.heartbeatTimer);
    if (this.reconnectTimer) this.clearTimer(this.reconnectTimer);
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
  }

  _connect() {
    this.reconnectTimer = null;
    if (this.stopped) return;
    const base = this.sessionId && this.resumeUrl ? this.resumeUrl : GATEWAY_URL;
    const ws = new this.WebSocketImpl(`${base.replace(/\/+$/, '')}${QUERY}`);
    this.ws = ws;
    this.acked = true;
    ws.addEventListener('message', (ev) => this._onMessage(ws, ev.data));
    ws.addEventListener('close', (ev) => this._onClose(ws, ev?.code ?? 0));
    ws.addEventListener('error', () => {}); // une fermeture suit toujours : c'est elle qu'on traite
  }

  _send(ws, payload) {
    if (ws.readyState === OPEN) ws.send(JSON.stringify(payload));
  }

  /** Ferme pour se reconnecter aussitôt (code 4000 : la session reste reprenable). */
  _restart(ws) {
    try {
      ws.close(4000);
    } catch {
      /* déjà fermée */
    }
  }

  _beat(ws, intervalMs) {
    if (ws !== this.ws) return;
    if (!this.acked) {
      this.log?.warn('Discord ne répond plus aux battements de cœur : reconnexion.');
      this._restart(ws);
      return;
    }
    this.acked = false;
    this._send(ws, { op: 1, d: this.seq });
    this.heartbeatTimer = this.setTimer(() => this._beat(ws, intervalMs), intervalMs);
  }

  _onMessage(ws, data) {
    if (ws !== this.ws) return;
    let msg;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : String(data));
    } catch {
      return;
    }
    if (msg.s !== null && msg.s !== undefined) this.seq = msg.s;
    switch (msg.op) {
      case 10: {
        // Hello : premier battement après un délai aléatoire, puis identification ou reprise.
        const interval = Number(msg.d?.heartbeat_interval) || 41_250;
        if (this.heartbeatTimer) this.clearTimer(this.heartbeatTimer);
        this.heartbeatTimer = this.setTimer(() => this._beat(ws, interval), Math.floor(interval * this.random()));
        if (this.sessionId) {
          this._send(ws, { op: 6, d: { token: this.token, session_id: this.sessionId, seq: this.seq } });
        } else {
          this._send(ws, {
            op: 2,
            d: {
              token: this.token,
              intents: this.intents,
              properties: { os: process.platform, browser: 'vinted-notifier', device: 'vinted-notifier' },
            },
          });
        }
        break;
      }
      case 11:
        this.acked = true;
        break;
      case 1:
        this._send(ws, { op: 1, d: this.seq });
        break;
      case 7:
        this._restart(ws);
        break;
      case 9:
        // Session invalide : si elle n'est pas reprenable, on repart d'une identification neuve.
        if (!msg.d) {
          this.sessionId = null;
          this.resumeUrl = null;
          this.seq = null;
        }
        this._restart(ws);
        break;
      case 0:
        if (msg.t === 'READY') {
          this.sessionId = msg.d?.session_id ?? null;
          this.resumeUrl = msg.d?.resume_gateway_url ?? null;
          this.user = msg.d?.user ?? null;
          this.applicationId = msg.d?.application?.id ?? null;
          this.attempts = 0;
          this.log?.info(`Bot Discord connecté${this.user?.username ? ` (${this.user.username})` : ''}.`);
        } else if (msg.t === 'RESUMED') {
          this.attempts = 0;
        }
        try {
          this.onDispatch?.(msg.t, msg.d);
        } catch (err) {
          this.log?.error(`Erreur en traitant un événement Discord : ${err.stack ?? err.message}`);
        }
        break;
      default:
        break;
    }
  }

  _onClose(ws, code) {
    if (ws !== this.ws) return;
    this.ws = null;
    if (this.heartbeatTimer) this.clearTimer(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.stopped) return;
    if (FATAL_CLOSE.has(code)) {
      this.dead = true;
      const why = code === 4004 ? 'le jeton du bot est refusé (vérifie DISCORD_BOT_TOKEN dans .env)' : `code ${code}`;
      this.log?.error(`Connexion du bot Discord refusée : ${why}. Le salon de réglages est inactif ; les alertes continuent.`);
      return;
    }
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.attempts, 6)) + Math.floor(1000 * this.random());
    this.attempts++;
    if (this.attempts > 1) this.log?.warn(`Connexion au bot Discord perdue (code ${code}) : nouvel essai dans ${Math.round(delay / 1000)} s.`);
    this.reconnectTimer = this.setTimer(() => this._connect(), delay);
  }
}
