#!/usr/bin/env node
// Point d'entrée.
//
//   node .                         lance la veille
//   node . --dry-run               lance la veille sans Discord (annonces affichées ici)
//   node . --check                 vérifie la configuration et l'accès à Vinted
//   node . --test-discord          envoie un message d'essai sur Discord
//   node . add-feed --brand "Nike" --categories "t-shirt,sweat,jogging" --discount 20
//   node . feeds                   liste les feeds
//   node . remove-feed --name "Nike"
//   node . categories <mot>        cherche une catégorie Vinted
//   node . brands <nom>            cherche une marque Vinted

import { existsSync, unwatchFile, watchFile } from 'node:fs';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { Catalogs, normalize } from './catalogs.js';
import {
  ConfigError,
  STATUSES,
  buildDerived,
  buildSegments,
  configPath,
  loadConfig,
  loadDotEnv,
  mergeSeedFeeds,
  parseConfig,
  parseDiscount,
  readRawConfig,
  vipsFromEnv,
  writeRawConfig,
} from './config.js';
import { DiscordSender, resolveDestination } from './discord.js';
import { ControlPanel } from './control.js';
import { FluxPanel, dispatchFlux } from './flux-panel.js';
import { buildListingEmbed, buildPhotoEmbeds, buildSystemEmbed, euros, sampleListing } from './embed.js';
import { Enricher } from './enrich.js';
import { Engine } from './engine.js';
import { SECTIONS, loadPresets, matchBrand, parseSections, resolveCategories } from './feeds.js';
import { DelayedRelay } from './free.js';
import { IdFrontier } from './frontier.js';
import { createLogger, serialQueue, sleep } from './log.js';
import { PowerPanel, parsePowerServices } from './power.js';
import { RailwayClient } from './railway.js';
import { Router } from './router.js';
import { Session } from './session.js';
import { SeenStore } from './store.js';
import { VintedClient, VintedError } from './vinted.js';
import { derivedMatches, ensureVipFeeds } from './vip.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Sur un hébergeur, DATA_DIR désigne le disque persistant : config.json et la mémoire du bot
// y vivent, pour survivre aux redéploiements. Sans cette variable, tout reste dans le dossier du projet.
const DATA_ROOT = process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : ROOT;
const SEED_FILE = resolve(ROOT, 'config.seed.json');
const CATALOGS_FILE = resolve(ROOT, 'resources', 'catalogs.fr.json');
const PRESETS_FILE = resolve(ROOT, 'resources', 'presets.fr.json');
// Le bot s'annonce pour ce qu'il est. Modifiable avec VINTED_USER_AGENT dans .env.
const DEFAULT_USER_AGENT = 'vinted-notifier/1.0 (personal notification bot; Node.js)';
const STATS_EVERY_MS = 5 * 60_000;

const OPTIONS = {
  check: { type: 'boolean' },
  'test-discord': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  brand: { type: 'string' },
  'brand-id': { type: 'string' },
  categories: { type: 'string' },
  discount: { type: 'string' },
  all: { type: 'boolean' },
  'max-price': { type: 'string' },
  sections: { type: 'string' },
  merge: { type: 'boolean' },
  name: { type: 'string' },
  statuses: { type: 'string' },
  exclude: { type: 'string' },
  include: { type: 'string' },
  'min-price': { type: 'string' },
  'max-age': { type: 'string' },
  mention: { type: 'string' },
  webhook: { type: 'string' },
  reference: { type: 'string' },
  replace: { type: 'boolean' },
};

const HELP = `Bot Vinted → Discord

  node .                      lance la veille
  node . --dry-run            lance la veille sans Discord (annonces affichées dans ce terminal)
  node . --check              vérifie la configuration et l'accès à Vinted
  node . --test-discord       envoie un message d'essai sur Discord

  node . add-feed --brand "Ralph Lauren" --categories "t-shirt,sweat,polo" --discount 20
  node . add-feed --name "Revente" --brand "Nike, Ralph Lauren, Adidas" --categories "vetements,chaussures" --all
        --all                      poste toutes les nouvelles annonces, sans condition de prix (très rapide : une seule recherche)
        --discount 20              ne poste que les annonces à −20 % du prix moyen ou mieux
        --sections hommes,femmes   rayons (par défaut : hommes,femmes)
        --merge                    un seul groupe par catégorie, tous rayons confondus (plus rapide, prix moyen moins précis)
        --name "Mon feed"          nom du feed (par défaut : la marque)
        --statuses 6,1,2           états acceptés (6 neuf avec étiquette, 1 neuf sans étiquette, 2 très bon, 3 bon, 4 satisfaisant)
        --exclude "lot,enfant"     mots à écarter dans le titre
        --include "tech,fleece"    ne garder que les titres contenant l'un de ces mots
        --min-price 3              prix minimum
        --max-price 80             prix maximum
        --max-age 180              ancienneté maximale d'une annonce, en secondes
        --mention "<@&123>"        rôle ou personne à mentionner
        --webhook URL              salon Discord propre à ce feed
        --reference trimmed        calcul du prix moyen : trimmed (moyenne hors extrêmes), median, mean
        --replace                  remplace le feed du même nom
  node . feeds                liste les feeds
  node . remove-feed --name "Ralph Lauren"
  node . add-brand --name "Revente" --brand "Stüssy, Carhartt"      ajoute des marques à un feed
  node . remove-brand --name "Revente" --brand "Stüssy"
  node . categories <mot>     cherche une catégorie (identifiants pour --categories)
  node . brands <nom>         cherche une marque
`;

