// Salon de réglages : deux messages du bot avec des menus et des boutons, pour régler la
// veille sans toucher aux fichiers. Chaque clic modifie config.json (comme la commande
// add-feed) puis le bot recharge ses réglages.
//
// Ce fichier contient d'abord la logique pure (construire les messages, appliquer un
// réglage), puis la classe ControlPanel qui parle à Discord.

import { normalize } from './catalogs.js';
import { STATUSES, parseConfig, parseDiscount, readRawConfig, writeRawConfig } from './config.js';
import { clamp, escapeMarkdown } from './discord.js';
import { SECTIONS } from './feeds.js';
import { Gateway } from './gateway.js';
import { serialQueue, sleep } from './log.js';

const API = 'https://discord.com/api/v10';
const USER_AGENT = 'DiscordBot (https://github.com/vinted-notifier, 1.0.0)';
const DISCOUNTS = [0, 10, 15, 20, 25, 30, 40, 50, 60, 70]; // 0 = toutes les annonces
const FREE_DELAYS = [1, 2, 3, 5, 10, 15, 30, 60]; // retard du flux gratuit, en minutes
const STATUS_ORDER = [6, 1, 2, 3, 4];
const MENU_SIZE = 25; // Discord : 25 choix au plus par menu
const BRAND_MENUS = 5; // et 5 menus au plus par message
const ADMINISTRATOR = 0x8n;
const MANAGE_GUILD = 0x20n;
const EPHEMERAL = 64;
// Rayons entiers : trop larges pour un prix moyen qui ait un sens, donc absents du menu.
const BROAD = new Set(['vetements', 'chaussures', 'accessoires']);

export const IDS = {
  discount: 'vb:discount',
  cats: 'vb:cats',
  cond: 'vb:cond',
  brands: 'vb:brands:', // suivi du numéro du menu
  pause: 'vb:pause',
  price: 'vb:price',
  words: 'vb:words',
  addBrand: 'vb:addbrand',
  refresh: 'vb:refresh',
  priceModal: 'vb:price:modal',
  wordsModal: 'vb:words:modal',
  addBrandModal: 'vb:addbrand:modal',
  freeDelay: 'vb:freedelay',
};

/** Erreur à montrer telle quelle à la personne qui a cliqué. */
export class ControlError extends Error {}

/** Vrai si l'auteur du clic a le droit « Administrateur » ou « Gérer le serveur ». */
export function isManager(member) {
  try {
    return (BigInt(member?.permissions ?? 0) & (ADMINISTRATOR | MANAGE_GUILD)) !== 0n;
  } catch {
    return false; // champ absent ou illisible : aucune permission
  }
}

const euros = (n) => `${Number(n).toFixed(2).replace('.', ',')} €`;
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const sig = (ids) => [...new Set(ids)].sort((a, b) => a - b).join(',');

/** Le feed que règle le salon : le premier feed actif de config.json. */
export function pickFeedIndex(raw) {
  const feeds = Array.isArray(raw?.feeds) ? raw.feeds : [];
  const active = feeds.findIndex((f) => f && f.enabled !== false);
  return active >= 0 ? active : feeds.length ? 0 : -1;
}

function brandsOf(feed) {
  const list = Array.isArray(feed.brands)
    ? feed.brands.map((b) => (b && typeof b === 'object' ? { name: b.name ?? '', id: b.id ?? null } : { name: String(b), id: null }))
    : [{ name: feed.brand ?? '', id: feed.brandId ?? null }];
  return list.filter((b) => b.name);
}

const catIds = (c) => (Array.isArray(c) ? c : typeof c === 'number' ? [c] : (c?.ids ?? []));
const catLabel = (c) => (c && !Array.isArray(c) && typeof c === 'object' && c.label ? c.label : `catégories ${catIds(c).join(', ')}`);

/** Types d'article proposés dans le menu, d'après resources/presets.fr.json. */
export function presetChoices(presets) {
  return presets.names
    .filter((name) => !BROAD.has(name))
    .map((name) => {
      const p = presets.byName.get(normalize(name));
      const title = p.title ?? capitalize(name);
      const groups = ['hommes', 'femmes']
        .filter((s) => Array.isArray(p[s]) && p[s].length)
        .map((s) => ({ label: `${title} (${SECTIONS[s]})`, ids: [...new Set(p[s])].sort((a, b) => a - b) }));
      return { name, title, groups };
    })
    .filter((c) => c.groups.length)
    .slice(0, MENU_SIZE);
}

