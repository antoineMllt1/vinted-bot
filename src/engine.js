// Ordonnanceur : une seule requête Vinted à la fois, à cadence fixe, réparties entre
//
//   1. la sonde     — une recherche sans filtre qui mesure « le front » des identifiants,
//                     pour estimer l'ancienneté des annonces ;
//   2. la référence — quelques pages par marque et par groupe de catégories, pour calculer
//                     le prix moyen (au démarrage puis toutes les quelques heures) ;
//   3. la veille    — pour chaque segment (un groupe de catégories, toutes les marques du
//                     feed), la recherche « marques + catégories, prix ≤ seuil le plus haut,
//                     plus récentes d'abord ». Chaque annonce est ensuite comparée au seuil
//                     de SA marque.
//
// Pourquoi la rotation de variantes : Vinted met chaque recherche en cache ~120 s. Une
// même URL ne montre donc rien de neuf pendant deux minutes. En faisant varier le plafond
// de prix de quelques centimes (résultats identiques, clé de cache différente) on obtient
// à chaque fois l'état réel du catalogue. Les annonces un peu au-dessus du vrai seuil
// sont écartées ici, côté bot.

import { normalize } from './catalogs.js';
import { sizeMatches } from './config.js';
import { METHOD_LABELS, priceStats, referenceValue, thresholdFor } from './pricing.js';
import { sleep } from './log.js';
import { MAX_PER_PAGE, VintedError } from './vinted.js';

const BLOCK_BACKOFF_MS = [10 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000];
const PROBE_PRICE_BASE = 900_000;
const NO_CAP_BASE = 1_000_000; // « sans plafond » : un plafond énorme qu'on fait varier d'un euro
const PROBE_PER_PAGE = 24;
const KEY_STEP = 0.01;
const MAX_KEYS = 600;
const SEGMENT_PAUSE_MS = 10 * 60_000;
const REF_RETRY_MS = 60 * 60_000;
const NOTIFIED_MEMORY = 5000;
const CALIBRATION_PROBE_MS = 5000;
const CALIBRATION_GIVE_UP_MS = 60_000;

const euros = (n) => `${Number(n).toFixed(2).replace('.', ',')} €`;

export class Engine {
  /**
   * @param {object} deps
   * @param {import('./vinted.js').VintedClient} deps.client
   * @param {import('./store.js').SeenStore} deps.store
   * @param {import('./frontier.js').IdFrontier} deps.frontier
   * @param {(segment: object, item: object, info: object) => void} deps.onListing
   * @param {(event: object) => void} [deps.onSystem]
   */
  constructor({ client, store, frontier, log, settings, onListing, onSystem, now = Date.now }) {
    this.client = client;
    this.store = store;
    this.frontier = frontier;
    this.log = log;
    this.settings = settings;
    this.onListing = onListing;
    this.onSystem = onSystem ?? (() => {});
    this.now = now;
    /** @type {Map<string, object>} état d'exécution par segment */
    this.rt = new Map();
    /** @type {Map<string, object>} un prix moyen à calculer par (marque × groupe de catégories) */
    this.units = new Map();
    this.blockedUntil = 0;
    this.blockLevel = 0;
    this.lastBlockAt = 0;
    this.wasBlocked = false;
    this.errorUntil = 0;
    this.errorStreak = 0;
    this.lastProbeAt = 0;
    this.firstProbeAt = 0;
    this.calibrationWarned = false;
    this.probeKey = 0;
    this.probes = 0;
    this.ticks = 0;
    this.notified = new Map();
    this.counters = { requests: 0, polls: 0, fresh: 0, notified: 0, tooOld: 0, errors: 0 };
  }

