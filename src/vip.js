// Flux perso des VIP : chaque VIP a un feed dans config.json (« VIP <Nom> »), un salon de réglages
// et un ou plusieurs salons où arrivent ses cartes (numéros dans les variables d'environnement,
// voir vipsFromEnv dans config.js).
//
// Le feed d'un VIP est « dérivé » : il ne fait aucune recherche sur Vinted. Il reprend les cartes
// déjà trouvées par un autre feed (par défaut le premier feed actif, celui du salon principal) et
// n'en garde que celles qui passent ses propres filtres : types d'article, tailles, prix, marques,
// remise minimale. Ajouter un VIP ne ralentit donc pas la veille.

import { normalize } from './catalogs.js';
import { sizeMatches } from './config.js';

/** Feed recopié pour un nouveau VIP : « vipTemplate » s'il est donné, sinon le premier feed actif qui fait ses propres recherches. */
export function vipTemplateName(raw) {
  if (typeof raw?.vipTemplate === 'string' && raw.vipTemplate.trim()) return raw.vipTemplate.trim();
  const feeds = Array.isArray(raw?.feeds) ? raw.feeds : [];
  const first = feeds.find((f) => f && f.enabled !== false && !f.source && typeof f.name === 'string' && f.name.trim());
  return first ? first.name.trim() : '';
}

/**
 * Ajoute à config.json le feed de chaque VIP qui n'en a pas encore. Un feed déjà présent n'est jamais
 * modifié : les réglages faits par le VIP sont gardés, même si ses variables disparaissent un temps.
 * @returns {{raw: object, added: string[], problem: string}} raw est l'objet d'origine si rien ne change
 */
export function ensureVipFeeds(raw, vips) {
  const feeds = Array.isArray(raw?.feeds) ? raw.feeds : [];
  const have = new Set(feeds.map((f) => normalize(f?.name ?? '')));
  const missing = vips.filter((v) => !have.has(normalize(v.feedName)));
  if (!missing.length) return { raw, added: [], problem: '' };
  const template = vipTemplateName(raw);
  const source = feeds.find((f) => typeof f?.name === 'string' && normalize(f.name) === normalize(template));
  if (!source || source.source) {
    return { raw, added: [], problem: `aucun feed à reprendre pour les VIP (« vipTemplate » : ${template ? `« ${template} » introuvable ou lui-même dérivé` : 'aucun feed actif'}).` };
  }
  const created = missing.map((v) => ({ name: v.feedName, source: source.name.trim(), mainChannel: false }));
  return { raw: { ...raw, feeds: [...feeds, ...created] }, added: created.map((f) => f.name), problem: '' };
}

/**
 * Une carte trouvée par la source (segment `seg`) passe-t-elle les filtres du feed dérivé `d` ?
 * Le type d'article se lit sur la recherche qui a trouvé l'annonce (une recherche = un groupe de
 * catégories) : Vinted ne le donne pas dans la liste.
 */
export function derivedMatches(d, seg, item, info = {}) {
  if (d.mutedBrands?.length && d.mutedBrands.includes(normalize(item.brand ?? ''))) return false;
  if (d.conditions?.length && !d.conditions.includes(normalize(item.condition ?? ''))) return false;
  if (d.sizes?.length && !sizeMatches(item.size, d.sizes)) return false;
  if (d.minPrice > 0 && !(item.price >= d.minPrice - 1e-9)) return false;
  if (d.maxPrice > 0 && !(item.price <= d.maxPrice + 1e-9)) return false;
  if (d.catalogIds?.length) {
    const wanted = new Set(d.catalogIds);
    if (!(seg.catalogIds ?? []).some((id) => wanted.has(id))) return false;
  }
  // Remise minimale : seulement si la carte en porte une (pas en mode « toutes les annonces »).
  if (d.minDiscount > 0 && !(Number.isFinite(info.discount) && info.discount >= d.minDiscount - 1e-9)) return false;
  const title = normalize(item.title);
  if (d.exclude?.some((w) => title.includes(normalize(w)))) return false;
  if (d.include?.length && !d.include.some((w) => title.includes(normalize(w)))) return false;
  return true;
}
