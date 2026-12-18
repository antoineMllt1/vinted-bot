// Lecture et validation de la configuration : config.json (les feeds) + .env (les secrets).
//
// Un « feed » = une ou plusieurs marques + des groupes de catégories + une remise minimale
// par rapport au prix moyen.
//   - remise > 0 : chaque (marque × groupe de catégories) devient un « segment » surveillé
//     séparément, avec son propre prix moyen ;
//   - remise = 0 (« tout poster ») : aucun prix moyen n'est nécessaire, donc tout le feed
//     tient dans une seule recherche (toutes ses marques, toutes ses catégories).

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { normalize } from './catalogs.js';

export class ConfigError extends Error {}

export const STATUSES = {
  6: 'Neuf avec étiquette',
  1: 'Neuf sans étiquette',
  2: 'Très bon état',
  3: 'Bon état',
  4: 'Satisfaisant',
};

export const REFERENCE_METHODS = ['trimmed', 'median', 'mean'];

const num = (value, fallback, { min, max, name }) => {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new ConfigError(`${name} doit être un nombre entre ${min} et ${max} (reçu : ${JSON.stringify(value)}).`);
  }
  return n;
};

const wordList = (value, name) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((w) => typeof w !== 'string')) {
    throw new ConfigError(`${name} doit être une liste de mots, par exemple ["lot", "abîmé"].`);
  }
  return value.map((w) => w.trim().toLowerCase()).filter(Boolean);
};

const idList = (value, name) => {
  const list = Array.isArray(value) ? value : [value];
  const ids = list.map((v) => Number(v));
  if (!ids.length || ids.some((n) => !Number.isInteger(n) || n <= 0)) {
    throw new ConfigError(`${name} doit contenir des identifiants numériques (reçu : ${JSON.stringify(value)}).`);
  }
  return [...new Set(ids)].sort((a, b) => a - b);
};

/** 20 ou "20%" ou 0.2 → 0.2 ; 0 → 0 (tout poster, sans condition de prix) */
export function parseDiscount(value, name = 'discount') {
  if (value === undefined || value === null || value === '') return 0.2;
  const n = Number(String(value).replace('%', '').replace(',', '.').trim());
  if (!Number.isFinite(n) || n < 0) throw new ConfigError(`${name} doit être un pourcentage, par exemple 20 (0 = tout poster).`);
  const ratio = n >= 1 ? n / 100 : n;
  if (ratio >= 0.95) throw new ConfigError(`${name} : ${n} est trop élevé (maximum 95 %).`);
  return ratio;
}

/** Charge .env s'il existe (sans écraser les variables déjà définies dans l'environnement). */
export function loadDotEnv(root) {
  const file = resolve(root, '.env');
  if (!existsSync(file)) return false;
  process.loadEnvFile(file);
  return true;
}

/** Identifiant stable d'un segment : ne dépend que de ce qui change les annonces renvoyées. */
export function segmentKey({ brandIds, catalogIds, statusIds }) {
  const basis = JSON.stringify([brandIds, catalogIds, statusIds]);
  return createHash('sha1').update(basis).digest('hex').slice(0, 12);
}

