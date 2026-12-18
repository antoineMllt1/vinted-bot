// Mémoire persistante : pour chaque segment surveillé, les identifiants d'annonces déjà vus,
// le plus grand identifiant rencontré et le prix de référence calculé. Survit aux
// redémarrages pour ne jamais renvoyer deux fois la même annonce.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const MAX_IDS_PER_SEARCH = 6000;

export class SeenStore {
  /**
   * @param {string|null} file chemin du fichier d'état (null = mémoire seule, pour les tests)
   */
  constructor(file, { log, flushDelayMs = 1500 } = {}) {
    this.file = file;
    this.log = log;
    this.flushDelayMs = flushDelayMs;
    /** @type {Map<string, {ids: Set<number>, highWater: number, primed: boolean, ref: object|null}>} */
    this.searches = new Map();
    /** Valeurs diverses à conserver entre deux lancements (rythme des identifiants…). */
    this.meta = {};
    this._timer = null;
    this._writing = Promise.resolve();
  }

  async load() {
    if (!this.file) return;
    let raw;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.log?.warn(`État illisible (${this.file}), on repart de zéro.`);
      return;
    }
    for (const [key, v] of Object.entries(parsed.searches ?? {})) {
      const ids = Array.isArray(v.ids) ? v.ids.filter(Number.isFinite) : [];
      this.searches.set(key, {
        ids: new Set(ids),
        highWater: Number.isFinite(v.highWater) ? v.highWater : 0,
        primed: v.primed === true,
        ref: v.ref && typeof v.ref === 'object' ? v.ref : null,
      });
    }
    if (parsed.meta && typeof parsed.meta === 'object') this.meta = parsed.meta;
  }

  /** État d'une recherche (créé à la demande). */
  get(key) {
    let s = this.searches.get(key);
    if (!s) {
      s = { ids: new Set(), highWater: 0, primed: false, ref: null };
      this.searches.set(key, s);
    }
    return s;
  }

  has(key, id) {
    return this.get(key).ids.has(id);
  }

  /** Marque des identifiants comme vus. */
  add(key, ids) {
    const s = this.get(key);
    for (const id of ids) {
      s.ids.add(id);
      if (id > s.highWater) s.highWater = id;
    }
    if (s.ids.size > MAX_IDS_PER_SEARCH) {
      // On garde les plus grands identifiants : ce sont les plus récents.
      const kept = [...s.ids].sort((a, b) => b - a).slice(0, Math.floor(MAX_IDS_PER_SEARCH * 0.8));
      s.ids = new Set(kept);
    }
    this._schedule();
  }

  markPrimed(key) {
    this.get(key).primed = true;
    this._schedule();
  }

  /** Enregistre le prix de référence d'un segment. */
  setRef(key, ref) {
    this.get(key).ref = ref;
    this._schedule();
  }

  setMeta(name, value) {
    this.meta[name] = value;
    this._schedule();
  }

  /** Oublie les recherches qui ne sont plus dans la configuration. */
  prune(activeKeys) {
    const keep = new Set(activeKeys);
    for (const key of [...this.searches.keys()]) {
      if (!keep.has(key)) this.searches.delete(key);
    }
  }

  _schedule() {
    if (!this.file || this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush().catch((err) => this.log?.warn(`Écriture de l'état impossible : ${err.message}`));
    }, this.flushDelayMs);
    this._timer.unref?.();
  }

  /** Écrit l'état sur disque (fichier temporaire puis renommage, donc jamais à moitié écrit). */
  flush() {
    if (!this.file) return Promise.resolve();
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    const snapshot = { version: 1, meta: this.meta, searches: {} };
    for (const [key, s] of this.searches) {
      snapshot.searches[key] = { highWater: s.highWater, primed: s.primed, ref: s.ref, ids: [...s.ids] };
    }
    const body = JSON.stringify(snapshot);
    this._writing = this._writing
      .catch(() => {})
      .then(async () => {
        await mkdir(dirname(this.file), { recursive: true });
        const tmp = `${this.file}.tmp`;
        await writeFile(tmp, body, 'utf8');
        await rename(tmp, this.file);
      });
    return this._writing;
  }
}