const out = (line = '') => process.stdout.write(`${line}\n`);

function origins(domain) {
  if (!/^[a-z]{2,3}(\.[a-z]{2,3})?$/.test(domain)) throw new ConfigError(`Domaine Vinted invalide : ${domain}`);
  return { siteOrigin: `https://www.vinted.${domain}`, apiOrigin: `https://api.vinted.${domain}` };
}

function makeClient(config, log) {
  const { siteOrigin, apiOrigin } = origins(config.domain);
  const userAgent = config.userAgent || DEFAULT_USER_AGENT;
  const session = new Session({ origin: siteOrigin, userAgent, file: resolve(DATA_ROOT, config.sessionFile), log });
  return new VintedClient({ session, apiOrigin, siteOrigin, userAgent, log });
}

const splitWords = (value) =>
  String(value ?? '')
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean);

const describeError = (err) =>
  err instanceof VintedError
    ? err.kind === 'blocked'
      ? `${err.message}. Réessaie plus tard, sans insister.`
      : `Vinted : ${err.message}`
    : err.message;

// ───────────────────────────── commandes de gestion des feeds ─────────────────────────────

async function resolveBrandOnline(name, client) {
  const options = await client.searchBrands(name);
  const brand = matchBrand(name, options);
  if (brand) return brand;
  const hint = options.length
    ? ` Marques proches : ${options
        .slice(0, 8)
        .map((o) => `${o.title} (${o.id})`)
        .join(', ')}.`
    : '';
  throw new ConfigError(`Marque « ${name} » introuvable sur Vinted.${hint}`);
}

/** Résout une liste de noms de marques auprès de Vinted (une requête par marque). */
async function lookupBrands(names, raw) {
  const config = parseConfig({ ...raw, feeds: [] }, process.env);
  const client = makeClient(config, createLogger('warn'));
  const brands = [];
  for (const [i, name] of names.entries()) {
    if (i) await sleep(700);
    const found = await resolveBrandOnline(name, client);
    brands.push({ name: found.title, id: found.id });
  }
  return brands;
}

const findFeed = (raw, name) => (Array.isArray(raw?.feeds) ? raw.feeds : []).findIndex((f) => normalize(f?.name ?? f?.brand) === normalize(name));

/** Marques d'un feed tel qu'écrit dans config.json, quelle que soit la forme utilisée. */
function rawBrands(feed) {
  if (Array.isArray(feed.brands)) return feed.brands.map((b) => (b && typeof b === 'object' ? { name: b.name ?? '', id: b.id ?? null } : { name: String(b), id: null }));
  return [{ name: feed.brand ?? '', id: feed.brandId ?? null }];
}

function describeSpeed(parsed) {
  const segments = buildSegments(parsed.feeds).length;
  const cycle = (segments * parsed.requestIntervalMs) / 1000;
  return `${segments} recherche(s) surveillée(s) au total : chacune est rafraîchie toutes les ${cycle.toFixed(cycle < 10 ? 1 : 0)} s environ.`;
}

async function cmdAddFeed(values) {
  const names = splitWords(values.brand);
  if (!names.length) throw new ConfigError('Indique la ou les marques : --brand "Nike" ou --brand "Nike, Ralph Lauren"');
  if (!values.categories) throw new ConfigError('Indique les catégories : --categories "t-shirt,sweat,jogging" (ou "vetements,chaussures" pour tout)');
  const catalogs = await Catalogs.load(CATALOGS_FILE);
  const presets = await loadPresets(PRESETS_FILE);
  const sections = parseSections(values.sections);
  const { groups, problems } = resolveCategories(values.categories, {
    catalogs,
    presets,
    sections,
    merge: values.merge === true,
  });
  if (problems.length) throw new ConfigError(problems.join('\n'));

  const raw = (await readRawConfig(DATA_ROOT)) ?? { requestIntervalMs: 1000, maxAgeSeconds: 180, feeds: [] };
  if (!Array.isArray(raw.feeds)) raw.feeds = [];

  let brands;
  if (values['brand-id']) {
    if (names.length !== 1) throw new ConfigError('--brand-id ne s’utilise qu’avec une seule marque.');
    brands = [{ name: names[0], id: Number(values['brand-id']) }];
  } else {
    brands = await lookupBrands(names, raw);
  }

  const name = (values.name ?? (brands.length === 1 ? brands[0].name : '')).trim();
  if (!name) throw new ConfigError('Avec plusieurs marques, donne un nom au feed : --name "Revente"');
  const feed = brands.length === 1 ? { name, brand: brands[0].name, brandId: brands[0].id } : { name, brands };
  feed.discount = values.all ? 0 : Math.round(parseDiscount(values.discount, '--discount') * 100);
  feed.categories = groups;
  if (values.statuses) feed.statuses = splitWords(values.statuses).map(Number);
  if (values.exclude) feed.exclude = splitWords(values.exclude);
  if (values.include) feed.include = splitWords(values.include);
  if (values['min-price']) feed.minPrice = Number(values['min-price'].replace(',', '.'));
  if (values['max-price']) feed.maxPrice = Number(values['max-price'].replace(',', '.'));
  if (values['max-age']) feed.maxAgeSeconds = Number(values['max-age']);
  if (values.mention) feed.mention = values.mention;
  if (values.webhook) feed.webhookUrl = values.webhook;
  if (values.reference) feed.reference = values.reference;
  if (feed.webhookUrl) {
    try {
      resolveDestination({ webhookUrl: feed.webhookUrl });
    } catch {
      throw new ConfigError("--webhook n'a pas la forme attendue (https://discord.com/api/webhooks/<id>/<jeton>).");
    }
  }

  const index = findFeed(raw, feed.name);
  if (index >= 0 && !values.replace) {
    throw new ConfigError(`Un feed « ${feed.name} » existe déjà. Ajoute --replace pour le remplacer, ou --name pour en créer un autre.`);
  }
  if (index >= 0) raw.feeds[index] = feed;
  else raw.feeds.push(feed);

  const parsed = parseConfig(raw, process.env); // refuse d'écrire une configuration invalide
  await writeRawConfig(DATA_ROOT, raw);

  const rule = feed.discount === 0 ? 'toutes les nouvelles annonces sont postées' : `alerte à −${feed.discount} % du prix moyen ou mieux`;
  out(`Feed « ${feed.name} » ${index >= 0 ? 'remplacé' : 'ajouté'} : ${rule}.`);
  out(`  Marques : ${brands.map((b) => `${b.name} (n° ${b.id})`).join(', ')}`);
  for (const g of groups) {
    out(`  • ${g.label}`);
    for (const id of g.ids) out(`      ${id}  ${catalogs.pathOf(id)}`);
  }
  out('');
  out(describeSpeed(parsed));
  out('Si le bot tourne déjà, il prend ce feed en compte tout seul en quelques secondes.');
}