/** Marques d'un feed : « brand » (+ « brandId »), ou « brands » : ["Nike", { "name": "Ralph Lauren", "id": 88 }]. */
function parseBrands(f, where) {
  const list = [];
  const push = (rawName, rawId, at) => {
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    const id = rawId === undefined || rawId === null || rawId === '' ? null : Number(rawId);
    if (id !== null && (!Number.isInteger(id) || id <= 0)) throw new ConfigError(`${at} : identifiant de marque invalide.`);
    if (!name && id === null) throw new ConfigError(`${at} : indique le nom de la marque.`);
    list.push({ name, id });
  };
  if (f.brands !== undefined) {
    if (!Array.isArray(f.brands) || !f.brands.length) throw new ConfigError(`${where}.brands doit lister au moins une marque.`);
    f.brands.forEach((b, j) => {
      if (b && typeof b === 'object') push(b.name, b.id, `${where}.brands[${j}]`);
      else push(b, null, `${where}.brands[${j}]`);
    });
  } else if (f.brand !== undefined || f.brandId !== undefined) {
    push(f.brand, f.brandId, `${where}.brand`);
  } else {
    throw new ConfigError(`${where} : indique la marque ("brand") ou les marques ("brands").`);
  }
  const seen = new Set();
  return list.filter((b) => {
    const key = b.id ?? b.name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parseFeed(f, i, names, env = {}) {
  const where = `feeds[${i}]`;
  if (!f || typeof f !== 'object' || Array.isArray(f)) throw new ConfigError(`${where} doit être un objet.`);
  const brands = parseBrands(f, where);
  const fallbackName = brands.length === 1 ? brands[0].name || `Marque ${brands[0].id}` : `Feed ${i + 1}`;
  const name = typeof f.name === 'string' && f.name.trim() ? f.name.trim() : fallbackName;
  if (names.has(name.toLowerCase())) throw new ConfigError(`Deux feeds portent le même nom « ${name} ».`);
  names.add(name.toLowerCase());

  // Sans catégorie : toutes les annonces de la marque, quel que soit le rayon. Possible seulement
  // en mode « toutes les annonces » (remise 0) : un prix moyen n'a de sens que dans un rayon donné.
  const discount = parseDiscount(f.discount, `${where}.discount`);
  const noCategories = f.categories === undefined || (Array.isArray(f.categories) && f.categories.length === 0);
  if (noCategories && discount !== 0) {
    throw new ConfigError(`${where}.categories doit lister au moins une catégorie (identifiants Vinted), sauf en mode « toutes les annonces » (discount 0).`);
  }
  if (!noCategories && !Array.isArray(f.categories)) {
    throw new ConfigError(`${where}.categories doit être une liste de catégories (identifiants Vinted).`);
  }
  const categories = (noCategories ? [] : f.categories).map((c, j) => {
    const at = `${where}.categories[${j}]`;
    if (c && typeof c === 'object' && !Array.isArray(c)) {
      return {
        label: typeof c.label === 'string' ? c.label.trim() : '',
        ids: idList(c.ids ?? c.id, `${at}.ids`),
      };
    }
    return { label: '', ids: idList(c, at) };
  });

  const statusIds = f.statuses === undefined || f.statuses === null ? [] : idList(f.statuses, `${where}.statuses`);
  for (const s of statusIds) {
    if (!STATUSES[s] && s !== 7) throw new ConfigError(`${where}.statuses : état inconnu ${s} (valeurs : 6, 1, 2, 3, 4).`);
  }
  const reference = f.reference ?? 'trimmed';
  if (!REFERENCE_METHODS.includes(reference)) {
    throw new ConfigError(`${where}.reference doit valoir ${REFERENCE_METHODS.map((m) => `"${m}"`).join(', ')}.`);
  }

  // Salons supplémentaires par marque : l'annonce part dans le salon du feed ET dans chaque
  // salon dont la liste contient sa marque. Destination : un webhook (« webhookUrl », ou mieux
  // « webhookEnv », nom d'une variable du fichier .env), ou un salon où le bot Discord écrit
  // lui-même (« channelId », ou « channelEnv »).
  const channels = (f.channels ?? []).map((c, k) => {
    const at = `${where}.channels[${k}]`;
    if (!Array.isArray(f.channels) || !c || typeof c !== 'object') throw new ConfigError(`${at} : attendu { "brands": [...], "webhookEnv": "..." }.`);
    const list = wordList(c.brands, `${at}.brands`);
    if (!list.length) throw new ConfigError(`${at} : indique au moins une marque ("brands").`);
    const webhookEnv = typeof c.webhookEnv === 'string' ? c.webhookEnv.trim() : '';
    if (webhookEnv && !/^[A-Z][A-Z0-9_]*$/.test(webhookEnv)) throw new ConfigError(`${at}.webhookEnv : nom de variable invalide.`);
    const webhookUrl = (typeof c.webhookUrl === 'string' && c.webhookUrl.trim()) || (webhookEnv && env[webhookEnv]) || '';
    const channelEnv = typeof c.channelEnv === 'string' ? c.channelEnv.trim() : '';
    if (channelEnv && !/^[A-Z][A-Z0-9_]*$/.test(channelEnv)) throw new ConfigError(`${at}.channelEnv : nom de variable invalide.`);
    const channelId = String(c.channelId ?? '').trim() || String((channelEnv && env[channelEnv]) || '').trim();
    // Tailles voulues dans ce salon (« XS », « S », « M », « L »…) ; vide = toutes les tailles.
    const sizes = c.sizes === undefined ? [] : wordList(c.sizes, `${at}.sizes`).map((x) => x.toUpperCase());
    const out = { name: typeof c.name === 'string' && c.name.trim() ? c.name.trim() : list.join(' + '), brands: list, webhookEnv, webhookUrl, channelEnv, channelId };
    if (sizes.length) out.sizes = sizes;
    return out;
  });

  // États acceptés, vérifiés par le bot sur chaque annonce (le prix moyen, lui, reste calculé
  // sur tous les états : « neuf à −20 % de la moyenne générale » est une vraie affaire).
  const conditions = f.conditions === undefined || f.conditions === null ? [] : idList(f.conditions, `${where}.conditions`);
  for (const c of conditions) {
    if (!STATUSES[c]) throw new ConfigError(`${where}.conditions : état inconnu ${c} (valeurs : 6, 1, 2, 3, 4).`);
  }

  return {
    name,
    brands,
    channels,
    conditions,
    disabledBrands: wordList(f.disabledBrands, `${where}.disabledBrands`),
    enabled: f.enabled !== false,
    discount,
    categories,
    // « fast » : interrogé en priorité (au moins une requête sur deux) ; « mainChannel: false » :
    // pas d'envoi dans le salon principal, seulement dans les salons par marque.
    fast: f.fast === true,
    mainChannel: f.mainChannel !== false,
    // Tailles voulues pour tout le feed (vérifiées par le bot sur chaque annonce) ; vide = toutes.
    sizes: f.sizes === undefined || f.sizes === null ? [] : wordList(f.sizes, `${where}.sizes`).map((x) => x.toUpperCase()),
    statusIds,
    reference,
    minPrice: num(f.minPrice, 0, { min: 0, max: 100000, name: `${where}.minPrice` }),
    maxPrice: num(f.maxPrice, 0, { min: 0, max: 100000, name: `${where}.maxPrice` }),
    maxAgeSeconds: num(f.maxAgeSeconds, null, { min: 5, max: 86400, name: `${where}.maxAgeSeconds` }),
    exclude: wordList(f.exclude, `${where}.exclude`),
    include: wordList(f.include, `${where}.include`),
    mention: typeof f.mention === 'string' ? f.mention.trim() : '',
    webhookUrl: typeof f.webhookUrl === 'string' ? f.webhookUrl.trim() : '',
    channelId: f.channelId ? String(f.channelId).trim() : '',
  };
}

/**
 * @param {object} raw contenu de config.json
 * @param {NodeJS.ProcessEnv} env
 */
export function parseConfig(raw, env = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('config.json doit contenir un objet JSON.');
  }
  if (!Array.isArray(raw.feeds)) throw new ConfigError('config.json doit contenir une liste "feeds".');
  const names = new Set();
  const feeds = raw.feeds.map((f, i) => parseFeed(f, i, names, env));

  return {
    feeds: feeds.filter((f) => f.enabled),
    disabled: feeds.filter((f) => !f.enabled).map((f) => f.name),
    requestIntervalMs: num(env.REQUEST_INTERVAL_MS ?? raw.requestIntervalMs, 1000, {
      min: 250,
      max: 3_600_000,
      name: 'requestIntervalMs',
    }),
    maxAgeSeconds: num(raw.maxAgeSeconds, 180, { min: 5, max: 86400, name: 'maxAgeSeconds' }),
    cacheTtlSeconds: num(raw.cacheTtlSeconds, 120, { min: 0, max: 3600, name: 'cacheTtlSeconds' }),
    probeEverySeconds: num(raw.probeEverySeconds, 15, { min: 3, max: 600, name: 'probeEverySeconds' }),
    referenceRefreshHours: num(raw.referenceRefreshHours, 6, { min: 0.25, max: 168, name: 'referenceRefreshHours' }),
    referencePages: num(raw.referencePages, 3, { min: 1, max: 10, name: 'referencePages' }),
    minSample: num(raw.minSample, 30, { min: 5, max: 960, name: 'minSample' }),
    notifyExistingOnStart: raw.notifyExistingOnStart === true,
    paused: raw.paused === true,
    stateFile: typeof raw.stateFile === 'string' && raw.stateFile ? raw.stateFile : 'data/state.json',
    sessionFile: typeof raw.sessionFile === 'string' && raw.sessionFile ? raw.sessionFile : 'data/session.json',
    username: typeof raw.username === 'string' ? raw.username : 'Vinted',
    logLevel: env.LOG_LEVEL || raw.logLevel || 'info',
    userAgent: env.VINTED_USER_AGENT || raw.userAgent || '',
    domain: (env.VINTED_DOMAIN || raw.domain || 'fr').toLowerCase(),
    discord: {
      webhookUrl: env.DISCORD_WEBHOOK_URL || '',
      botToken: env.DISCORD_BOT_TOKEN || '',
      channelId: env.DISCORD_CHANNEL_ID || '',
      threadId: env.DISCORD_THREAD_ID || '',
      controlChannelId: env.DISCORD_CONTROL_CHANNEL_ID || '',
    },
  };
}

/**
 * Transforme les feeds en segments à surveiller. Les marques sans identifiant résolu sont ignorées.
 * @param {ReturnType<typeof parseConfig>['feeds']} feeds
 * @param {{labelFor?: (ids: number[]) => string}} [opts]
 */
export function buildSegments(feeds, { labelFor } = {}) {
  const segments = [];
  const seen = new Set();
  const add = (feed, extra) => {
    const key = segmentKey(extra);
    if (seen.has(key)) return; // mêmes marques + mêmes catégories déclarées deux fois
    seen.add(key);
    segments.push({
      key,
      discount: feed.discount,
      postAll: feed.discount === 0,
      fast: feed.fast,
      mainChannel: feed.mainChannel,
      sizes: feed.sizes,
      reference: feed.reference,
      minPrice: feed.minPrice,
      maxPrice: feed.maxPrice,
      maxAgeSeconds: feed.maxAgeSeconds,
      exclude: feed.exclude,
      include: feed.include,
      mention: feed.mention,
      webhookUrl: feed.webhookUrl,
      channelId: feed.channelId,
      channels: feed.channels,
      mutedBrands: feed.disabledBrands.map(normalize),
      conditions: feed.conditions.map((id) => normalize(STATUSES[id])),
      ...extra,
    });
  };
  const labelOf = (cat) => cat.label || labelFor?.(cat.ids) || `catégories ${cat.ids.join(', ')}`;

  for (const feed of feeds) {
    const brands = feed.brands.filter((b) => b.id);
    if (!brands.length) continue;
    if (feed.discount === 0) {
      // Tout poster : une seule recherche pour tout le feed. Les prix moyens déjà calculés
      // (« retainKeys ») restent en mémoire : revenir à une remise les retrouve tout de suite.
      const labels = feed.categories.map(labelOf);
      add(feed, {
        feedName: feed.name,
        label: !labels.length ? 'toutes catégories' : labels.length <= 4 ? labels.join(' + ') : `${labels.length} groupes de catégories`,
        brandIds: brands.map((b) => b.id).sort((a, b) => a - b),
        brands: brands.map((b) => b.name).filter(Boolean),
        catalogIds: [...new Set(feed.categories.flatMap((c) => c.ids))].sort((a, b) => a - b),
        statusIds: feed.statusIds,
        retainKeys: feed.categories.flatMap((cat) =>
          brands.map((b) => segmentKey({ brandIds: [b.id], catalogIds: cat.ids, statusIds: feed.statusIds })),
        ),
      });
      continue;
    }
    // Bonnes affaires : une recherche par groupe de catégories, toutes marques ensemble.
    // Le prix moyen, lui, se calcule séparément pour chaque marque (« refs »).
    const brandIds = brands.map((b) => b.id).sort((a, b) => a - b);
    for (const cat of feed.categories) {
      add(feed, {
        feedName: feed.name,
        label: labelOf(cat),
        brandIds,
        brands: brands.map((b) => b.name).filter(Boolean),
        catalogIds: cat.ids,
        statusIds: feed.statusIds,
        refs: brands.map((b) => ({
          key: segmentKey({ brandIds: [b.id], catalogIds: cat.ids, statusIds: feed.statusIds }),
          brandId: b.id,
          brand: b.name || String(b.id),
        })),
      });
    }
  }
  return segments;
}

export const configPath = (root) => resolve(root, 'config.json');

/**
 * La taille affichée par Vinted (« M », « M / 38 / 10 », « S/M », « 42 ») fait-elle partie de la liste ?
 * Chaque morceau séparé par « / » est comparé ; une annonce sans taille ne passe pas.
 */
export function sizeMatches(label, sizes) {
  if (!sizes?.length) return true;
  const wanted = new Set(sizes.map((x) => String(x).trim().toUpperCase()));
  return String(label ?? '')
    .split(/[\/·]/)
    .map((x) => x.trim().toUpperCase())
    // Une demi-pointure (« 42,5 ») compte pour la pointure entière (« 42 »).
    .flatMap((x) => (/^\d+[.,]5$/.test(x) ? [x, x.replace(/[.,]5$/, '')] : [x]))
    .some((x) => x && wanted.has(x));
}

/**
 * Ajoute aux réglages en ligne les feeds du fichier de départ qu'ils n'ont encore jamais reçus.
 * Les noms déjà proposés sont retenus (« seededFeeds ») : un feed supprimé ensuite ne revient pas.
 * @returns {{raw: object, added: string[]}} raw est l'objet d'origine si rien ne change
 */
export function mergeSeedFeeds(live, seed) {
  const seedFeeds = (Array.isArray(seed?.feeds) ? seed.feeds : []).filter((f) => f && typeof f.name === 'string' && f.name.trim());
  const liveFeeds = Array.isArray(live?.feeds) ? live.feeds : [];
  const known = Array.isArray(live?.seededFeeds) ? live.seededFeeds.filter((n) => typeof n === 'string') : [];
  const lower = (n) => n.trim().toLowerCase();
  const skip = new Set([...known, ...liveFeeds.map((f) => (typeof f?.name === 'string' ? f.name : ''))].map(lower));
  const toAdd = seedFeeds.filter((f) => !skip.has(lower(f.name)));
  const names = [...new Set([...known, ...seedFeeds.map((f) => f.name.trim())])];
  // Un feed du fichier de départ marqué d'une version plus haute (« seedVersion ») remplace celui
  // du même nom en ligne : c'est ainsi qu'on fait évoluer un feed que le salon de réglages ne gère pas.
  const replaced = [];
  const feeds = liveFeeds.map((f) => {
    const s = seedFeeds.find((x) => typeof f?.name === 'string' && lower(x.name) === lower(f.name));
    if (!s || !Number.isFinite(s.seedVersion) || s.seedVersion <= (Number(f.seedVersion) || 0)) return f;
    replaced.push(s.name.trim());
    return structuredClone(s);
  });
  // Un salon par marque ajouté au fichier de départ (nom encore absent en ligne) rejoint le feed en
  // ligne sans toucher à ses autres réglages : les salons ne se règlent pas depuis Discord.
  const channelsAdded = [];
  const merged = feeds.map((f) => {
    const s = seedFeeds.find((x) => typeof f?.name === 'string' && lower(x.name) === lower(f.name));
    if (!s || !Array.isArray(s.channels) || replaced.includes(s.name.trim())) return f;
    const have = new Set((Array.isArray(f.channels) ? f.channels : []).map((c) => lower(String(c?.name ?? ''))));
    const extra = s.channels.filter((c) => c && typeof c.name === 'string' && !have.has(lower(c.name)));
    if (!extra.length) return f;
    channelsAdded.push(...extra.map((c) => `${f.name} → ${c.name}`));
    return { ...f, channels: [...(Array.isArray(f.channels) ? f.channels : []), ...structuredClone(extra)] };
  });
  if (!toAdd.length && !replaced.length && !channelsAdded.length && names.length === known.length) return { raw: live, added: [], replaced: [], channelsAdded: [] };
  return {
    raw: { ...live, feeds: [...merged, ...structuredClone(toAdd)], seededFeeds: names },
    added: toAdd.map((f) => f.name.trim()),
    replaced,
    channelsAdded,
  };
}

export async function readRawConfig(root) {
  const file = configPath(root);
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    return JSON.parse(text.replace(/^﻿/, ''));
  } catch (err) {
    throw new ConfigError(`config.json n'est pas du JSON valide : ${err.message}`);
  }
}

export async function writeRawConfig(root, raw) {
  const file = configPath(root);
  const tmp = `${file}.tmp`;
  // Les listes d'identifiants tiennent sur une ligne, pour que le fichier reste lisible.
  const text = JSON.stringify(raw, null, 2).replace(/\[\s+(\d[\d,\s]*?)\s+\]/g, (_, inner) => `[${inner.split(/\s*,\s*/).join(', ')}]`);
  await writeFile(tmp, `${text}\n`, 'utf8');
  await rename(tmp, file);
}

export async function loadConfig(root, env = process.env) {
  const raw = await readRawConfig(root);
  if (raw === null) {
    throw new ConfigError(
      'config.json est introuvable. Crée ton premier feed avec : npm run add-feed -- --brand "Nike" --categories "t-shirt,sweat,jogging"',
    );
  }
  return parseConfig(raw, env);
}
