// Traduction de « t-shirt, sweat, jogging » en groupes de catégories Vinted, pour la
// commande add-feed. Trois façons de désigner une catégorie, de la plus simple à la plus précise :
//   - un raccourci de resources/presets.fr.json  (t-shirt, sweat, jogging, baskets…)
//   - un mot cherché dans l'arbre des catégories (robe, sac à dos…)
//   - un ou plusieurs identifiants               (1242  ou  77+584 pour les regrouper)

import { readFile } from 'node:fs/promises';
import { normalize } from './catalogs.js';

export const SECTIONS = { hommes: 'Hommes', femmes: 'Femmes', enfants: 'Enfants' };

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

export async function loadPresets(file) {
  const data = JSON.parse(await readFile(file, 'utf8'));
  const byName = new Map();
  for (const [name, preset] of Object.entries(data.presets ?? {})) {
    const entry = { name, ...preset };
    for (const alias of [name, ...(preset.aliases ?? [])]) byName.set(normalize(alias), entry);
  }
  return { byName, names: Object.keys(data.presets ?? {}) };
}

export function parseSections(value) {
  const list = String(value ?? 'hommes,femmes')
    .split(',')
    .map(normalize)
    .filter(Boolean)
    .map((s) => (s.endsWith('s') ? s : `${s}s`));
  const unknown = list.filter((s) => !SECTIONS[s]);
  if (unknown.length) {
    throw new Error(`Rayon inconnu : ${unknown.join(', ')} (valeurs possibles : ${Object.keys(SECTIONS).join(', ')}).`);
  }
  if (!list.length) throw new Error('Indique au moins un rayon (hommes, femmes, enfants).');
  return [...new Set(list)];
}

/**
 * @param {string} input liste séparée par des virgules
 * @param {object} ctx
 * @param {import('./catalogs.js').Catalogs} ctx.catalogs
 * @param {{byName: Map<string, object>}} ctx.presets
 * @param {string[]} ctx.sections rayons voulus (clés de SECTIONS)
 * @param {boolean} [ctx.merge] true = un seul groupe par mot, tous rayons confondus
 * @returns {{groups: {label: string, ids: number[]}[], problems: string[]}}
 */
export function resolveCategories(input, { catalogs, presets, sections, merge = false }) {
  const groups = [];
  const problems = [];
  const tokens = String(input ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  if (!tokens.length) problems.push('Aucune catégorie indiquée.');

  for (const token of tokens) {
    // 1. identifiants
    if (/^\d+(\s*\+\s*\d+)*$/.test(token)) {
      const ids = token.split('+').map((n) => Number(n.trim()));
      const unknown = ids.filter((id) => !catalogs.has(id));
      if (unknown.length) {
        problems.push(`Identifiant de catégorie inconnu : ${unknown.join(', ')} (vérifie avec : node . categories <mot>).`);
        continue;
      }
      groups.push({ label: catalogs.labelFor(ids), ids });
      continue;
    }

    // 2. raccourci
    const preset = presets.byName.get(normalize(token));
    if (preset) {
      const found = sections.filter((s) => Array.isArray(preset[s]) && preset[s].length);
      if (!found.length) {
        problems.push(`« ${token} » n'existe pas dans le rayon ${sections.map((s) => SECTIONS[s]).join(' / ')}.`);
        continue;
      }
      const title = preset.title ?? capitalize(preset.name);
      if (merge) {
        groups.push({
          label: `${title} (${found.map((s) => SECTIONS[s]).join(', ')})`,
          ids: found.flatMap((s) => preset[s]),
        });
      } else {
        for (const s of found) groups.push({ label: `${title} (${SECTIONS[s]})`, ids: [...preset[s]] });
      }
      continue;
    }

    // 3. recherche dans l'arbre
    const picked = catalogs.pick(token, { sections: sections.map((s) => SECTIONS[s]) });
    if (!picked.length) {
      problems.push(`Aucune catégorie trouvée pour « ${token} » (cherche avec : node . categories ${token}).`);
      continue;
    }
    if (picked.length > 8) {
      problems.push(
        `« ${token} » correspond à ${picked.length} catégories : précise le mot, ou donne les identifiants (node . categories ${token}).`,
      );
      continue;
    }
    if (merge) {
      groups.push({ label: `${capitalize(token)} (${sections.map((s) => SECTIONS[s]).join(', ')})`, ids: picked.map((p) => p.id) });
    } else {
      const byRoot = new Map();
      for (const p of picked) {
        const root = catalogs.rootOf(p.id)?.title ?? '?';
        if (!byRoot.has(root)) byRoot.set(root, []);
        byRoot.get(root).push(p.id);
      }
      for (const [root, ids] of byRoot) groups.push({ label: `${capitalize(token)} (${root})`, ids });
    }
  }

  // Deux mots qui désignent exactement les mêmes catégories ne font qu'un groupe.
  const unique = [];
  const seen = new Set();
  for (const g of groups) {
    g.ids = [...new Set(g.ids)].sort((a, b) => a - b);
    const sig = g.ids.join(',');
    if (seen.has(sig)) continue;
    seen.add(sig);
    unique.push(g);
  }
  return { groups: unique, problems };
}

/** Choisit la marque dont le nom correspond exactement à ce qui est demandé. */
export function matchBrand(name, options) {
  const wanted = normalize(name);
  return options.find((o) => normalize(o.title) === wanted) ?? null;
}