/** État lisible du feed réglé, commun à l'affichage et aux actions. */
export function describe(raw, presets) {
  const index = pickFeedIndex(raw);
  if (index < 0) throw new ControlError("config.json ne contient aucun feed : crée-le d'abord avec « node . add-feed ».");
  const feed = raw.feeds[index];
  const brands = brandsOf(feed);
  const disabled = new Set((Array.isArray(feed.disabledBrands) ? feed.disabledBrands : []).map(normalize));
  const categories = Array.isArray(feed.categories) ? feed.categories : [];
  const sigs = new Set(categories.map((c) => sig(catIds(c))));
  const choices = presetChoices(presets);
  return {
    index,
    feed,
    brands,
    disabled,
    categories,
    choices,
    selectedChoices: choices.filter((c) => c.groups.some((g) => sigs.has(sig(g.ids)))).map((c) => c.name),
    discount: Math.round(parseDiscount(feed.discount) * 100),
    conditions: (Array.isArray(feed.conditions) ? feed.conditions : []).map(Number),
    minPrice: Number(feed.minPrice) || 0,
    maxPrice: Number(feed.maxPrice) || 0,
    exclude: Array.isArray(feed.exclude) ? feed.exclude : [],
    include: Array.isArray(feed.include) ? feed.include : [],
    paused: raw.paused === true,
    freeDelay: Number(raw.free?.delayMinutes) || 5,
    freePerHour: raw.free?.perHour === undefined ? 20 : Number(raw.free.perHour) || 0,
  };
}

const parsePrice = (text, label) => {
  const t = String(text ?? '').replace('€', '').replace(',', '.').trim();
  if (!t) return 0;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || n > 100_000) throw new ControlError(`${label} : « ${text} » n'est pas un prix valide.`);
  return Math.round(n * 100) / 100;
};

const parseWords = (text) => [
  ...new Set(
    String(text ?? '')
      .split(/[,;\n]/)
      .map((w) => w.trim().toLowerCase())
      .filter(Boolean),
  ),
];

/**
 * Applique un réglage à une copie de config.json.
 * @returns {{raw: object, note: string}} la nouvelle configuration et une phrase qui décrit le changement
 */
