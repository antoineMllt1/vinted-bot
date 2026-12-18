// Flux gratuit : un salon d'aperçu, volontairement moins bon que les salons payants.
//
//   - Retard : une carte n'y arrive qu'après `delayMs` (5 min par défaut) ; les clients l'ont eue en direct.
//   - Volume limité : `perHour` cartes par heure au plus (20 par défaut), espacées régulièrement
//     (une toutes les 3 min pour 20/h).
//   - Tri : les meilleures affaires (remise ≥ `reserveDiscount`, −40 % par défaut) restent réservées
//     aux clients et ne passent jamais ici. Parmi les autres cartes dont le retard est écoulé, la plus
//     forte remise passe en premier : des affaires correctes, pas les toutes meilleures. Une carte qui
//     n'a pas été choisie dans les `maxLateMs` (10 min) après son heure est oubliée.
//   - Teaser : toutes les `teaserEveryMs` (1 h par défaut, 0 = jamais), un message avec les vrais
//     chiffres de la période (cartes reçues en direct par les clients, dont les meilleures, et cartes
//     montrées ici), suivi d'un texte d'appel facultatif.
//
// Ce flux passe toujours après les salons payants : il a sa propre file et son propre salon (une
// carte payante n'attend jamais derrière lui), et il ne lâche une carte que si aucun salon payant
// n'a de carte en attente d'envoi (isBusy) et si sa propre file vers Discord est presque vide.
// Les cartes en attente ne sont pas gardées sur disque : un redémarrage les perd.

const TICK_MS = 1000;
const HOUR_MS = 3_600_000;

/** Mention ajoutée en tête des cartes du flux gratuit. */
export const freeNotice = (delayMs) => {
  const minutes = Math.max(1, Math.round(delayMs / 60_000));
  return `⏳ *Flux gratuit : ${minutes} min de retard — les clients l'ont reçue en direct.*`;
};

/** Copie d'une carte pour le flux gratuit : mention de retard, aucune mention de rôle. */
export function freeEntry(entry, delayMs) {
  const embed = structuredClone(entry.embed);
  embed.description = [freeNotice(delayMs), embed.description].filter(Boolean).join('\n');
  const out = { embed, meta: entry.meta };
  if (Array.isArray(entry.extraEmbeds) && entry.extraEmbeds.length) out.extraEmbeds = structuredClone(entry.extraEmbeds);
  return out;
}

const period = (ms) => {
  const minutes = Math.round(ms / 60_000);
  if (minutes === 60) return 'Cette dernière heure';
  if (minutes % 60 === 0) return `Ces ${minutes / 60} dernières heures`;
  return `Ces ${minutes} dernières minutes`;
};

/** Texte du message périodique du salon gratuit, avec les chiffres comptés par le bot. */
export function teaserText({ periodMs, received, top, shown, delayMs, reservePct, callToAction = '' }) {
  const best = reservePct > 0 ? `, dont ${top} à −${reservePct} % ou plus` : '';
  const lines = [
    `${period(periodMs)}, les clients ont reçu **${received}** annonce(s) en direct${best}.`,
    `Ici, tu en as vu ${shown}, avec ${Math.max(1, Math.round(delayMs / 60_000))} min de retard.`,
  ];
  if (callToAction) lines.push('', callToAction);
  return lines.join('\n');
}

export class DelayedRelay {
  /**
   * @param {object} deps
   * @param {{enqueue: (entry: object) => void, queue: object[]}} deps.sender salon du flux gratuit
   * @param {number} deps.delayMs retard appliqué à chaque carte
   * @param {number} [deps.perHour] cartes par heure au plus
   * @param {number} [deps.reserveDiscount] remise (0 à 1) à partir de laquelle une carte reste réservée aux clients ; 0 = aucune
   * @param {number} [deps.teaserEveryMs] intervalle du message teaser ; 0 = jamais
   * @param {() => boolean} [deps.isBusy] vrai quand un salon payant a des cartes en attente d'envoi
   */
  constructor({
    sender,
    delayMs,
    perHour = 20,
    reserveDiscount = 0.4,
    teaserEveryMs = HOUR_MS,
    callToAction = '',
    maxPending = 1000,
    maxQueued = 3,
    maxLateMs = 10 * 60_000,
    isBusy = () => false,
    log,
    now = Date.now,
    tickMs = TICK_MS,
    setTimer = setInterval,
    clearTimer = clearInterval,
  }) {
    this.sender = sender;
    this.isBusy = isBusy;
    this.log = log;
    this.now = now;
    this.tickMs = tickMs;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.maxQueued = maxQueued;
    this.maxLateMs = maxLateMs;
    this.timer = null;
    this.pending = []; // dans l'ordre d'arrivée
    this.lastForwardAt = -Infinity;
    this.stats = { received: 0, reserved: 0, forwarded: 0, expired: 0, droppedFull: 0, teasers: 0 };
    this.period = { received: 0, top: 0, shown: 0 };
    this.lastWarnAt = 0;
    this.configure({ delayMs, perHour, reserveDiscount, teaserEveryMs, callToAction, maxPending });
  }

