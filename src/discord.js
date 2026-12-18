// Envoi vers Discord, pensé pour la latence : une file par destination, envoi immédiat
// quand la voie est libre, regroupement automatique (jusqu'à 10 embeds par message)
// quand plusieurs annonces arrivent d'un coup, et respect strict des limites de débit
// annoncées par Discord dans ses en-têtes (jamais de martelage après un 429).
//
// Deux modes, au choix :
//   - webhook de salon  : DISCORD_WEBHOOK_URL
//   - bot (jeton + salon) : DISCORD_BOT_TOKEN + DISCORD_CHANNEL_ID  (API REST, sans passerelle)

import { sleep } from './log.js';

const API = 'https://discord.com/api/v10';
const MAX_EMBEDS = 10;
const MAX_EMBED_CHARS = 6000;
const MAX_QUEUE = 500;
const RECENT_IDS = 5000; // annonces déjà remises à ce salon, pour ne jamais l'envoyer deux fois
const MAX_ATTEMPTS = 6;
const REQUEST_TIMEOUT_MS = 10_000;
const WEBHOOK_RE =
  /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/(\d+)\/([\w-]+)\/?(?:\?.*)?$/;

/** Échappe le markdown Discord dans un texte venant d'une annonce. */
export function escapeMarkdown(text) {
  return String(text ?? '').replace(/([\\*_~`|>#\[\]()<@:-])/g, '\\$1');
}

export function clamp(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** Nombre de caractères comptés par Discord dans la limite de 6000 par message. */
/**
 * Cartes d'une notification : la carte principale, puis les photos en plus (même lien que la carte :
 * Discord les réunit en une galerie de 4 images au plus).
 */
export function entryEmbeds(entry) {
  return [entry.embed, ...(Array.isArray(entry.extraEmbeds) ? entry.extraEmbeds.slice(0, 3) : [])];
}

export function embedSize(embed) {
  let n = (embed.title?.length ?? 0) + (embed.description?.length ?? 0);
  n += embed.footer?.text?.length ?? 0;
  n += embed.author?.name?.length ?? 0;
  for (const f of embed.fields ?? []) n += (f.name?.length ?? 0) + (f.value?.length ?? 0);
  return n;
}

/**
 * Construit allowed_mentions à partir de la mention configurée par l'utilisateur,
 * pour que seul ce qu'il a explicitement demandé puisse notifier (jamais un titre d'annonce).
 */
export function allowedMentionsFor(mentions) {
  const text = mentions.join(' ');
  const roles = [...new Set([...text.matchAll(/<@&(\d+)>/g)].map((m) => m[1]))];
  const users = [...new Set([...text.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))];
  const parse = /@everyone|@here/.test(text) ? ['everyone'] : [];
  return { parse, roles, users };
}

/** Valide la configuration et renvoie la destination d'envoi. */
export function resolveDestination({ webhookUrl, botToken, channelId, threadId } = {}) {
  if (webhookUrl) {
    const m = WEBHOOK_RE.exec(webhookUrl.trim());
    if (!m) {
      throw new Error(
        "DISCORD_WEBHOOK_URL n'a pas la forme attendue (https://discord.com/api/webhooks/<id>/<jeton>).",
      );
    }
    const url = new URL(`${API}/webhooks/${m[1]}/${m[2]}`);
    url.searchParams.set('wait', 'true');
    if (threadId) url.searchParams.set('thread_id', String(threadId));
    return { kind: 'webhook', key: `webhook:${m[1]}`, url: url.toString(), headers: {} };
  }
  if (botToken && channelId) {
    if (!/^\d{15,22}$/.test(String(channelId))) {
      throw new Error("DISCORD_CHANNEL_ID doit être l'identifiant numérique du salon.");
    }
    return {
      kind: 'bot',
      key: `bot:${channelId}`,
      url: `${API}/channels/${channelId}/messages`,
      headers: {
        Authorization: `Bot ${String(botToken).trim().replace(/^Bot\s+/i, '')}`,
        'User-Agent': 'DiscordBot (https://github.com/vinted-notifier, 1.0.0)',
      },
    };
  }
  throw new Error(
    'Aucune destination Discord : renseigne DISCORD_WEBHOOK_URL, ou DISCORD_BOT_TOKEN et DISCORD_CHANNEL_ID.',
  );
}

export class DiscordSender {
  /**
   * @param {object} destination résultat de resolveDestination()
   * @param {object} [opts]
   * @param {object} [opts.log]
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {string} [opts.username] nom affiché (webhook uniquement)
   * @param {(info: {entries: object[], ms: number}) => void} [opts.onDelivered]
   */
  constructor(destination, { log, fetchImpl = fetch, username, avatarUrl, onDelivered, now = Date.now } = {}) {
    this.dest = destination;
    this.log = log;
    this.fetch = fetchImpl;
    this.username = username;
    this.avatarUrl = avatarUrl;
    this.onDelivered = onDelivered;
    this.now = now;
    this.queue = [];
    this.blockedUntil = 0;
    this.draining = false;
    this.closed = false;
    this.stats = { sent: 0, messages: 0, dropped: 0, rateLimited: 0, duplicates: 0 };
    this._idle = [];
    this.recent = new Set();
  }

  /**
   * Met une annonce en file. Retourne immédiatement ; l'envoi part tout de suite si la voie est libre.
   * @param {{embed: object, mention?: string, meta?: object}} entry
   */
  enqueue(entry) {
    if (this.closed) return;
    // Deux feeds peuvent viser le même salon (bonnes affaires + flux complet) : une annonce n'y
    // apparaît qu'une fois.
    const id = entry.meta?.id;
    if (id !== undefined && id !== null) {
      if (this.recent.has(id)) {
        this.stats.duplicates++;
        return;
      }
      this.recent.add(id);
      if (this.recent.size > RECENT_IDS) this.recent.delete(this.recent.values().next().value);
    }
    if (this.queue.length >= MAX_QUEUE) {
      this.queue.shift();
      this.stats.dropped++;
      this.log?.warn(`File Discord pleine (${MAX_QUEUE}) : la plus ancienne notification est abandonnée.`);
    }
    this.queue.push({ attempts: 0, solo: false, queuedAt: this.now(), ...entry });
    this._drain();
  }

  /** Attend que la file soit vide (au plus timeoutMs). */
  async flush(timeoutMs = 8000) {
    if (!this.queue.length && !this.draining) return true;
    let timer;
    const done = await Promise.race([
      new Promise((resolve) => this._idle.push(() => resolve(true))),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    return done;
  }

  close() {
    this.closed = true;
  }

  _takeBatch() {
    const batch = [];
    let chars = 0;
    let count = 0;
    while (this.queue.length) {
      const next = this.queue[0];
      const embeds = entryEmbeds(next);
      const size = embeds.reduce((n, e) => n + embedSize(e), 0);
      if (batch.length && (next.solo || batch[0].solo || chars + size > MAX_EMBED_CHARS || count + embeds.length > MAX_EMBEDS)) break;
      batch.push(this.queue.shift());
      chars += size;
      count += embeds.length;
    }
    return batch;
  }

  _payload(batch) {
    const mentions = [...new Set(batch.map((e) => e.mention).filter(Boolean))];
    const body = {
      embeds: batch.flatMap(entryEmbeds),
      allowed_mentions: allowedMentionsFor(mentions),
    };
    if (mentions.length) body.content = clamp(mentions.join(' '), 2000);
    if (this.dest.kind === 'webhook') {
      if (this.username) body.username = clamp(this.username, 80);
      if (this.avatarUrl) body.avatar_url = this.avatarUrl;
    }
    return body;
  }

  async _drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length && !this.closed) {
        const wait = this.blockedUntil - this.now();
        if (wait > 0) await sleep(wait);
        if (this.closed) break;
        const batch = this._takeBatch();
        if (!batch.length) break;
        try {
          await this._send(batch);
        } catch (err) {
          // Ne jamais laisser une erreur imprévue bloquer ou faire boucler la file.
          this.stats.dropped += batch.length;
          this.log?.error(`Discord : erreur inattendue, ${batch.length} notification(s) abandonnée(s) : ${err.message}`);
        }
      }
    } finally {
      this.draining = false;
      if (!this.queue.length) for (const cb of this._idle.splice(0)) cb();
      else if (!this.closed) queueMicrotask(() => this._drain());
    }
  }

  _requeue(batch) {
    this.queue.unshift(...batch);
  }

  _retryLater(batch, why) {
    const kept = [];
    for (const entry of batch) {
      entry.attempts++;
      if (entry.attempts >= MAX_ATTEMPTS) this.stats.dropped++;
      else kept.push(entry);
    }
    const attempt = Math.max(...batch.map((e) => e.attempts));
    const delay = Math.min(30_000, 400 * 2 ** attempt);
    if (kept.length < batch.length) {
      this.log?.error(`Discord : ${batch.length - kept.length} notification(s) abandonnée(s) après ${MAX_ATTEMPTS} essais (${why}).`);
    } else {
      this.log?.warn(`Discord : ${why}, nouvel essai dans ${delay} ms.`);
    }
    this._requeue(kept);
    this.blockedUntil = this.now() + delay;
  }

  async _send(batch) {
    const started = this.now();
    let res;
    try {
      res = await this.fetch(this.dest.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.dest.headers },
        body: JSON.stringify(this._payload(batch)),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      this._retryLater(batch, `erreur réseau (${err.name}: ${err.message})`);
      return;
    }

    // Limites de débit : Discord dit combien d'envois il reste et quand le compteur repart.
    const remaining = res.headers.get('x-ratelimit-remaining');
    const resetAfter = Number(res.headers.get('x-ratelimit-reset-after'));
    if (remaining === '0' && Number.isFinite(resetAfter) && resetAfter > 0) {
      this.blockedUntil = Math.max(this.blockedUntil, this.now() + resetAfter * 1000 + 30);
    }

    if (res.ok) {
      await res.arrayBuffer().catch(() => {});
      const ms = this.now() - started;
      this.stats.sent += batch.length;
      this.stats.messages++;
      this.onDelivered?.({ entries: batch, ms });
      return;
    }

    const text = await res.text().catch(() => '');
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* corps non JSON (page d'erreur Cloudflare par exemple) */
    }

    if (res.status === 429) {
      const retryAfter = Number(json?.retry_after ?? res.headers.get('retry-after') ?? 1);
      const ms = (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 1) * 1000 + 50;
      this.stats.rateLimited++;
      this.blockedUntil = Math.max(this.blockedUntil, this.now() + ms);
      this.log?.warn(`Discord : limite de débit${json?.global ? ' globale' : ''}, reprise dans ${Math.round(ms)} ms.`);
      this._requeue(batch);
      return;
    }

    if (res.status >= 500) {
      this._retryLater(batch, `HTTP ${res.status}`);
      return;
    }

    if (res.status === 401 || res.status === 403 || res.status === 404) {
      // Webhook supprimé, jeton invalide ou permission manquante : réessayer en boucle ne sert à rien.
      const lost = batch.length + this.queue.length;
      this.queue.length = 0;
      this.stats.dropped += lost;
      this.blockedUntil = this.now() + 60_000;
      const hint =
        res.status === 404
          ? 'le webhook ou le salon est introuvable (supprimé ?)'
          : res.status === 401
            ? 'le jeton est refusé'
            : "le bot n'a pas la permission d'écrire dans ce salon";
      this.log?.error(
        `Discord a refusé l'envoi (HTTP ${res.status}${json?.code ? `, code ${json.code}` : ''}) : ${hint}. ${lost} notification(s) perdue(s). Corrige la configuration puis relance.`,
      );
      return;
    }

    // 400 et autres erreurs client : le contenu est en cause.
    if (batch.length > 1) {
      for (const entry of batch) entry.solo = true;
      this._requeue(batch);
      this.log?.warn(`Discord : message groupé refusé (HTTP ${res.status}), renvoi annonce par annonce.`);
      return;
    }
    this.stats.dropped++;
    this.log?.error(`Discord : notification refusée (HTTP ${res.status}) et abandonnée : ${clamp(text, 300)}`);
  }
}
