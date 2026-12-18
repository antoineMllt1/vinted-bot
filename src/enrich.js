/**
 * Détails en plus pour les cartes du flux : note du vendeur (avec son pays) et photos de l'annonce.
 *
 * Deux lectures publiques de plus par annonce, que le site fait lui aussi : le dressing du vendeur
 * (les photos, en premier) puis son profil (la note, gardée une heure par vendeur). Vinted limite
 * ces lectures : une à la fois, espacées d'au moins `minGapMs` ; quand des cartes attendent, la
 * note d'un nouveau vendeur est sautée pour garder les photos ; au-delà de `maxWaiting` cartes en
 * attente, les suivantes partent sans détails. Au premier refus (403, 429, défi), plus aucune
 * lecture de détails pendant 30 minutes, puis reprise un tiers plus lentement (5 s au plus).
 * Une carte n'attend jamais plus de `timeoutMs`.
 */

import { sleep } from './log.js';
import { VintedError } from './vinted.js';

const PAUSE_AFTER_REFUSAL_MS = 30 * 60_000;

export class Enricher {
  constructor({ client, log, minGapMs = 1500, timeoutMs = 8000, maxWaiting = 8, sellerQueueLimit = 2, sellerTtlMs = 3_600_000, now = Date.now, sleepImpl = sleep } = {}) {
    this.client = client;
    this.log = log;
    this.minGapMs = minGapMs;
    this.timeoutMs = timeoutMs;
    this.maxWaiting = maxWaiting;
    this.sellerQueueLimit = sellerQueueLimit;
    this.sellerTtlMs = sellerTtlMs;
    this.now = now;
    this.sleep = sleepImpl;
    this.sellers = new Map(); // id → { at, profile }
    this.chain = Promise.resolve();
    this.waiting = 0;
    this.lastAt = 0;
    this.pausedUntil = 0;
    this.stats = { enriched: 0, skipped: 0, errors: 0 };
  }

  /** Une lecture Vinted, à son tour et au bon rythme. */
  _call(fn) {
    const run = this.chain.then(async () => {
      if (this.pausedUntil > this.now()) throw new Error('détails en pause');
      const wait = this.lastAt + this.minGapMs - this.now();
      if (wait > 0) await this.sleep(wait);
      this.lastAt = this.now();
      return fn();
    });
    this.chain = run.catch(() => {});
    return run;
  }

  _refused(err) {
    if (err instanceof VintedError && (err.kind === 'blocked' || err.status === 429 || err.status === 403)) {
      this.pausedUntil = this.now() + PAUSE_AFTER_REFUSAL_MS;
      this.minGapMs = Math.min(5000, Math.round(this.minGapMs * 1.33));
      this.log?.warn(`Détails des annonces (photos, note du vendeur) : Vinted refuse (${err.message}). Pause de 30 min, les cartes partent sans ces détails ; ensuite une lecture toutes les ${(this.minGapMs / 1000).toFixed(1).replace('.', ',')} s.`);
      return true;
    }
    return false;
  }

  async _seller(id) {
    const hit = this.sellers.get(id);
    if (hit && this.now() - hit.at < this.sellerTtlMs) return hit.profile;
    // Des cartes attendent : les photos d'abord, la note d'un nouveau vendeur attendra.
    if (this.waiting > this.sellerQueueLimit) return null;
    const profile = await this._call(() => this.client.sellerProfile(id));
    this.sellers.set(id, { at: this.now(), profile });
    if (this.sellers.size > 2000) this.sellers.delete(this.sellers.keys().next().value);
    return profile;
  }

  /**
   * @returns {Promise<{photos: string[], seller: object|null}|null>} null si rien n'a pu être lu à temps
   */
  async enrich(item) {
    if (!item?.sellerId || this.pausedUntil > this.now() || this.waiting >= this.maxWaiting) {
      this.stats.skipped++;
      return null;
    }
    this.waiting++;
    const work = (async () => {
      const out = { photos: [], seller: null };
      try {
        out.photos = await this._call(() => this.client.itemPhotos(item.sellerId, item.id));
        out.seller = await this._seller(item.sellerId);
      } catch (err) {
        if (!this._refused(err)) {
          this.stats.errors++;
          this.log?.debug(`Détails de l'annonce ${item.id} indisponibles : ${err.message}`);
        }
      }
      return out.seller || out.photos.length ? out : null;
    })();
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), this.timeoutMs);
      timer.unref?.();
    });
    try {
      const result = await Promise.race([work, timeout]);
      if (result) this.stats.enriched++;
      else this.stats.skipped++;
      return result;
    } finally {
      clearTimeout(timer);
      work.finally(() => this.waiting--);
    }
  }
}
