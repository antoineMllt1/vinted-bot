// Session anonyme Vinted.
//
// Le site donne à tout visiteur un jeton « access_token_web » (JWT, portée publique, 24 h)
// dès la première requête sur la page d'accueil. On le récupère avec une simple requête
// HEAD (zéro octet de corps), on le garde sur disque, et on le renouvelle avant expiration.
// Aucune connexion à un compte, aucun contournement de protection.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const RENEW_BEFORE_EXPIRY_MS = 60 * 60 * 1000;
const MIN_BOOTSTRAP_INTERVAL_MS = 10 * 60 * 1000;
const BOOTSTRAP_TIMEOUT_MS = 15_000;

export class SessionError extends Error {
  constructor(message, { blocked = false, status = 0 } = {}) {
    super(message);
    this.name = 'SessionError';
    this.blocked = blocked;
    this.status = status;
  }
}

/** Lit la charge utile d'un JWT (sans vérifier la signature : seul Vinted le peut). */
export function decodeJwtPayload(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Extrait le jeton des en-têtes Set-Cookie. Vinted envoie d'abord une ligne vide
 * (suppression de l'ancien cookie) puis la vraie : on garde la dernière non vide.
 */
export function extractAccessToken(setCookies) {
  let token = '';
  for (const line of setCookies ?? []) {
    const m = /^access_token_web=([^;]*)/.exec(line);
    if (m && m[1]) token = m[1];
  }
  return token;
}

export class Session {
  constructor({ origin = 'https://www.vinted.fr', userAgent, file = null, log, fetchImpl = fetch, now = Date.now } = {}) {
    this.origin = origin;
    this.userAgent = userAgent;
    this.file = file;
    this.log = log;
    this.fetch = fetchImpl;
    this.now = now;
    this.token = '';
    this.expiresAt = 0;
    this.lastBootstrapAt = 0;
    this._pending = null;
    this._loaded = false;
  }

  _usable(marginMs = 0) {
    return Boolean(this.token) && this.expiresAt - marginMs > this.now();
  }

  async _load() {
    this._loaded = true;
    if (!this.file) return;
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8'));
      if (typeof saved.token === 'string' && Number.isFinite(saved.expiresAt) && saved.origin === this.origin) {
        this.token = saved.token;
        this.expiresAt = saved.expiresAt;
      }
    } catch {
      /* pas de session enregistrée : on en créera une */
    }
  }

  async _save() {
    if (!this.file) return;
    try {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, JSON.stringify({ origin: this.origin, token: this.token, expiresAt: this.expiresAt }), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await rename(tmp, this.file);
    } catch (err) {
      this.log?.warn(`Session non enregistrée sur disque : ${err.message}`);
    }
  }

  /** Renvoie un jeton valide, en en demandant un nouveau si nécessaire (un seul appel à la fois). */
  async getToken() {
    if (!this._loaded) await this._load();
    if (this._usable(RENEW_BEFORE_EXPIRY_MS)) return this.token;
    // Proche de l'expiration mais encore valide : on ne redemande pas plus d'une fois toutes les 10 min.
    if (this._usable() && this.now() - this.lastBootstrapAt < MIN_BOOTSTRAP_INTERVAL_MS) return this.token;
    try {
      return await this._bootstrapOnce();
    } catch (err) {
      if (this._usable()) {
        this.log?.warn(`Renouvellement de session reporté (${err.message}) ; l'ancien jeton reste valable.`);
        return this.token;
      }
      throw err;
    }
  }

  /** À appeler quand l'API refuse le jeton (401) : le prochain getToken en demandera un nouveau. */
  invalidate(token) {
    if (token && token === this.token) {
      this.token = '';
      this.expiresAt = 0;
    }
  }

  _bootstrapOnce() {
    if (!this._pending) {
      this._pending = this._bootstrap().finally(() => {
        this._pending = null;
      });
    }
    return this._pending;
  }

  async _request(method, url) {
    const headers = {
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'fr-FR,fr;q=0.9',
    };
    if (this.userAgent) headers['User-Agent'] = this.userAgent;
    let res;
    try {
      res = await this.fetch(url, {
        method,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(BOOTSTRAP_TIMEOUT_MS),
      });
    } catch (err) {
      throw new SessionError(`page d'accueil Vinted injoignable (${err.name}: ${err.message})`);
    }
    // On ne lit pas le corps : seuls les en-têtes nous intéressent.
    await res.body?.cancel().catch(() => {});
    return res;
  }

  async _bootstrap() {
    this.lastBootstrapAt = this.now();
    let url = `${this.origin}/`;
    let token = '';
    let lastStatus = 0;
    for (const method of ['HEAD', 'GET']) {
      for (let hop = 0; hop < 4 && !token; hop++) {
        const res = await this._request(method, url);
        lastStatus = res.status;
        if (res.headers.get('cf-mitigated') || res.status === 403 || res.status === 429) {
          throw new SessionError(`Vinted a refusé la demande de session (HTTP ${res.status})`, {
            blocked: true,
            status: res.status,
          });
        }
        token = extractAccessToken(res.headers.getSetCookie?.() ?? []);
        const location = res.headers.get('location');
        if (token || !(res.status >= 300 && res.status < 400) || !location) break;
        const next = new URL(location, url);
        const base = new URL(this.origin).hostname.replace(/^www\./, '');
        if (next.protocol !== 'https:' || (next.hostname !== base && !next.hostname.endsWith(`.${base}`))) break; // jamais hors du site
        url = next.toString();
      }
      if (token) break;
    }
    if (!token) throw new SessionError(`aucun jeton reçu de ${this.origin} (HTTP ${lastStatus})`, { status: lastStatus });

    const payload = decodeJwtPayload(token);
    const exp = Number(payload?.exp);
    this.token = token;
    // Sans date d'expiration lisible, on suppose prudemment une heure.
    this.expiresAt = Number.isFinite(exp) ? exp * 1000 : this.now() + 60 * 60 * 1000;
    await this._save();
    const hours = ((this.expiresAt - this.now()) / 3_600_000).toFixed(1);
    this.log?.info(`Session anonyme Vinted obtenue (valable ${hours} h).`);
    return token;
  }
}