async function cmdAddBrand(values) {
  const names = splitWords(values.brand);
  if (!values.name || !names.length) throw new ConfigError('Exemple : node . add-brand --name "Revente" --brand "Stüssy, Carhartt"');
  const raw = await readRawConfig(DATA_ROOT);
  const index = findFeed(raw, values.name);
  if (index < 0) throw new ConfigError(`Aucun feed « ${values.name} ». Liste : node . feeds`);
  const feed = raw.feeds[index];
  const current = rawBrands(feed);
  const added = (await lookupBrands(names, raw)).filter((b) => !current.some((c) => c.id === b.id || normalize(c.name) === normalize(b.name)));
  if (!added.length) return out('Ces marques sont déjà dans le feed.');
  delete feed.brand;
  delete feed.brandId;
  feed.brands = [...current, ...added];
  const parsed = parseConfig(raw, process.env);
  await writeRawConfig(DATA_ROOT, raw);
  out(`Ajouté au feed « ${feed.name ?? values.name} » : ${added.map((b) => `${b.name} (n° ${b.id})`).join(', ')}.`);
  out(describeSpeed(parsed));
}

async function cmdRemoveBrand(values) {
  const names = splitWords(values.brand).map(normalize);
  if (!values.name || !names.length) throw new ConfigError('Exemple : node . remove-brand --name "Revente" --brand "Stüssy"');
  const raw = await readRawConfig(DATA_ROOT);
  const index = findFeed(raw, values.name);
  if (index < 0) throw new ConfigError(`Aucun feed « ${values.name} ». Liste : node . feeds`);
  const feed = raw.feeds[index];
  const current = rawBrands(feed);
  const kept = current.filter((b) => !names.includes(normalize(b.name)));
  if (kept.length === current.length) return out('Aucune de ces marques n’est dans le feed.');
  if (!kept.length) throw new ConfigError('Ce serait la dernière marque du feed : utilise plutôt remove-feed.');
  delete feed.brand;
  delete feed.brandId;
  feed.brands = kept;
  parseConfig(raw, process.env);
  await writeRawConfig(DATA_ROOT, raw);
  out(`Retiré du feed « ${feed.name ?? values.name} ». Marques restantes : ${kept.map((b) => b.name).join(', ')}.`);
}

async function cmdRemoveFeed(values) {
  if (!values.name) throw new ConfigError('Indique le feed à retirer : --name "Nike"');
  const raw = await readRawConfig(DATA_ROOT);
  const index = findFeed(raw, values.name);
  if (index < 0) throw new ConfigError(`Aucun feed « ${values.name} ». Liste : node . feeds`);
  const [removed] = raw.feeds.splice(index, 1);
  await writeRawConfig(DATA_ROOT, raw);
  out(`Feed « ${removed.name ?? removed.brand} » retiré.`);
}

async function cmdFeeds() {
  const raw = await readRawConfig(DATA_ROOT);
  if (!raw) return out('Aucune configuration. Crée ton premier feed : node . add-feed --brand "Nike" --categories "t-shirt,sweat,jogging"');
  const config = parseConfig(raw, process.env);
  const catalogs = await Catalogs.load(CATALOGS_FILE);
  if (!config.feeds.length) out('Aucun feed actif.');
  for (const feed of config.feeds) {
    const extras = [];
    if (feed.statusIds.length) extras.push(`états : ${feed.statusIds.map((s) => STATUSES[s] ?? s).join(', ')}`);
    if (feed.exclude.length) extras.push(`sans : ${feed.exclude.join(', ')}`);
    if (feed.include.length) extras.push(`avec : ${feed.include.join(', ')}`);
    if (feed.sizes.length) extras.push(`tailles : ${feed.sizes.join(', ')}`);
    if (feed.minDiscount) extras.push(`remise minimale −${Math.round(feed.minDiscount * 100)} %`);
    const rule = feed.source
      ? `flux perso : trie les cartes du feed « ${feed.source} » (aucune recherche en plus)`
      : feed.discount === 0
        ? 'tout est posté'
        : `−${Math.round(feed.discount * 100)} % du prix moyen`;
    out(`${feed.name} — ${rule}${extras.length ? ` (${extras.join(' ; ')})` : ''}`);
    if (feed.brands.length) out(`  Marques : ${feed.brands.map((b) => b.name || `n° ${b.id}`).join(', ')}`);
    for (const c of feed.categories) out(`  • ${c.label || catalogs.labelFor(c.ids)}  [${c.ids.join(', ')}]`);
  }
  if (config.disabled.length) out(`Désactivés : ${config.disabled.join(', ')}`);
}