  /** Applique de nouveaux réglages (rechargement de config.json) sans perdre les cartes en attente. */
  configure({ delayMs, perHour, reserveDiscount, teaserEveryMs, callToAction, maxPending }) {
    if (delayMs !== undefined) this.delayMs = delayMs;
    if (perHour !== undefined) this.perHour = perHour;
    if (reserveDiscount !== undefined) this.reserveDiscount = reserveDiscount;
    if (callToAction !== undefined) this.callToAction = callToAction;
    if (maxPending !== undefined) this.maxPending = maxPending;
    if (teaserEveryMs !== undefined && teaserEveryMs !== this.teaserEveryMs) {
      this.teaserEveryMs = teaserEveryMs;
      this.periodStart = this.now();
      this.nextTeaserAt = teaserEveryMs > 0 ? this.periodStart + teaserEveryMs : Infinity;
    }
  }

  start() {
    if (this.timer) return;
    this.timer = this.setTimer(() => this.pump(), this.tickMs);
    this.timer?.unref?.();
  }

  stop() {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
  }

  /**
   * Note une carte envoyée en direct aux clients, et la garde de côté si elle peut passer ici.
   * @param {object} entry la carte telle qu'envoyée aux salons payants (elle n'est pas modifiée)
   * @param {{discount?: number|null}} [info]
   */
  push(entry, info = {}) {
    this.stats.received++;
    this.period.received++;
    const discount = Number.isFinite(info.discount) ? info.discount : null;
    const top = this.reserveDiscount > 0 && discount !== null && discount >= this.reserveDiscount - 1e-9;
    if (top) {
      // Les meilleures affaires restent aux clients : comptées pour le teaser, jamais montrées ici.
      this.stats.reserved++;
      this.period.top++;
      return;
    }
    this.pending.push({ entry, at: this.now(), score: discount ?? -1 });
    while (this.pending.length > this.maxPending) {
      this.pending.shift();
      this.stats.droppedFull++;
      const at = this.now();
      if (at - this.lastWarnAt > 5 * 60_000) {
        this.lastWarnAt = at;
        this.log?.warn(`Flux gratuit : plus de ${this.maxPending} cartes en attente, les plus anciennes sont oubliées (les salons payants ne sont pas touchés).`);
      }
    }
  }

  /** Toutes les secondes : oublie les cartes trop vieilles, envoie le teaser, puis au plus une carte. */
  pump() {
    const now = this.now();
    while (this.pending.length && now - (this.pending[0].at + this.delayMs) > this.maxLateMs) {
      this.pending.shift();
      this.stats.expired++;
    }
    if (now >= this.nextTeaserAt) this._teaser(now);
    if (this.perHour <= 0 || now - this.lastForwardAt < HOUR_MS / this.perHour) return;
    if (this.isBusy() || this.sender.queue.length >= this.maxQueued) return;
    // Parmi les cartes dont le retard est écoulé : la plus forte remise (à égalité, la plus ancienne).
    let pick = -1;
    for (let i = 0; i < this.pending.length && this.pending[i].at + this.delayMs <= now; i++) {
      if (pick < 0 || this.pending[i].score > this.pending[pick].score) pick = i;
    }
    if (pick < 0) return;
    const [chosen] = this.pending.splice(pick, 1);
    this.sender.enqueue(freeEntry(chosen.entry, this.delayMs));
    this.lastForwardAt = now;
    this.stats.forwarded++;
    this.period.shown++;
  }

  _teaser(now) {
    const p = this.period;
    this.period = { received: 0, top: 0, shown: 0 };
    const periodMs = this.teaserEveryMs;
    this.periodStart = now;
    this.nextTeaserAt = now + this.teaserEveryMs;
    if (!p.received) return; // rien à raconter (la nuit, ou veille en pause)
    this.stats.teasers++;
    this.sender.enqueue({
      embed: {
        title: 'Pendant ce temps, côté clients',
        description: teaserText({
          periodMs,
          received: p.received,
          top: p.top,
          shown: p.shown,
          delayMs: this.delayMs,
          reservePct: Math.round(this.reserveDiscount * 100),
          callToAction: this.callToAction,
        }),
        color: 0xf1c40f,
        timestamp: new Date(now).toISOString(),
      },
    });
  }
}