export function applyAction(raw, action, { presets }) {
  const next = structuredClone(raw);
  const d = describe(next, presets);
  const feed = d.feed;
  switch (action.type) {
    case 'pause':
      if (d.paused) delete next.paused;
      else next.paused = true;
      return { raw: next, note: d.paused ? 'veille relancée' : 'veille mise en pause' };

    case 'discount': {
      const n = Number(action.value);
      if (!Number.isFinite(n) || n < 0 || n >= 95) throw new ControlError('Remise invalide.');
      feed.discount = n;
      return { raw: next, note: n === 0 ? 'toutes les annonces, sans condition de prix' : `annonces à −${n} % sous le prix moyen ou mieux` };
    }

    case 'brands': {
      const shown = d.brands.slice(action.chunk * MENU_SIZE, (action.chunk + 1) * MENU_SIZE);
      const keep = new Set((action.values ?? []).map(normalize));
      const shownKeys = new Set(shown.map((b) => normalize(b.name)));
      const disabled = d.brands.filter((b) => {
        const key = normalize(b.name);
        return shownKeys.has(key) ? !keep.has(key) : d.disabled.has(key);
      });
      if (disabled.length >= d.brands.length) throw new ControlError('Garde au moins une marque active (ou mets le bot en pause).');
      if (disabled.length) feed.disabledBrands = disabled.map((b) => b.name);
      else delete feed.disabledBrands;
      const active = d.brands.length - disabled.length;
      return { raw: next, note: `${active} marque(s) active(s) sur ${d.brands.length}` };
    }

    case 'cats': {
      const wanted = new Set(action.values ?? []);
      const known = new Set(d.choices.flatMap((c) => c.groups.map((g) => sig(g.ids))));
      // Les catégories ajoutées à la main (hors menu) ne sont jamais touchées.
      const result = d.categories.filter((c) => !known.has(sig(catIds(c))));
      for (const choice of d.choices) {
        if (!wanted.has(choice.name)) continue;
        const existing = d.categories.filter((c) => choice.groups.some((g) => sig(g.ids) === sig(catIds(c))));
        result.push(...(existing.length ? existing : choice.groups.map((g) => ({ label: g.label, ids: g.ids }))));
      }
      if (!result.length) throw new ControlError("Garde au moins un type d'article.");
      feed.categories = result;
      return { raw: next, note: `${result.length} recherche(s) : ${d.choices.filter((c) => wanted.has(c.name)).map((c) => c.title).join(', ')}` };
    }

    case 'cond': {
      const ids = (action.values ?? []).map(Number).filter((id) => STATUSES[id]);
      if (ids.length && ids.length < STATUS_ORDER.length) feed.conditions = STATUS_ORDER.filter((id) => ids.includes(id));
      else delete feed.conditions;
      return { raw: next, note: feed.conditions ? `états acceptés : ${feed.conditions.map((id) => STATUSES[id]).join(', ')}` : 'tous les états acceptés' };
    }

    case 'price': {
      const min = parsePrice(action.min, 'Prix minimum');
      const max = parsePrice(action.max, 'Prix maximum');
      if (min && max && min > max) throw new ControlError('Le prix minimum dépasse le prix maximum.');
      if (min) feed.minPrice = min;
      else delete feed.minPrice;
      if (max) feed.maxPrice = max;
      else delete feed.maxPrice;
      return { raw: next, note: !min && !max ? 'plus de limite de prix' : `prix ${min ? `à partir de ${euros(min)}` : ''}${min && max ? ' et ' : ''}${max ? `jusqu'à ${euros(max)}` : ''}` };
    }

    case 'words': {
      const exclude = parseWords(action.exclude);
      const include = parseWords(action.include);
      if (exclude.length) feed.exclude = exclude;
      else delete feed.exclude;
      if (include.length) feed.include = include;
      else delete feed.include;
      return { raw: next, note: `${exclude.length} mot(s) exclu(s), ${include.length} mot(s) requis` };
    }

    case 'addBrand': {
      const { name, id } = action.brand;
      const already = d.brands.find((b) => b.id === id || normalize(b.name) === normalize(name));
      if (already) {
        if (!d.disabled.has(normalize(already.name))) throw new ControlError(`« ${already.name} » est déjà suivie.`);
        const rest = (feed.disabledBrands ?? []).filter((b) => normalize(b) !== normalize(already.name));
        if (rest.length) feed.disabledBrands = rest;
        else delete feed.disabledBrands;
        return { raw: next, note: `marque « ${already.name} » réactivée` };
      }
      if (d.brands.length >= MENU_SIZE * BRAND_MENUS) throw new ControlError(`Maximum ${MENU_SIZE * BRAND_MENUS} marques.`);
      feed.brands = [...d.brands, { name, id }];
      delete feed.brand;
      delete feed.brandId;
      return { raw: next, note: `marque « ${name} » ajoutée` };
    }

    case 'freeDelay': {
      const n = Number(action.value);
      if (!Number.isInteger(n) || n < 1 || n > 120) throw new ControlError('Retard invalide (de 1 à 120 minutes).');
      const free = next.free && typeof next.free === 'object' && !Array.isArray(next.free) ? next.free : {};
      next.free = { ...free, delayMinutes: n };
      return { raw: next, note: `flux gratuit : ${n} min de retard` };
    }

    default:
      throw new ControlError('Réglage inconnu.');
  }
}

const list = (items, empty) => (items.length ? clamp(items.map((s) => escapeMarkdown(s)).join(', '), 1024) : empty);

/** Message principal : état, remise, types d'article, états, boutons. */
export function buildMainPanel(raw, { presets, status = '', note = '', free = false }) {
  const d = describe(raw, presets);
  const active = d.brands.filter((b) => !d.disabled.has(normalize(b.name)));
  const price = !d.minPrice && !d.maxPrice ? 'pas de limite' : `${d.minPrice ? `à partir de ${euros(d.minPrice)}` : ''}${d.minPrice && d.maxPrice ? ', ' : ''}${d.maxPrice ? `jusqu'à ${euros(d.maxPrice)}` : ''}`;
  const fields = [
    { name: 'Annonces postées', value: d.discount === 0 ? '**Toutes**, sans condition de prix' : `**−${d.discount} %** sous le prix moyen ou mieux`, inline: true },
    { name: 'Prix', value: price, inline: true },
    { name: 'États acceptés', value: d.conditions.length ? d.conditions.map((id) => STATUSES[id]).join(', ') : 'tous', inline: true },
    { name: `Marques actives (${active.length}/${d.brands.length})`, value: list(active.map((b) => b.name), 'aucune') },
    { name: `Types d'article (${d.categories.length})`, value: list(d.categories.map(catLabel), 'aucun') },
  ];
  if (d.exclude.length) fields.push({ name: 'Mots exclus', value: list(d.exclude, '—'), inline: true });
  if (d.include.length) fields.push({ name: 'Mots requis', value: list(d.include, '—'), inline: true });
  if (free) fields.push({ name: 'Flux gratuit', value: `${d.freeDelay} min de retard, ${d.freePerHour} carte(s)/h au plus`, inline: true });
  if (status) fields.push({ name: 'Activité', value: clamp(status, 1024) });

  const discounts = [...new Set([...DISCOUNTS, d.discount])].sort((a, b) => a - b);
  const embed = {
    title: 'Réglages du bot Vinted',
    description: `${d.paused ? '⏸️ **En pause** — aucune annonce n’est envoyée.' : '▶️ **En marche**'}\nFeed réglé : **${escapeMarkdown(d.feed.name ?? d.brands[0]?.name ?? '?')}**. Chaque changement s'applique en quelques secondes.`,
    color: d.paused ? 0x99aab5 : 0x2ecc71,
    fields,
  };
  if (note) embed.footer = { text: clamp(`Dernier réglage : ${note}`, 2048) };

  const select = (custom_id, placeholder, options, min_values, max_values) => ({
    type: 1,
    components: [{ type: 3, custom_id, placeholder, options, min_values, max_values }],
  });
  const button = (custom_id, label, style) => ({ type: 2, custom_id, label, style });
  return {
    embeds: [embed],
    components: [
      select(
        IDS.discount,
        'Annonces à poster',
        discounts.map((n) => ({
          label: n === 0 ? 'Toutes les annonces (sans condition de prix)' : `−${n} % sous le prix moyen ou mieux`,
          value: String(n),
          default: n === d.discount,
        })),
        1,
        1,
      ),
      select(
        IDS.cats,
        "Types d'article surveillés",
        d.choices.map((c) => ({
          label: c.title,
          value: c.name,
          description: c.groups.map((g) => g.label.replace(/^.*\((.*)\)$/, '$1')).join(' + '),
          default: d.selectedChoices.includes(c.name),
        })),
        1,
        d.choices.length,
      ),
      select(
        IDS.cond,
        'États acceptés : tous',
        STATUS_ORDER.map((id) => ({ label: STATUSES[id], value: String(id), default: d.conditions.includes(id) })),
        0,
        STATUS_ORDER.length,
      ),
      {
        type: 1,
        components: [
          button(IDS.pause, d.paused ? '▶ Reprendre' : '⏸ Mettre en pause', d.paused ? 3 : 4),
          button(IDS.price, 'Prix min / max', 2),
          button(IDS.words, 'Mots exclus / requis', 2),
          button(IDS.addBrand, 'Ajouter une marque', 1),
          button(IDS.refresh, 'Actualiser', 2),
        ],
      },
      // Cinquième et dernière rangée permise par Discord : le retard du flux gratuit, s'il est actif.
      ...(free
        ? [
            select(
              IDS.freeDelay,
              'Retard du flux gratuit',
              [...new Set([...FREE_DELAYS, d.freeDelay])]
                .sort((a, b) => a - b)
                .map((n) => ({ label: `Flux gratuit : ${n} min de retard`, value: String(n), default: n === d.freeDelay })),
              1,
              1,
            ),
          ]
        : []),
    ],
  };
}

/** Second message : un menu de marques par tranche de 25. */
export function buildBrandPanel(raw, { presets }) {
  const d = describe(raw, presets);
  const shown = d.brands.slice(0, MENU_SIZE * BRAND_MENUS);
  const components = [];
  for (let chunk = 0; chunk * MENU_SIZE < shown.length; chunk++) {
    const part = shown.slice(chunk * MENU_SIZE, (chunk + 1) * MENU_SIZE);
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: `${IDS.brands}${chunk}`,
          placeholder: 'Aucune marque active dans cette liste',
          min_values: 0,
          max_values: part.length,
          options: part.map((b) => ({ label: clamp(b.name, 100), value: clamp(normalize(b.name), 100), default: !d.disabled.has(normalize(b.name)) })),
        },
      ],
    });
  }
  const more = d.brands.length > shown.length ? `\n${d.brands.length - shown.length} marque(s) de plus sont suivies mais ne tiennent pas dans les menus.` : '';
  return {
    embeds: [
      {
        title: 'Marques',
        description: `Coche les marques à surveiller, décoche celles à ignorer. Pour en ajouter une nouvelle : bouton **Ajouter une marque** ci-dessus.${more}`,
        color: 0x3498db,
      },
    ],
    components,
  };
}