async function cmdCategories(terms, values) {
  const term = terms.join(' ').trim();
  if (!term) throw new ConfigError('Indique un mot : node . categories jogging');
  const catalogs = await Catalogs.load(CATALOGS_FILE);
  const presets = await loadPresets(PRESETS_FILE);
  const preset = presets.byName.get(normalize(term));
  if (preset) {
    out(`Raccourci « ${preset.name} » (utilisable tel quel dans --categories) :`);
    for (const s of Object.keys(SECTIONS)) {
      for (const id of preset[s] ?? []) out(`  ${String(id).padStart(5)}  ${catalogs.pathOf(id)}`);
    }
    out('');
  }
  const sections = values.sections ? parseSections(values.sections).map((s) => SECTIONS[s]) : [];
  const found = catalogs.search(term, { sections });
  if (!found.length && !preset) return out(`Aucune catégorie ne contient « ${term} ». Raccourcis disponibles : ${presets.names.join(', ')}.`);
  if (found.length) out('Catégories dont le nom contient ce mot :');
  for (const f of found.slice(0, 80)) out(`  ${String(f.id).padStart(5)}  ${f.path}`);
  if (found.length > 80) out(`  … et ${found.length - 80} autres : précise le mot ou ajoute --sections hommes`);
}

async function cmdBrands(terms) {
  const term = terms.join(' ').trim();
  if (!term) throw new ConfigError('Indique un nom : node . brands "ralph lauren"');
  const raw = (await readRawConfig(DATA_ROOT)) ?? { feeds: [] };
  const config = parseConfig({ ...raw, feeds: [] }, process.env);
  const options = await makeClient(config, createLogger('warn')).searchBrands(term);
  if (!options.length) return out(`Aucune marque trouvée pour « ${term} ».`);
  for (const o of options) out(`  ${String(o.id).padStart(8)}  ${o.title}`);
}

// ───────────────────────────────────── Discord ─────────────────────────────────────

async function cmdTestDiscord() {
  const config = await loadConfigOrDefault();
  const log = createLogger(config.logLevel);
  let destination;
  try {
    destination = resolveDestination(config.discord);
  } catch (err) {
    throw new ConfigError(`${err.message}\nMets l'adresse du webhook dans le fichier .env (voir .env.example).`);
  }
  const sender = new DiscordSender(destination, { log, username: config.username });
  const sample = sampleListing();
  sender.enqueue({ embed: buildSystemEmbed('test', 'Le bot Vinted arrive bien à écrire dans ce salon. Voici à quoi ressemblera une alerte :') });
  sender.enqueue({ embed: buildListingEmbed(sample.seg, sample.item, sample.info) });
  const done = await sender.flush(20_000);
  if (done && sender.stats.sent === 2) out('Message d’essai envoyé : regarde ton salon Discord.');
  else {
    out('Le message d’essai n’est pas parti (voir les lignes ci-dessus).');
    process.exitCode = 1;
  }
}

async function loadConfigOrDefault() {
  const raw = (await readRawConfig(DATA_ROOT)) ?? { feeds: [] };
  return parseConfig(raw, process.env);
}

// ───────────────────────────────────── veille ─────────────────────────────────────

/** Complète les marques déclarées à la main sans identifiant. */
async function resolveBrands(feeds, client, store, log) {
  const cache = { ...(store.meta.brands ?? {}) };
  let changed = false;
  for (const feed of feeds) {
    for (const brand of feed.brands) {
      if (brand.id) continue;
      const key = normalize(brand.name);
      if (cache[key]) {
        brand.id = cache[key];
        continue;
      }
      if (changed) await sleep(700);
      const found = await resolveBrandOnline(brand.name, client);
      brand.id = found.id;
      brand.name = found.title;
      cache[key] = found.id;
      changed = true;
      log.info(`Marque « ${found.title} » reconnue par Vinted (n° ${found.id}).`);
    }
  }
  if (changed) store.setMeta('brands', cache);
}

const ENGINE_SETTINGS = [
  'requestIntervalMs',
  'maxAgeSeconds',
  'cacheTtlSeconds',
  'probeEverySeconds',
  'referenceRefreshHours',
  'referencePages',
  'minSample',
  'notifyExistingOnStart',
  'paused',
];
const pickSettings = (config) => Object.fromEntries(ENGINE_SETTINGS.map((k) => [k, config[k]]));

/**
 * Crée dans config.json le feed de chaque VIP déclaré dans les variables d'environnement qui n'en a
 * pas encore (copie du feed modèle). Renvoie vrai si config.json a changé.
 */
