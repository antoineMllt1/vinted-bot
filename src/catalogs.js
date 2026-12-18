// Arbre des catégories Vinted (instantané local dans resources/catalogs.fr.json).
// Sert à traduire « t-shirt », « sweat »… en identifiants de catégories, et à afficher
// des libellés lisibles. Une catégorie inclut toujours ses sous-catégories côté Vinted.

import { readFile } from 'node:fs/promises';

export const normalize = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();

export class Catalogs {
  /** @param {Array<[number, string, number]>} rows [id, titre, idParent] */
  constructor(rows = []) {
    this.byId = new Map();
    for (const [id, title, parent] of rows) this.byId.set(id, { id, title, parent, norm: normalize(title) });
  }

  static async load(file) {
    const data = JSON.parse(await readFile(file, 'utf8'));
    return new Catalogs(data.catalogs);
  }

  get size() {
    return this.byId.size;
  }

  has(id) {
    return this.byId.has(id);
  }

  /** Chemin complet : « Hommes > Vêtements > Pantalons > Jogging ». */
  pathOf(id) {
    const parts = [];
    for (let node = this.byId.get(id), guard = 0; node && guard < 20; node = this.byId.get(node.parent), guard++) {
      parts.unshift(node.title);
    }
    return parts.join(' > ');
  }

  rootOf(id) {
    let node = this.byId.get(id);
    for (let guard = 0; node && node.parent && this.byId.has(node.parent) && guard < 20; guard++) {
      node = this.byId.get(node.parent);
    }
    return node ?? null;
  }

  isAncestor(ancestorId, id) {
    for (let node = this.byId.get(id), guard = 0; node && guard < 20; node = this.byId.get(node.parent), guard++) {
      if (node.parent === ancestorId) return true;
    }
    return false;
  }

  /** Retire les catégories déjà couvertes par une autre de la liste (un parent inclut ses enfants). */
  topMost(ids) {
    const set = [...new Set(ids)];
    return set.filter((id) => !set.some((other) => other !== id && this.isAncestor(other, id)));
  }

  /**
   * Cherche des catégories par mot-clé. Le mot doit commencer un mot du titre
   * (« t-shirt » ne doit pas attraper « sweat-shirts »).
   * @param {string} term
   * @param {{sections?: string[]}} [opts] sections = racines autorisées (« hommes », « femmes »…)
   * @returns {{id: number, path: string, startsWith: boolean}[]}
   */
  search(term, { sections = [] } = {}) {
    const t = normalize(term);
    if (!t) return [];
    const wanted = sections.map(normalize).filter(Boolean);
    // Chaque mot demandé doit commencer un mot du titre : « sac a dos » trouve « Sacs à dos ».
    const words = t.split(/\s+/).map((w) => new RegExp(`(^|[^a-z0-9-])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    const first = t.split(/\s+/)[0];
    const out = [];
    for (const node of this.byId.values()) {
      if (!words.every((re) => re.test(node.norm))) continue;
      if (wanted.length) {
        const root = this.rootOf(node.id);
        if (!root || !wanted.some((w) => root.norm.startsWith(w))) continue;
      }
      out.push({ id: node.id, path: this.pathOf(node.id), startsWith: node.norm.startsWith(first) });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path, 'fr'));
  }

  /**
   * Choisit automatiquement les catégories d'un mot-clé : de préférence celles dont le titre
   * commence par le mot, et seulement les plus hautes (leurs sous-catégories sont incluses).
   */
  pick(term, opts) {
    const found = this.search(term, opts);
    const preferred = found.filter((f) => f.startsWith);
    const pool = preferred.length ? preferred : found;
    const keep = new Set(this.topMost(pool.map((f) => f.id)));
    return pool.filter((f) => keep.has(f.id));
  }

  /** Libellé court d'un groupe de catégories. */
  labelFor(ids) {
    const known = ids.filter((id) => this.byId.has(id));
    if (!known.length) return `catégories ${ids.join(', ')}`;
    const titles = [...new Set(known.map((id) => this.byId.get(id).title))];
    const roots = [...new Set(known.map((id) => this.rootOf(id)?.title).filter(Boolean))];
    return `${titles.join(' / ')} (${roots.join(', ')})`;
  }
}