const textInput = (custom_id, label, value, { style = 1, max_length = 100 } = {}) => ({
  type: 1,
  components: [{ type: 4, custom_id, label, style, required: false, max_length, ...(value ? { value: clamp(String(value), max_length) } : {}) }],
});

/** Fenêtres de saisie ouvertes par les boutons. */
export function buildModal(id, raw, { presets }) {
  const d = describe(raw, presets);
  if (id === IDS.price) {
    return {
      custom_id: IDS.priceModal,
      title: 'Limites de prix',
      components: [
        textInput('min', 'Prix minimum en € (vide = aucun)', d.minPrice || '', { max_length: 10 }),
        textInput('max', 'Prix maximum en € (vide = aucun)', d.maxPrice || '', { max_length: 10 }),
      ],
    };
  }
  if (id === IDS.words) {
    return {
      custom_id: IDS.wordsModal,
      title: 'Mots dans le titre des annonces',
      components: [
        textInput('exclude', 'Mots à exclure (séparés par des virgules)', d.exclude.join(', '), { style: 2, max_length: 600 }),
        textInput('include', 'Mots requis (au moins un doit être présent)', d.include.join(', '), { style: 2, max_length: 600 }),
      ],
    };
  }
  if (id === IDS.addBrand) {
    return {
      custom_id: IDS.addBrandModal,
      title: 'Ajouter une marque',
      components: [textInput('name', 'Nom de la marque, comme sur Vinted', '', { max_length: 60 })],
    };
  }
  throw new ControlError('Bouton inconnu.');
}