async function ensureVips(log) {
  const raw = await readRawConfig(DATA_ROOT);
  const { vips } = vipsFromEnv(process.env);
  if (!raw || !vips.length) return false;
  const { raw: next, added, problem } = ensureVipFeeds(raw, vips);
  if (problem) log.warn(`Flux perso des VIP : ${problem}`);
  if (next === raw) return false;
  parseConfig(next, process.env); // jamais de réglages invalides écrits sur le disque
  await writeRawConfig(DATA_ROOT, next);
  const source = next.feeds.at(-1)?.source;
  log.info(`Flux perso créé(s) : ${added.join(', ')} (bonnes affaires du feed « ${source} », à régler dans leur salon).`);
  return true;
}

/** Nom (normalisé) du feed recopié dans le flux gratuit : « free.feed », sinon le premier feed actif. */
function freeSourceOf(cfg, log) {
  const own = cfg.feeds.filter((f) => !f.source);
  if (!cfg.free.feed) return own[0] ? normalize(own[0].name) : '';
  const found = own.find((f) => normalize(f.name) === normalize(cfg.free.feed));
  if (!found) log.warn(`Flux gratuit : le feed « ${cfg.free.feed} » (free.feed) n'est pas actif ou ne fait pas ses propres recherches : rien n'est recopié.`);
  return found ? normalize(found.name) : '';
}