  /** Remplace la liste des segments en conservant l'état de ceux qui n'ont pas changé. */
  setSegments(segments) {
    const next = new Map();
    const units = new Map();
    for (const seg of segments) {
      const prev = this.rt.get(seg.key);
      const rt = prev
        ? { ...prev, seg }
        : { seg, keyIndex: 0, pausedUntil: 0, lastPollAt: 0, polls: 0, lastWarnAt: 0 };
      rt.units = [];
      if (!seg.postAll) {
        const refs = seg.refs ?? [{ key: seg.key, brandId: seg.brandIds[0], brand: seg.brands[0] ?? '' }];
        refs.forEach((ref, order) => {
          let unit = units.get(ref.key);
          if (!unit) {
            unit = { job: null, retryAt: 0, ...this.units.get(ref.key), key: ref.key, brandId: ref.brandId, brand: ref.brand, order, seg };
            units.set(ref.key, unit);
          }
          rt.units.push(unit);
        });
      }
      next.set(seg.key, rt);
    }
    this.rt = next;
    // Les prix moyens se calculent marque par marque (la première du feed d'abord, dans toutes
    // ses catégories) : chaque recherche devient ainsi utile au bout de quelques requêtes.
    this.units = new Map([...units.values()].sort((x, y) => x.order - y.order).map((u) => [u.key, u]));
    const retained = segments.flatMap((seg) => seg.retainKeys ?? []);
    this.store.prune([...new Set([...next.keys(), ...units.keys(), ...retained])]);
  }

  _ref(key) {
    const ref = this.store.get(key).ref;
    return ref && ref.stats && ref.stats.n ? ref : null;
  }

  /** Prix moyen et seuil d'une marque dans un segment ; null tant qu'il n'est pas calculé. */
  _unitPricing(seg, unit) {
    const ref = this._ref(unit.key);
    if (!ref) return null;
    const reference = referenceValue(ref.stats, seg.reference);
    let cap = thresholdFor(reference, seg.discount);
    if (cap && seg.maxPrice > 0) cap = Math.min(cap, seg.maxPrice);
    return cap ? { reference, cap, stats: ref.stats, computedAt: ref.computedAt, brand: unit.brand } : null;
  }

  /**
   * Seuils actuels d'un segment ; null tant qu'aucun prix moyen n'est calculé.
   *  - `cap`     : plafond envoyé à Vinted (le seuil le plus haut parmi les marques) ;
   *  - `byBrand` : prix moyen et seuil de chaque marque (clé = nom normalisé).
   * En mode « tout poster » il n'y a ni prix moyen ni seuil (cap = prix maximum du feed, ou null).
   */
  pricing(rt) {
    const { seg } = rt;
    if (seg.postAll) return { reference: null, cap: seg.maxPrice > 0 ? seg.maxPrice : null, stats: null, computedAt: 0, byBrand: null };
    const byBrand = new Map();
    let cap = 0;
    let only = null;
    for (const unit of rt.units) {
      const p = this._unitPricing(seg, unit);
      if (!p) continue;
      byBrand.set(normalize(unit.brand), p);
      cap = Math.max(cap, p.cap);
      only = p;
    }
    if (!byBrand.size) return null;
    return rt.units.length === 1 ? { ...only, byBrand } : { reference: null, stats: null, computedAt: 0, cap, byBrand };
  }

  /** Seuil applicable à une annonce : celui de sa marque. */
  _itemPricing(rt, item, pricing) {
    if (!pricing.byBrand) return pricing;
    return pricing.byBrand.get(normalize(item.brand ?? '')) ?? (rt.units.length === 1 ? pricing : null);
  }

  _readySegments(now) {
    return [...this.rt.values()].filter((rt) => rt.pausedUntil <= now && this.pricing(rt));
  }

  /** Intervalle réel entre deux requêtes : doublé pendant 3 h après un refus de Vinted. */
  intervalMs() {
    return this.settings.requestIntervalMs * (this.blockLevel > 0 ? 2 : 1);
  }

  /**
   * La veille attend que le rythme des identifiants soit mesuré (une dizaine de secondes),
   * sinon l'ancienneté des annonces serait estimée au hasard. Si la mesure n'aboutit pas
   * en une minute, on continue avec le rythme par défaut.
   */
  _ageReady(now) {
    if (this.frontier.calibrated) return true;
    if (!this.firstProbeAt || now - this.firstProbeAt < CALIBRATION_GIVE_UP_MS) return false;
    if (!this.calibrationWarned) {
      this.calibrationWarned = true;
      this.log?.warn("Rythme des annonces non mesuré après 1 min : l'ancienneté sera estimée avec la valeur par défaut.");
    }
    return this.frontier.ready;
  }