/** Valeurs saisies dans une fenêtre : { identifiant du champ: texte }. */
export function modalValues(interaction) {
  const out = {};
  for (const row of interaction.data?.components ?? []) {
    for (const c of row.components ?? []) out[c.custom_id] = c.value ?? '';
  }
  return out;
}

/** Traduit un clic ou une saisie en réglage ; null si ce n'est pas un réglage direct. */
export function toAction(interaction) {
  const id = interaction.data?.custom_id ?? '';
  const values = interaction.data?.values ?? [];
  if (id === IDS.pause) return { type: 'pause' };
  if (id === IDS.discount) return { type: 'discount', value: values[0] };
  if (id === IDS.freeDelay) return { type: 'freeDelay', value: values[0] };
  if (id === IDS.cats) return { type: 'cats', values };
  if (id === IDS.cond) return { type: 'cond', values };
  if (id.startsWith(IDS.brands)) return { type: 'brands', chunk: Number(id.slice(IDS.brands.length)) || 0, values };
  if (id === IDS.priceModal) return { type: 'price', ...modalValues(interaction) };
  if (id === IDS.wordsModal) return { type: 'words', ...modalValues(interaction) };
  return null;
}

export class ControlPanel {
  /**
   * @param {object} deps
   * @param {string} deps.token jeton du bot Discord
   * @param {string} deps.channelId salon de réglages
   * @param {string} deps.root dossier du projet (où se trouve config.json)
   * @param {{byName: Map, names: string[]}} deps.presets
   * @param {(name: string) => Promise<{id: number, title: string}>} deps.searchBrand
   * @param {() => string} [deps.getStatus] phrase d'activité affichée dans le message
   * @param {() => Promise<void>} [deps.onChange] appelé après chaque modification de config.json
   * @param {boolean} [deps.free] flux gratuit actif : le message propose son retard
   * @param {(task: () => Promise<void>) => Promise<void>} [deps.serial] file partagée avec les autres salons de réglages
   */
  constructor({ token, channelId, root, presets, store, log, searchBrand, getStatus, onChange, free = false, serial = serialQueue(), env = process.env, fetchImpl = fetch, GatewayImpl = Gateway, gatewayOptions = {} }) {
    this.token = String(token).trim().replace(/^Bot\s+/i, '');
    this.channelId = String(channelId).trim();
    this.root = root;
    this.presets = presets;
    this.store = store;
    this.log = log;
    this.searchBrand = searchBrand;
    this.getStatus = getStatus ?? (() => '');
    this.onChange = onChange;
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.free = free;
    this.note = '';
    this.serial = serial;
    this.listeners = []; // autres panneaux qui partagent la connexion du bot (salon du flux)
    this.gateway = new GatewayImpl({
      token: this.token,
      log,
      onDispatch: (type, data) => {
        if (type !== 'INTERACTION_CREATE') return;
        this.handle(data);
        for (const fn of this.listeners) fn(data);
      },
      ...gatewayOptions,
    });
  }