async function cmdRun({ dryRun }) {
  let config = await loadConfig(DATA_ROOT);
  const log = createLogger(config.logLevel);
  if (await ensureVips(log)) config = await loadConfig(DATA_ROOT);
  for (const problem of config.problems) log.warn(problem);
  if (!config.feeds.length) {
    throw new ConfigError('Aucun feed actif dans config.json. Ajoute-en un : node . add-feed --brand "Nike" --categories "t-shirt,sweat,jogging"');
  }
  const catalogs = await Catalogs.load(CATALOGS_FILE);
  const store = new SeenStore(resolve(DATA_ROOT, config.stateFile), { log });
  await store.load();
  const client = makeClient(config, log);
  const frontier = new IdFrontier();
  frontier.seedRate(store.meta.idRate);
  const settings = pickSettings(config);
  const router = new Router(config, log);
  // Détails en plus pour les cartes du flux (désactivables avec ENRICH=0).
  const enricher = process.env.ENRICH === '0' ? null : new Enricher({ client, log });
  // Flux gratuit (DISCORD_CHANNEL_FREE) et flux perso dérivés, mis à jour à chaque rechargement.
  let relay = null;
  let freeSource = '';
  let derivedBySource = new Map();

  const onListing = (seg, item, info) => {
    const versus = info.reference ? `${Math.round(info.discount * 100)} % sous le prix moyen de ${euros(info.reference)}, ` : '';
    log.info(
      `ALERTE ${seg.feedName} : ${item.brand ? `[${item.brand}] ` : ''}${item.title} — ${euros(item.price)} (${versus}en ligne depuis ~${Math.round(info.ageSeconds)} s) ${item.url}`,
    );
    if (dryRun) return;
    const deliver = (extra) => {
      const entry = {
        embed: buildListingEmbed(seg, item, info, extra),
        extraEmbeds: buildPhotoEmbeds(item, extra),
        mention: seg.mention,
        meta: { id: item.id, detectedAt: info.detectedAt },
      };
      // D'abord les salons payants, en direct.
      router.send(seg, entry, item);
      for (const d of derivedBySource.get(normalize(seg.feedName)) ?? []) {
        if (derivedMatches(d, seg, item, info)) router.send(d, { ...entry, mention: d.mention }, item);
      }
      // Puis, plus tard, le flux gratuit.
      if (relay && freeSource && normalize(seg.feedName) === freeSource) relay.push(entry, info);
    };
    // Flux prioritaire : note du vendeur et toutes les photos (quelques secondes au plus).
    if (seg.fast && enricher) enricher.enrich(item).then(deliver, () => deliver(null));
    else deliver(null);
  };
  const onSystem = (event) => {
    if (dryRun) return;
    if (event.type === 'blocked') {
      const minutes = Math.round(event.waitMs / 60_000);
      router.system(buildSystemEmbed('blocked', `Vinted refuse les requêtes du bot. Pause de ${minutes} min, puis reprise automatique à cadence réduite.`));
    } else if (event.type === 'resumed') {
      router.system(buildSystemEmbed('resumed', 'Vinted répond de nouveau.'));
    }
  };

  const engine = new Engine({ client, store, frontier, log, settings, onListing, onSystem });

  const apply = async (cfg) => {
    await resolveBrands(cfg.feeds, client, store, log);
    const segments = buildSegments(cfg.feeds, { labelFor: (ids) => catalogs.labelFor(ids) });
    if (!segments.length) throw new ConfigError('Aucune recherche à surveiller dans config.json.');
    const derived = buildDerived(cfg.feeds);
    for (const d of derived) {
      if (!segments.some((s) => normalize(s.feedName) === normalize(d.source))) {
        log.warn(`Flux perso « ${d.feedName} » : le feed « ${d.source} » ne fait aucune recherche (absent, désactivé ou sans marque), ce flux ne reçoit rien.`);
      }
    }
    if (!dryRun) {
      router.config = cfg;
      router.setup(segments, derived);
      if (cfg.discord.freeChannelId) {
        try {
          const sender = router.setupFree(cfg.discord.freeChannelId);
          const freeSettings = {
            delayMs: cfg.free.delayMinutes * 60_000,
            perHour: cfg.free.perHour,
            reserveDiscount: cfg.free.reserveDiscount,
            teaserEveryMs: cfg.free.teaserEveryMinutes * 60_000,
            callToAction: cfg.free.teaserText,
            maxPending: cfg.free.maxPending,
          };
          relay ??= new DelayedRelay({ sender, ...freeSettings, isBusy: () => router.busy(), log });
          relay.sender = sender;
          relay.configure(freeSettings);
          relay.start();
        } catch (err) {
          log.error(`Flux gratuit inactif : ${err.message}`);
          relay?.stop();
          relay = null;
        }
      }
    }
    freeSource = relay ? freeSourceOf(cfg, log) : '';
    derivedBySource = new Map();
    for (const d of derived) {
      const key = normalize(d.source);
      derivedBySource.set(key, [...(derivedBySource.get(key) ?? []), d]);
    }
    Object.assign(settings, pickSettings(cfg));
    engine.setSegments(segments);
    return segments;
  };

  const segments = await apply(config);
  const cycle = (segments.length * settings.requestIntervalMs) / 1000;
  log.info(
    `${segments.length} recherche(s) surveillée(s) pour ${config.feeds.length} feed(s) ; une requête toutes les ${settings.requestIntervalMs} ms, soit chaque recherche rafraîchie toutes les ~${cycle.toFixed(1)} s.`,
  );
  const toCompute = engine.summary();
  if (toCompute.references > toCompute.referencesReady) {
    const n = toCompute.references - toCompute.referencesReady;
    log.info(
      `Prix moyens : ${n} à calculer sur ${toCompute.references} (un par marque et par type d'article), soit ${Math.ceil((n * settings.referencePages * 2 * settings.requestIntervalMs) / 60_000)} min au plus. La veille démarre tout de suite avec les marques déjà prêtes ; les résultats sont gardés pour les prochains lancements.`,
    );
  }
  log.info(`Annonces de plus de ${settings.maxAgeSeconds} s écartées.${dryRun ? ' Mode essai : rien n’est envoyé sur Discord.' : ''}`);
  if (relay) {
    const f = config.free;
    log.info(
      `Flux gratuit actif : ${f.perHour} carte(s) par heure au plus du feed « ${config.feeds.find((x) => normalize(x.name) === freeSource)?.name ?? '?'} », ${f.delayMinutes} min de retard${f.reserveDiscount ? `, celles à −${Math.round(f.reserveDiscount * 100)} % ou plus réservées aux clients` : ''}${f.teaserEveryMinutes ? `, bilan toutes les ${f.teaserEveryMinutes} min` : ''}.`,
    );
  }
  if (!dryRun) {
    // Ce message part dans le salon principal : les flux perso n'y sont que comptés, jamais nommés.
    const own = config.feeds.filter((f) => !f.source);
    const perso = config.feeds.length - own.length;
    const names = own.map((f) => `${f.name} (${f.discount === 0 ? 'tout' : `−${Math.round(f.discount * 100)} %`})`).join(', ');
    router.system(buildSystemEmbed('started', `Feeds : ${names}${perso ? ` + ${perso} flux perso` : ''}\n${segments.length} recherche(s), rafraîchies toutes les ~${cycle.toFixed(1)} s.`));
  }

  // Rechargement à chaud de config.json (modifié à la main, par une commande ou depuis Discord).
  let reloading = null;
  let appliedText = JSON.stringify(await readRawConfig(DATA_ROOT));
  const file = configPath(DATA_ROOT);
  const reload = () => {
    reloading ??= (async () => {
      try {
        const text = JSON.stringify(await readRawConfig(DATA_ROOT));
        if (text === appliedText) return;
        const next = await loadConfig(DATA_ROOT);
        const applied = await apply(next);
        config = next;
        appliedText = text;
        log.info(`config.json rechargé : ${applied.length} recherche(s) surveillée(s)${next.paused ? ' — veille en pause' : ''}.`);
      } catch (err) {
        log.error(`config.json modifié mais non appliqué : ${describeError(err)}`);
      } finally {
        reloading = null;
      }
    })();
    return reloading;
  };
  watchFile(file, { interval: 2000 }, reload);

  // Salon de réglages : boutons et menus dans Discord (facultatif, demande un vrai bot).
  let panel = null;
  let power = null; // marche / arrêt des bots, dans le même salon
  const { botToken, controlChannelId } = config.discord;
  if (!dryRun && botToken && controlChannelId) {
    const presets = await loadPresets(PRESETS_FILE);
    const getStatus = () => {
      const s = engine.summary();
      const refs = s.references ? ` · prix moyens prêts : ${s.referencesReady}/${s.references}` : '';
      const others = s.segments - s.fastSegments;
      const pace = s.fastSegments
        ? `flux prioritaire relu toutes les ~${s.fastSeconds} s${others ? ` · ${others} autre(s) recherche(s), chacune toutes les ~${s.cycleSeconds} s` : ''}`
        : `${s.segments} recherche(s), chacune rafraîchie toutes les ~${s.cycleSeconds} s`;
      return `${s.notified} alerte(s) envoyée(s) depuis le lancement · ${pace}${refs}`;
    };
    // Une seule file pour tous les salons de réglages : deux clics simultanés n'écrasent pas config.json.
    const serial = serialQueue();
    panel = new ControlPanel({
      token: botToken,
      channelId: controlChannelId,
      root: DATA_ROOT,
      presets,
      store,
      log,
      searchBrand: (name) => resolveBrandOnline(name, client),
      onChange: async () => {
        await reload();
        // Le bouton pause de ce message et le panneau marche / arrêt montrent le même état.
        await power?.publish().catch((err) => log.warn(`Marche / arrêt : message non mis à jour (${err.message}).`));
      },
      getStatus,
      free: Boolean(relay),
      serial,
    });
    try {
      await panel.start();
      log.info('Salon de réglages prêt : les menus et boutons sont affichés dans Discord.');
    } catch (err) {
      log.error(`Salon de réglages indisponible : ${describeError(err)} Les alertes continuent normalement.`);
      panel.stop();
      panel = null;
    }
    // Salons de réglages des flux perso : celui de DISCORD_FLUX_CONTROL_CHANNEL_ID, puis un par VIP.
    // Chacun ne règle que son feed ; le salon d'où vient le clic décide du feed.
    if (panel && config.fluxPanels.length) {
      const main = panel;
      const fluxPanels = config.fluxPanels.map(
        (p) =>
          new FluxPanel({
            api: (...args) => main._api(...args),
            channelId: p.channelId,
            feedName: p.feedName,
            metaKey: p.metaKey,
            root: DATA_ROOT,
            presets,
            store,
            log,
            onChange: reload,
            getStatus,
            serial,
          }),
      );
      main.addListener((interaction) => dispatchFlux(fluxPanels, interaction));
      for (const flux of fluxPanels) {
        try {
          await flux.publish();
          log.info(`Salon de réglages du flux « ${flux.feedName} » prêt.`);
        } catch (err) {
          log.error(`Salon de réglages du flux « ${flux.feedName} » indisponible : ${describeError(err)}`);
        }
      }
    }
    // Marche / arrêt des bots et mode nuit : un message de plus dans le salon de réglages.
    if (panel) {
      const main = panel;
      const { services, problems } = parsePowerServices(process.env);
      for (const problem of problems) log.warn(problem);
      const railwayToken = String(process.env.RAILWAY_TOKEN ?? '').trim();
      if (services.length && !railwayToken) log.warn('POWER_SERVICES est rempli mais RAILWAY_TOKEN manque : seuls les boutons du bot Vinted fonctionnent.');
      power = new PowerPanel({
        api: (...args) => main._api(...args),
        channelId: controlChannelId,
        root: DATA_ROOT,
        store,
        log,
        services,
        railway: railwayToken ? new RailwayClient({ token: railwayToken }) : null,
        serial,
        onVintedChange: async () => {
          await reload();
          await main.publish().catch((err) => log.warn(`Salon de réglages : message non mis à jour (${err.message}).`));
        },
        logChannelId: process.env.DISCORD_LOG_CHANNEL_ID,
      });
      main.addListener((interaction) => power.handle(interaction));
      try {
        await power.start();
        log.info(`Marche / arrêt des bots prêt : Vinted${services.length ? ` + ${services.map((s) => s.name).join(', ')}` : ''}.`);
      } catch (err) {
        log.error(`Marche / arrêt des bots indisponible : ${describeError(err)}`);
      }
    }
  } else if (!dryRun && (botToken || controlChannelId) && !(botToken && controlChannelId)) {
    log.warn('Salon de réglages : il faut à la fois DISCORD_BOT_TOKEN et DISCORD_CONTROL_CHANNEL_ID dans .env.');
  }

  const abort = new AbortController();
  let last = { ...engine.counters };
  const statsTimer = setInterval(() => {
    const s = engine.summary();
    const d = (k) => s[k] - last[k];
    const fr = relay?.stats;
    const freeLine = fr
      ? ` Flux gratuit : ${fr.forwarded - (last.freeForwarded ?? 0)} carte(s) montrée(s) sur ${fr.received - (last.freeReceived ?? 0)} reçue(s) par les clients, ${relay.pending.length} en attente.`
      : '';
    log.info(
      `Bilan 5 min : ${d('requests')} requêtes${enricher ? ` (+ détails : ${enricher.stats.enriched - (last.enriched ?? 0)} carte(s) complète(s), ${enricher.stats.skipped - (last.skipped ?? 0)} sans détails)` : ''}, ${d('fresh')} nouvelle(s) annonce(s) sous le seuil, ${d('notified')} notifiée(s), ${d('tooOld')} écartée(s) car trop anciennes, ${d('errors')} erreur(s). Cycle ~${s.cycleSeconds} s, ~${s.idRate} annonces/s publiées sur Vinted.${s.references ? ` Prix moyens prêts : ${s.referencesReady}/${s.references}.` : ''}${freeLine}`,
    );
    last = {
      ...engine.counters,
      ...(enricher ? { enriched: enricher.stats.enriched, skipped: enricher.stats.skipped } : {}),
      ...(fr ? { freeForwarded: fr.forwarded, freeReceived: fr.received } : {}),
    };
  }, STATS_EVERY_MS);
  statsTimer.unref();

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    log.info('Arrêt en cours…');
    abort.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGBREAK', stop);

  await engine.run(abort.signal);

  clearInterval(statsTimer);
  unwatchFile(file);
  power?.stop();
  panel?.stop();
  relay?.stop(); // les cartes gratuites encore en attente sont perdues : c'est voulu
  await router.flush(5000);
  await store.flush();
  log.info('Arrêté proprement.');
}