  /** Nombre de variantes nécessaires pour ne jamais réutiliser une clé de cache encore tiède. */
  _keyCount(ready) {
    const ttl = this.settings.cacheTtlSeconds;
    if (!ttl) return 1;
    const cycleSec = (this.intervalMs() / 1000) * Math.max(1, ready);
    return Math.min(MAX_KEYS, Math.max(2, Math.ceil((ttl + 10) / cycleSec) + 2));
  }

  _nextTask(now) {
    const s = this.settings;
    const all = [...this.rt.values()].filter((rt) => rt.pausedUntil <= now);
    if (!all.length) return null;

    const probeEvery = this.frontier.calibrated ? s.probeEverySeconds * 1000 : CALIBRATION_PROBE_MS;
    if (!this.frontier.ready || now - this.lastProbeAt >= probeEvery) {
      return { kind: 'probe', run: () => this._probe() };
    }
    const units = [...this.units.values()];
    const ready = all.filter((rt) => this.pricing(rt));
    const canPoll = ready.length > 0 && this._ageReady(now);
    // Feeds prioritaires (« fast ») : relus au moins toutes les deux requêtes, avant tout le reste.
    const fastDue = canPoll ? ready.filter((rt) => rt.seg.fast && now - rt.lastPollAt >= 2 * this.intervalMs() - 50) : [];
    if (fastDue.length) {
      const rt = fastDue.reduce((a, b) => (b.lastPollAt < a.lastPollAt ? b : a));
      return { kind: 'poll', rt, run: () => this._poll(rt, ready.length) };
    }
    // Prix moyens manquants : en priorité tant que rien n'est surveillé, puis une requête
    // sur deux, pour que la veille des marques déjà prêtes ne s'arrête pas.
    if (!canPoll || this.ticks % 2 === 0) {
      const missing = units.find((u) => !this._ref(u.key) && u.retryAt <= now);
      if (missing) return { kind: 'reference', unit: missing, run: () => this._referenceStep(missing) };
    }
    // Rafraîchissement d'une référence périmée : une requête sur six, pour ne pas ralentir la veille.
    if (this.ticks % 6 === 0 || !ready.length) {
      const maxAge = s.referenceRefreshHours * 3_600_000;
      const stale = units.find((u) => {
        if (u.retryAt > now) return false;
        const ref = this._ref(u.key);
        return ref ? u.job || now - ref.computedAt > maxAge : false;
      });
      if (stale) return { kind: 'reference', unit: stale, run: () => this._referenceStep(stale) };
    }
    if (!ready.length || !this._ageReady(now)) return null;
    // Le segment interrogé le moins récemment passe en premier.
    const rt = ready.reduce((a, b) => (b.lastPollAt < a.lastPollAt ? b : a));
    return { kind: 'poll', rt, run: () => this._poll(rt, ready.length) };
  }

  /** Exécute au plus une requête Vinted. */
  async tick() {
    const now = this.now();
    if (this.settings.paused) return { kind: 'paused', idleMs: 1000 };
    if (this.blockedUntil > now) return { kind: 'blocked', idleMs: this.blockedUntil - now };
    if (this.errorUntil > now) return { kind: 'backoff', idleMs: this.errorUntil - now };
    const task = this._nextTask(now);
    if (!task) return { kind: 'idle', idleMs: 500 };
    this.ticks++;
    this.counters.requests++;
    try {
      await task.run();
      this._onSuccess();
    } catch (err) {
      this._onError(err, task);
    }
    return { kind: task.kind };
  }

  async run(signal) {
    while (!signal?.aborted) {
      const started = this.now();
      let outcome;
      try {
        outcome = await this.tick();
      } catch (err) {
        this.log?.error(`Erreur inattendue dans la boucle : ${err.stack ?? err.message}`);
        outcome = { kind: 'error', idleMs: 5000 };
      }
      const elapsed = this.now() - started;
      const wait =
        outcome.idleMs !== undefined
          ? Math.min(outcome.idleMs, 30_000)
          : Math.max(0, this.intervalMs() - elapsed);
      if (wait > 0) await sleep(wait, signal);
    }
  }

