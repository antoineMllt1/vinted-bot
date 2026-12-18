// Aiguillage des cartes vers les salons Discord : le salon du feed, les salons par marque, les
// salons d'un VIP, et à part le salon du flux gratuit. Une file d'envoi par salon (DiscordSender).

import { normalize } from './catalogs.js';
import { ConfigError, sizeMatches } from './config.js';
import { DiscordSender, resolveDestination } from './discord.js';

export class Router {
  /**
   * @param {object} config réglages lus par parseConfig
   * @param {object} log
   * @param {{makeSender?: (dest: object, opts: object) => DiscordSender}} [opts]
   */
  constructor(config, log, { makeSender = (dest, opts) => new DiscordSender(dest, opts) } = {}) {
    this.config = config;
    this.log = log;
    this.makeSender = makeSender;
    this.senders = new Map();
    this.bySegment = new Map();
    this.routes = new Map(); // segment → [{ brands: Set, sender }] : salons supplémentaires par marque
    this.extras = new Map(); // segment → [sender] : salons du bot donnés par numéro (VIP)
    this.default = null;
    this.free = null; // salon du flux gratuit, hors de this.senders
  }

  _senderOptions() {
    return {
      log: this.log,
      username: this.config.username,
      onDelivered: ({ entries, ms }) => {
        const waits = entries.map((e) => Date.now() - (e.meta?.detectedAt ?? Date.now()));
        this.log.debug(`Discord : ${entries.length} annonce(s) remise(s) en ${ms} ms (${Math.max(...waits)} ms après détection).`);
      },
    };
  }

  _sender(dest) {
    let sender = this.senders.get(dest.url);
    if (!sender) {
      sender = this.makeSender(dest, this._senderOptions());
      this.senders.set(dest.url, sender);
    }
    return sender;
  }

  /**
   * Vérifie les destinations et prépare l'aiguillage. Lève une erreur claire si rien n'est configuré.
   * @param {object[]} segments recherches surveillées
   * @param {object[]} [derived] feeds dérivés (flux perso), qui n'ont que des salons à eux
   */
  setup(segments, derived = []) {
    const { discord } = this.config;
    let fallbackError = null;
    try {
      this.default = this._sender(resolveDestination(discord));
    } catch (err) {
      fallbackError = new ConfigError(
        `${err.message}\nMets l'adresse du webhook dans le fichier .env (voir .env.example), ou lance « node . --dry-run » pour essayer sans Discord.`,
      );
    }
    this.bySegment.clear();
    this.routes.clear();
    this.extras.clear();
    for (const seg of [...segments, ...derived]) {
      let sender = seg.derived ? null : this.default;
      try {
        if (seg.webhookUrl) sender = this._sender(resolveDestination({ webhookUrl: seg.webhookUrl }));
        else if (seg.channelId) sender = this._sender(resolveDestination({ botToken: discord.botToken, channelId: seg.channelId }));
      } catch (err) {
        if (!this.default) throw new ConfigError(`Feed « ${seg.feedName} » : ${err.message}`);
        this.log.error(`Feed « ${seg.feedName} » : destination Discord invalide (${err.message}) — salon par défaut utilisé.`);
      }
      if (!sender && !seg.derived) throw fallbackError;
      if (sender) this.bySegment.set(seg.key, sender);
      const routes = [];
      for (const ch of seg.channels ?? []) {
        try {
          let dest;
          if (ch.webhookUrl) dest = resolveDestination({ webhookUrl: ch.webhookUrl });
          else if (ch.channelId) {
            if (!discord.botToken) throw new Error('DISCORD_BOT_TOKEN est absent : le bot ne peut pas écrire dans ce salon');
            dest = resolveDestination({ botToken: discord.botToken, channelId: ch.channelId });
          } else {
            const missing = ch.webhookEnv || ch.channelEnv;
            throw new Error(missing ? `la variable ${missing} est absente du fichier .env` : 'aucune adresse de webhook ni aucun salon');
          }
          routes.push({ brands: new Set(ch.brands.map(normalize)), sizes: ch.sizes ?? [], sender: this._sender(dest) });
        } catch (err) {
          this.log.error(`Feed « ${seg.feedName} », salon « ${ch.name} » : ${err.message} — ce salon est ignoré.`);
        }
      }
      this.routes.set(seg.key, routes);
      const extras = [];
      for (const id of seg.channelIds ?? []) {
        try {
          if (!discord.botToken) throw new Error('DISCORD_BOT_TOKEN est absent : le bot ne peut pas écrire dans ce salon');
          extras.push(this._sender(resolveDestination({ botToken: discord.botToken, channelId: id })));
        } catch (err) {
          this.log.error(`Feed « ${seg.feedName} », salon ${id} : ${err.message} — ce salon est ignoré.`);
        }
      }
      this.extras.set(seg.key, extras);
    }
    if (!this.default) this.default = [...this.bySegment.values()][0] ?? null;
  }

  /**
   * Salon du flux gratuit (le bot y écrit avec son jeton). Une file à part : elle ne retarde jamais
   * les salons payants, même si elle vise par erreur le même salon.
   * @returns {DiscordSender|null}
   */
  setupFree(channelId) {
    const { botToken } = this.config.discord;
    if (!channelId) {
      this.free = null;
      return null;
    }
    if (!botToken) throw new ConfigError('DISCORD_CHANNEL_FREE demande aussi DISCORD_BOT_TOKEN (le bot écrit lui-même dans ce salon).');
    const dest = resolveDestination({ botToken, channelId });
    if (this.free?.dest?.url !== dest.url) this.free = this.makeSender(dest, this._senderOptions());
    return this.free;
  }

  /**
   * Vrai dès qu'un salon payant (salon principal, salons par marque, flux perso, VIP) a une carte en
   * attente d'envoi : le flux gratuit patiente, il ne passe jamais avant une carte payante.
   */
  busy() {
    for (const s of this.senders.values()) if ((s.queue?.length ?? 0) > 0) return true;
    return false;
  }

  /** Envoie dans le salon du feed (sauf « mainChannel: false »), puis dans chaque salon réservé à la marque. */
  send(seg, entry, item = {}) {
    const main = seg.mainChannel === false ? null : (this.bySegment.get(seg.key) ?? (seg.derived ? null : this.default));
    const targets = new Set(main ? [main] : []);
    const b = normalize(item.brand ?? '');
    for (const route of this.routes.get(seg.key) ?? []) {
      if (route.brands.has(b) && sizeMatches(item.size, route.sizes)) targets.add(route.sender);
    }
    for (const sender of this.extras.get(seg.key) ?? []) targets.add(sender);
    for (const sender of targets) sender.enqueue(entry);
  }

  system(embed) {
    this.default?.enqueue({ embed });
  }

  async flush(timeoutMs) {
    await Promise.all([...this.senders.values(), ...(this.free ? [this.free] : [])].map((s) => s.flush(timeoutMs)));
  }

  get stats() {
    const total = { sent: 0, dropped: 0 };
    for (const s of this.senders.values()) {
      total.sent += s.stats.sent;
      total.dropped += s.stats.dropped;
    }
    return total;
  }
}