async function cmdCheck() {
  const config = await loadConfig(DATA_ROOT);
  const log = createLogger('warn');
  const catalogs = await Catalogs.load(CATALOGS_FILE);
  out(`Configuration : ${config.feeds.length} feed(s) actif(s)${config.disabled.length ? `, ${config.disabled.length} désactivé(s)` : ''}.`);

  try {
    const dest = resolveDestination(config.discord);
    out(`Discord : destination ${dest.kind === 'webhook' ? 'webhook' : 'bot'} au bon format (envoi réel : node . --test-discord).`);
  } catch (err) {
    out(`Discord : ${err.message}`);
    process.exitCode = 1;
  }

  const store = new SeenStore(null);
  const client = makeClient(config, log);
  await resolveBrands(config.feeds, client, store, log);
  const segments = buildSegments(config.feeds, { labelFor: (ids) => catalogs.labelFor(ids) });
  out(`Vinted : session anonyme obtenue. ${segments.length} recherche(s) :`);
  for (const seg of segments) {
    await sleep(1000);
    const res = await client.searchItems({ brandIds: seg.brandIds, catalogIds: seg.catalogIds, statusIds: seg.statusIds, perPage: 48 });
    const branded = res.items.filter((i) => i.brand);
    const wanted = new Set(seg.brands.map(normalize));
    const match = wanted.size ? branded.filter((i) => wanted.has(normalize(i.brand))).length : branded.length;
    const ok = res.items.length > 0 && match >= branded.length / 2;
    if (!ok) process.exitCode = 1;
    const total = res.totalEntries === null ? '?' : res.totalEntries >= 960 ? '960 ou plus' : res.totalEntries;
    out(`  ${ok ? 'OK ' : 'À VÉRIFIER'} ${seg.feedName} · ${seg.label} : ${total} annonces en ligne, ${match}/${branded.length} d'une marque demandée sur l'échantillon.`);
  }
  out(process.exitCode ? 'Des points sont à corriger (voir ci-dessus).' : 'Tout est en ordre.');
}