  async start() {
    await this.publish();
    this.gateway.start();
  }

  stop() {
    this.gateway.stop();
  }

  /** Transmet aussi chaque clic à un autre panneau (une seule connexion Discord pour le bot). */
  addListener(fn) {
    this.listeners.push(fn);
  }

  async _api(method, path, body, { auth = true } = {}) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await this.fetchImpl(`${API}${path}`, {
        method,
        headers: {
          'User-Agent': USER_AGENT,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(auth ? { Authorization: `Bot ${this.token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        /* réponse non JSON */
      }
      if (res.status === 429) {
        await sleep(Math.min(5000, (Number(json?.retry_after) || 1) * 1000));
        continue;
      }
      if (!res.ok) {
        const err = new Error(`Discord a répondu ${res.status}${json?.message ? ` (${json.message})` : ''}`);
        err.status = res.status;
        err.code = json?.code;
        throw err;
      }
      return json;
    }
    throw new Error('Discord limite les requêtes du bot : réessaie dans un instant.');
  }

  _ctx() {
    return { presets: this.presets, status: this.getStatus(), note: this.note, free: this.free };
  }

  /**
   * Mémoire vide (nouvel hébergement, disque remis à zéro) : retrouve dans le salon les messages
   * de réglages déjà postés, pour les réutiliser au lieu d'en afficher une seconde série.
   */
  async _adopt() {
    const found = {};
    try {
      const messages = await this._api('GET', `/channels/${this.channelId}/messages?limit=50`);
      for (const m of Array.isArray(messages) ? messages : []) {
        if (!m.author?.bot) continue;
        const first = m.components?.[0]?.components?.[0]?.custom_id ?? '';
        if (first === IDS.discount) found.mainId ??= m.id;
        else if (first.startsWith(IDS.brands)) found.brandsId ??= m.id;
      }
    } catch {
      /* pas le droit de lire l'historique : on postera de nouveaux messages */
    }
    return found;
  }

  /** Poste les deux messages du salon, ou met à jour ceux qui existent déjà. */
  async publish() {
    const raw = await readRawConfig(this.root);
    const saved = this.store.meta.controlPanel;
    const ids = saved?.channelId === this.channelId ? { ...saved } : { channelId: this.channelId };
    if (!ids.mainId && !ids.brandsId) Object.assign(ids, await this._adopt());
    const put = async (key, body) => {
      if (ids[key]) {
        try {
          await this._api('PATCH', `/channels/${this.channelId}/messages/${ids[key]}`, body);
          return;
        } catch (err) {
          if (err.status !== 404) throw err; // message supprimé à la main : on le reposte
        }
      }
      ids[key] = (await this._api('POST', `/channels/${this.channelId}/messages`, body)).id;
    };
    try {
      await put('mainId', buildMainPanel(raw, this._ctx()));
      await put('brandsId', buildBrandPanel(raw, this._ctx()));
    } catch (err) {
      if (err.status === 403 || err.status === 404) {
        throw new Error(`le bot n'a pas accès au salon de réglages (${err.message}). Vérifie qu'il est bien sur le serveur et DISCORD_CONTROL_CHANNEL_ID dans .env.`);
      }
      if (err.status === 401) throw new Error('le jeton du bot est refusé : vérifie DISCORD_BOT_TOKEN dans .env.');
      throw err;
    }
    this.store.setMeta('controlPanel', ids);
  }

  /** Traite les clics un par un, pour que deux réglages simultanés ne s'écrasent pas. */
  handle(interaction) {
    return this.serial(() => this._handle(interaction)).catch((err) => this.log?.error(`Salon de réglages : ${err.stack ?? err.message}`));
  }

  async _handle(i) {
    if (i.type !== 3 && i.type !== 5) return;
    const id = i.data?.custom_id ?? '';
    if (!id.startsWith('vb:')) return;
    const hook = `/webhooks/${i.application_id}/${i.token}`;
    const reply = (type, data) => this._api('POST', `/interactions/${i.id}/${i.token}/callback`, data === undefined ? { type } : { type, data }, { auth: false });
    const tell = (content) => reply(4, { content: clamp(content, 1900), flags: EPHEMERAL, allowed_mentions: { parse: [] } });
    const user = i.member?.user ?? i.user ?? {};
    const who = user.global_name || user.username || 'quelqu’un';

    if (String(i.channel_id) !== this.channelId) return tell('Ces réglages ne fonctionnent que dans le salon prévu pour.');
    if (!isManager(i.member)) return tell('Seul un administrateur du serveur peut régler le bot.');

    const raw = await readRawConfig(this.root);
    const fromBrands = id.startsWith(IDS.brands);
    const panel = (cfg) => (fromBrands ? buildBrandPanel(cfg, this._ctx()) : buildMainPanel(cfg, this._ctx()));

    // 1. Les boutons qui ouvrent une fenêtre de saisie, et « Actualiser ».
    if (id === IDS.price || id === IDS.words || id === IDS.addBrand) {
      try {
        return await reply(9, buildModal(id, raw, this._ctx()));
      } catch (err) {
        if (err instanceof ControlError) return tell(`❌ ${err.message}`);
        throw err;
      }
    }
    if (id === IDS.refresh) {
      await reply(7, buildMainPanel(raw, this._ctx()));
      return;
    }

    // 2. Ajout d'une marque : il faut interroger Vinted, donc on répond en deux temps.
    if (id === IDS.addBrandModal) {
      const name = String(modalValues(i).name ?? '').trim();
      if (!name) return tell('❌ Indique le nom de la marque.');
      await reply(6);
      try {
        const found = await this.searchBrand(name);
        const { raw: next, note } = applyAction(raw, { type: 'addBrand', brand: { name: found.title, id: found.id } }, this._ctx());
        parseConfig(next, this.env);
        await writeRawConfig(this.root, next);
        this.note = `${note} — par ${who}`;
        this.log?.info(`Réglage depuis Discord (${who}) : ${note}.`);
        await this.onChange?.();
        await this.publish();
        await this._api('POST', hook, { content: `✅ ${capitalize(note)}. Son prix moyen se calcule dans les prochaines minutes.`, flags: EPHEMERAL }, { auth: false });
      } catch (err) {
        await this._api('POST', hook, { content: clamp(`❌ ${err.message}`, 1900), flags: EPHEMERAL, allowed_mentions: { parse: [] } }, { auth: false });
      }
      return;
    }

    // 3. Tous les autres réglages : on écrit config.json, on met le message à jour, on recharge.
    const action = toAction(i);
    if (!action) return tell('❌ Réglage inconnu.');
    let next;
    let note;
    try {
      ({ raw: next, note } = applyAction(raw, action, this._ctx()));
      parseConfig(next, this.env); // même contrôle que pour un fichier modifié à la main
    } catch (err) {
      if (err instanceof ControlError || err.name === 'ConfigError') return tell(`❌ ${err.message}`);
      throw err;
    }
    await writeRawConfig(this.root, next);
    this.note = `${note} — par ${who}`;
    this.log?.info(`Réglage depuis Discord (${who}) : ${note}.`);
    await reply(7, panel(next));
    await this.onChange?.();
    await this.publish(); // l'autre message (et la ligne d'activité) suivent
  }
}