  _onSuccess() {
    this.errorStreak = 0;
    const now = this.now();
    if (this.wasBlocked) {
      this.wasBlocked = false;
      this.log?.info('Vinted répond de nouveau : la veille reprend.');
      this.onSystem({ type: 'resumed' });
    }
    if (this.blockLevel > 0 && now - this.lastBlockAt > 3 * 3_600_000) this.blockLevel = 0;
  }

  _onError(err, task) {
    const now = this.now();
    this.counters.errors++;
    if (err instanceof VintedError && err.kind === 'blocked') {
      const base = BLOCK_BACKOFF_MS[Math.min(this.blockLevel, BLOCK_BACKOFF_MS.length - 1)];
      const waitMs = Math.max(base, err.retryAfterMs || 0);
      this.blockLevel++;
      this.lastBlockAt = now;
      this.blockedUntil = now + waitMs;
      this.wasBlocked = true;
      const minutes = Math.round(waitMs / 60_000);
      this.log?.error(`${err.message}. Pause complète de ${minutes} min (aucune tentative de contournement).`);
      this.onSystem({ type: 'blocked', waitMs, message: err.message });
      return;
    }
    if (err instanceof VintedError && err.kind === 'bad_request' && (task.rt || task.unit)) {
      if (task.rt) task.rt.pausedUntil = now + SEGMENT_PAUSE_MS;
      else {
        task.unit.retryAt = now + SEGMENT_PAUSE_MS;
        task.unit.job = null;
      }
      const seg = (task.rt ?? task.unit).seg;
      this.log?.error(
        `Segment « ${seg.feedName} · ${seg.label} » : requête refusée par Vinted (${err.message}). Vérifie ses catégories ; nouvel essai dans 10 min.`,
      );
      return;
    }
    this.errorStreak++;
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.errorStreak, 6));
    this.errorUntil = now + delay;
    const what = err instanceof VintedError ? `${err.kind} — ${err.message}` : (err.stack ?? err.message);
    this.log?.warn(`Requête ${task.kind} en échec (${what}). Nouvel essai dans ${Math.round(delay / 1000)} s.`);
  }

  // ───────────────────────────── sonde ─────────────────────────────

  async _probe() {
    const s = this.settings;
    const keys = s.cacheTtlSeconds ? Math.max(2, Math.ceil((s.cacheTtlSeconds + 10) / s.probeEverySeconds) + 2) : 1;
    const k = this.probeKey % keys;
    this.probeKey = k + 1;
    this.lastProbeAt = this.now();
    this.firstProbeAt ||= this.lastProbeAt;
    const res = await this.client.searchItems({ priceTo: PROBE_PRICE_BASE - k, perPage: PROBE_PER_PAGE, page: 1 });
    const at = this.now();
    if (res.items.length) {
      this.frontier.observe(Math.max(...res.items.map((i) => i.id)), { probe: true, at });
      this.probes++;
      if (this.frontier.calibrated && this.probes % 8 === 0) this.store.setMeta('idRate', Math.round(this.frontier.rate()));
    }
  }

  // ─────────────────────────── référence ───────────────────────────

  async _referenceStep(unit) {
    const { seg } = unit;
    const job = (unit.job ??= { page: 1, prices: [] });
    const res = await this.client.searchItems({
      brandIds: [unit.brandId],
      catalogIds: seg.catalogIds,
      statusIds: seg.statusIds,
      page: job.page,
    });
    const now = this.now();
    if (res.items.length) this.frontier.observe(Math.max(...res.items.map((i) => i.id)), { at: now });
    for (const item of res.items) {
      if (item.currency === 'EUR' && item.price > 0 && !item.promoted) job.prices.push(item.price);
    }
    // Vinted rend parfois une ou deux annonces de moins qu'une page pleine : on continue quand même.
    if (res.rawCount >= MAX_PER_PAGE - 6 && job.page < this.settings.referencePages) {
      job.page++;
      return;
    }
    unit.job = null;
    const stats = priceStats(job.prices);
    const brand = unit.brand && unit.brand !== seg.feedName ? ` · ${unit.brand}` : '';
    const name = `« ${seg.feedName}${brand} · ${seg.label} »`;
    if (stats.n < this.settings.minSample) {
      unit.retryAt = now + REF_RETRY_MS;
      const kept = this._ref(unit.key) ? " L'ancienne référence est conservée." : ' Cette recherche reste inactive.';
      // Avec beaucoup de marques, les combinaisons rares (peu d'annonces) sont normales : pas d'avertissement.
      const say = this.units.size > 12 ? 'info' : 'warn';
      this.log?.[say](
        `${name} : seulement ${stats.n} annonce(s) pour calculer le prix moyen (minimum ${this.settings.minSample}).${kept} Nouvel essai dans 1 h.`,
      );
      return;
    }
    this.store.setRef(unit.key, { stats, computedAt: now });
    const p = this._unitPricing(seg, unit);
    this.log?.info(
      `${name} : ${METHOD_LABELS[seg.reference]} ${euros(p.reference)} sur ${stats.n} annonces (médiane ${euros(stats.median)}, de ${euros(stats.p10)} à ${euros(stats.p90)} pour 80 % d'entre elles) → alerte à ${euros(p.cap)} ou moins (−${Math.round(seg.discount * 100)} %).`,
    );
  }

  // ───────────────────────────── veille ─────────────────────────────

  async _poll(rt, readyCount) {
    const { seg } = rt;
    const pricing = this.pricing(rt);
    // Un feed prioritaire peut être relu à chaque requête : assez de variantes pour ce rythme-là.
    const keys = this._keyCount(seg.fast ? 1 : readyCount);
    const k = rt.keyIndex % keys;
    rt.keyIndex = k + 1;
    rt.lastPollAt = this.now();
    const res = await this.client.searchItems({
      brandIds: seg.brandIds,
      catalogIds: seg.catalogIds,
      statusIds: seg.statusIds,
      priceFrom: seg.minPrice > 0 ? seg.minPrice : undefined,
      priceTo: pricing.cap === null ? NO_CAP_BASE - k : pricing.cap + k * KEY_STEP,
      page: 1,
    });
    const at = this.now();
    rt.polls++;
    this.counters.polls++;
    if (res.items.length) this.frontier.observe(Math.max(...res.items.map((i) => i.id)), { at });

    const name = `« ${seg.feedName} · ${seg.label} »`;
    // Garde-fou : un filtre mal compris par Vinted est ignoré en silence et élargit la recherche.
    if (seg.brands.length) {
      const branded = res.items.filter((i) => i.brand);
      const wanted = new Set(seg.brands.map(normalize));
      const matching = branded.filter((i) => wanted.has(normalize(i.brand))).length;
      if (branded.length >= 10 && matching < branded.length / 2) {
        if (at - rt.lastWarnAt > SEGMENT_PAUSE_MS) {
          rt.lastWarnAt = at;
          this.log?.warn(
            `${name} : ${matching}/${branded.length} annonces seulement sont d'une marque demandée — le filtre semble ignoré par Vinted, réponse écartée.`,
          );
        }
        return;
      }
    }

    const state = this.store.get(seg.key);
    const fresh = res.items.filter((i) => !state.ids.has(i.id));
    const wasPrimed = state.primed;
    if (fresh.length) this.store.add(seg.key, fresh.map((i) => i.id));
    if (!wasPrimed) {
      this.store.markPrimed(seg.key);
      if (!this.settings.notifyExistingOnStart) {
        const under = pricing.cap === null ? '' : ` sous ${euros(pricing.cap)}`;
        this.log?.info(`${name} : veille lancée (${res.items.length} annonces déjà en ligne${under}, ignorées).`);
        return;
      }
    }
    this.counters.fresh += fresh.length;
    if (wasPrimed && fresh.length >= MAX_PER_PAGE - 6) {
      this.log?.warn(`${name} : ${fresh.length} nouveautés d'un coup, la page est pleine — des annonces ont pu être manquées.`);
    }

    for (const item of fresh) {
      const verdict = this._evaluate(rt, item, pricing, at);
      if (!verdict.ok) {
        if (verdict.reason === 'trop ancienne') this.counters.tooOld++;
        this.log?.debug(`${name} : ${item.id} écartée (${verdict.reason}) — ${item.title}`);
        continue;
      }
      this.counters.notified++;
      this.onListing(seg, item, verdict.info);
    }
  }

  _evaluate(rt, item, segPricing, at) {
    const { seg } = rt;
    if (item.currency !== 'EUR' || !(item.price > 0)) return { ok: false, reason: 'prix illisible' };
    if (seg.mutedBrands?.length && seg.mutedBrands.includes(normalize(item.brand ?? ''))) return { ok: false, reason: 'marque désactivée' };
    if (seg.conditions?.length && !seg.conditions.includes(normalize(item.condition ?? ''))) return { ok: false, reason: 'état non voulu' };
    if (seg.sizes?.length && !sizeMatches(item.size, seg.sizes)) return { ok: false, reason: 'taille non voulue' };
    const pricing = this._itemPricing(rt, item, segPricing);
    if (!pricing) return { ok: false, reason: `pas de prix moyen pour la marque « ${item.brand || '?'} »` };
    if (pricing.cap !== null && item.price > pricing.cap + 1e-9) return { ok: false, reason: 'au-dessus du seuil' };
    if (seg.minPrice > 0 && item.price < seg.minPrice) return { ok: false, reason: 'sous le prix minimum' };
    const title = normalize(item.title);
    const hit = seg.exclude.find((w) => title.includes(normalize(w)));
    if (hit) return { ok: false, reason: `mot exclu « ${hit} »` };
    if (seg.include.length && !seg.include.some((w) => title.includes(normalize(w)))) {
      return { ok: false, reason: 'aucun mot requis' };
    }
    const maxAge = seg.maxAgeSeconds ?? this.settings.maxAgeSeconds;
    const ageSeconds = this.frontier.ageSeconds(item.id, at);
    if (ageSeconds === null) return { ok: false, reason: 'ancienneté inconnue' };
    if (ageSeconds > maxAge) return { ok: false, reason: 'trop ancienne' };
    // Une annonce part une fois par feed : deux feeds différents (bonnes affaires, flux complet)
    // peuvent chacun la poster dans leurs salons.
    const notifiedKey = `${seg.feedName}\u0000${item.id}`;
    if (this.notified.has(notifiedKey)) return { ok: false, reason: 'déjà notifiée' };
    this.notified.set(notifiedKey, at);
    if (this.notified.size > NOTIFIED_MEMORY) {
      for (const id of this.notified.keys()) {
        this.notified.delete(id);
        if (this.notified.size <= NOTIFIED_MEMORY * 0.8) break;
      }
    }
    return {
      ok: true,
      info: {
        reference: pricing.reference,
        cap: pricing.cap,
        sample: pricing.stats?.n ?? 0,
        discount: pricing.reference ? 1 - item.price / pricing.reference : null,
        ageSeconds,
        // Heure de mise en ligne estimée d'après le numéro de l'annonce (Vinted ne la donne pas).
        postedAt: Math.round(at - ageSeconds * 1000),
        ageCalibrated: this.frontier.calibrated,
        detectedAt: at,
      },
    };
  }

  /** Résumé lisible de l'état, pour les journaux et --check. */
  summary() {
    const now = this.now();
    const ready = this._readySegments(now);
    const units = [...this.units.values()];
    const fast = ready.filter((rt) => rt.seg.fast).length;
    const slow = ready.length - fast;
    const interval = this.intervalMs() / 1000;
    // Les feeds prioritaires prennent une requête sur deux ; les autres se partagent le reste.
    const cycleSec = fast ? interval * Math.max(1, slow) * 2 : interval * Math.max(1, ready.length);
    const fastSec = fast ? (slow ? 2 * interval : interval * fast) : 0;
    return {
      segments: this.rt.size,
      fastSegments: fast,
      fastSeconds: Math.round(fastSec * 10) / 10,
      ready: ready.length,
      cycleSeconds: Math.round(cycleSec * 10) / 10,
      keysPerSegment: this._keyCount(ready.length),
      references: units.length,
      referencesReady: units.filter((u) => this._ref(u.key)).length,
      idRate: Math.round(this.frontier.rate()),
      calibrated: this.frontier.calibrated,
      blockedForMs: Math.max(0, this.blockedUntil - now),
      ...this.counters,
    };
  }
}