// ───────────────────────────────────── aiguillage ─────────────────────────────────────

async function main() {
  let parsed;
  try {
    parsed = parseArgs({ args: process.argv.slice(2), options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    out(`${err.message}\n`);
    out(HELP);
    process.exitCode = 2;
    return;
  }
  const { values, positionals } = parsed;
  const command = positionals[0] ?? (values.check ? 'check' : values['test-discord'] ? 'test-discord' : 'run');
  if (values.help || command === 'help') return out(HELP);

  loadDotEnv(ROOT);
  if (DATA_ROOT !== ROOT) {
    // Premier lancement sur un disque vide : on part des réglages livrés avec le code.
    await mkdir(DATA_ROOT, { recursive: true });
    if (!existsSync(configPath(DATA_ROOT)) && existsSync(SEED_FILE)) {
      await copyFile(SEED_FILE, configPath(DATA_ROOT));
      out(`Réglages de départ copiés dans ${DATA_ROOT}.`);
    }
    // Un feed ajouté aux réglages de départ après coup arrive aussi en ligne, une seule fois.
    try {
      const live = await readRawConfig(DATA_ROOT);
      const seed = existsSync(SEED_FILE) ? JSON.parse(await readFile(SEED_FILE, 'utf8')) : null;
      if (live && seed) {
        const { raw, added, replaced, channelsAdded, channelsDropped } = mergeSeedFeeds(live, seed);
        if (raw !== live) {
          parseConfig(raw, process.env); // jamais de réglages invalides écrits sur le disque
          await writeRawConfig(DATA_ROOT, raw);
          if (added.length) out(`Nouveau(x) feed(s) repris des réglages de départ : ${added.join(', ')}.`);
          if (replaced.length) out(`Feed(s) mis à jour depuis les réglages de départ : ${replaced.join(', ')}.`);
          if (channelsAdded.length) out(`Salon(s) ajouté(s) depuis les réglages de départ : ${channelsAdded.join(', ')}.`);
          if (channelsDropped.length) out(`Salon(s) retiré(s) depuis les réglages de départ : ${channelsDropped.join(', ')}.`);
        }
      }
    } catch (err) {
      out(`Réglages de départ non fusionnés (${err.message}) : les réglages actuels sont gardés.`);
    }
  }
  switch (command) {
    case 'run':
      return cmdRun({ dryRun: values['dry-run'] === true });
    case 'check':
      return cmdCheck();
    case 'test-discord':
      return cmdTestDiscord();
    case 'add-feed':
      return cmdAddFeed(values);
    case 'remove-feed':
      return cmdRemoveFeed(values);
    case 'add-brand':
      return cmdAddBrand(values);
    case 'remove-brand':
      return cmdRemoveBrand(values);
    case 'feeds':
      return cmdFeeds();
    case 'categories':
      return cmdCategories(positionals.slice(1), values);
    case 'brands':
      return cmdBrands(positionals.slice(1));
    default:
      out(`Commande inconnue : ${command}\n`);
      out(HELP);
      process.exitCode = 2;
  }
}

main().catch((err) => {
  if (err instanceof ConfigError || err instanceof VintedError) process.stderr.write(`${describeError(err)}\n`);
  else process.stderr.write(`${err.stack ?? err}\n`);
  process.exitCode = 1;
});
