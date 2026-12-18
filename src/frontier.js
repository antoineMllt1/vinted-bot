// Estimation de l'ancienneté d'une annonce à partir de son identifiant.
//
// Les réponses de Vinted ne contiennent aucune date de publication. Mais les identifiants
// d'annonces sont attribués dans l'ordre, à un rythme assez régulier (≈ 80 par seconde la
// nuit, plus en journée). En suivant le plus grand identifiant visible au fil du temps
// (« le front »), on peut estimer depuis combien de temps une annonce existe :
//     âge ≈ (front maintenant − identifiant) ÷ rythme
// C'est une estimation, pas une mesure : elle sert à écarter les vieilles annonces qui
// remontent dans les résultats, pas à afficher une heure exacte.

const WINDOW_MS = 4 * 60 * 1000;
const MIN_SPAN_MS = 8000;
const MIN_RATE = 15;
const MAX_RATE = 1500;

export class IdFrontier {
  constructor({ defaultRate = 85, now = Date.now } = {}) {
    this.now = now;
    this.defaultRate = defaultRate;
    /** @type {{t: number, id: number}[]} mesures du front (sondes sans filtre) */
    this.samples = [];
    this.maxId = 0;
    this.maxAt = 0;
    this._rate = null;
  }

  /** Reprend un rythme mesuré lors d'une exécution précédente. */
  seedRate(rate) {
    if (Number.isFinite(rate) && rate >= MIN_RATE && rate <= MAX_RATE) this.defaultRate = rate;
  }

  /**
   * @param {number} maxId plus grand identifiant d'une réponse
   * @param {{probe?: boolean, at?: number}} [opts] probe = réponse d'une sonde sans filtre,
   *        seule source fiable pour mesurer le rythme
   */
  observe(maxId, { probe = false, at = this.now() } = {}) {
    if (!Number.isFinite(maxId) || maxId <= 0) return;
    if (probe) {
      const last = this.samples[this.samples.length - 1];
      if (!last || maxId > last.id) {
        this.samples.push({ t: at, id: maxId });
        while (this.samples.length > 2 && at - this.samples[0].t > WINDOW_MS) this.samples.shift();
        this._rate = null;
      }
    }
    // Une sonde donne le front réel : on repart d'elle (ce qui corrige toute dérive de
    // l'extrapolation). Les autres réponses ne comptent que si elles sont en avance.
    if (probe ? maxId >= this.maxId : maxId > this.frontierAt(at)) {
      this.maxId = maxId;
      this.maxAt = at;
    }
  }

  /** Identifiants créés par seconde. */
  rate() {
    if (this._rate !== null) return this._rate;
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (!first || !last || last.t - first.t < MIN_SPAN_MS) return this.defaultRate;
    const r = ((last.id - first.id) / (last.t - first.t)) * 1000;
    this._rate = Math.min(MAX_RATE, Math.max(MIN_RATE, r));
    return this._rate;
  }

  get calibrated() {
    return this.samples.length >= 2 && this.samples[this.samples.length - 1].t - this.samples[0].t >= MIN_SPAN_MS;
  }

  get ready() {
    return this.maxId > 0;
  }

  /** Plus grand identifiant attendu à l'instant t (extrapolé depuis la dernière mesure, 60 s au plus). */
  frontierAt(t = this.now()) {
    if (!this.maxId) return 0;
    const ahead = Math.min(60_000, Math.max(0, t - this.maxAt));
    return this.maxId + (this.rate() * ahead) / 1000;
  }

  /** Âge estimé en secondes, ou null tant qu'aucun front n'a été mesuré. */
  ageSeconds(id, t = this.now()) {
    if (!this.ready) return null;
    return Math.max(0, (this.frontierAt(t) - id) / this.rate());
  }
}
