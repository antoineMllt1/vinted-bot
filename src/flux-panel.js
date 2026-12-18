/**
 * Salons de réglages des flux perso : un salon privé par flux (celui d'un ami, celui de chaque VIP),
 * qui ne règle qu'un seul feed, nommé dans la configuration. Ils partagent la connexion Discord du
 * salon de réglages principal et ne touchent à aucun autre feed.
 *
 * Deux sortes de feed :
 *   - un flux complet (feed qui fait ses propres recherches, par exemple « Flux ») : prix, tailles
 *     et types d'article ;
 *   - un flux dérivé (« source », le cas des VIP) : il trie les cartes du feed source. En plus des
 *     prix et tailles : ses types d'article parmi ceux de la source, ses marques, une remise minimale.
 *
 * Accès : toute personne qui voit le salon. Le salon doit donc être privé.
 * Un clic n'agit que sur le flux du salon où il a lieu (le numéro du salon décide).
 */

import { createHash } from 'node:crypto';

import { normalize } from './catalogs.js';
import { parseConfig, parseDiscount, readRawConfig, writeRawConfig } from './config.js';
import { ControlError } from './control.js';
import { clamp, escapeMarkdown } from './discord.js';
import { serialQueue } from './log.js';

const EPHEMERAL = 64;
const MENU_SIZE = 25; // Discord : 25 choix au plus par menu
const MIN_DISCOUNTS = [25, 30, 35, 40, 50, 60]; // remises minimales proposées à un flux dérivé

export const FLUX_IDS = {
  cats: 'vf:cats',
  sizes: 'vf:sizes',
  brands: 'vf:brands',
  discount: 'vf:discount',
  price: 'vf:price',
  priceModal: 'vf:price:modal',
  refresh: 'vf:refresh',
};

/** Tailles proposées : vêtements puis pointures (une demi-pointure compte pour l'entière). */
export const SIZE_CHOICES = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', ...Array.from({ length: 11 }, (_, i) => String(36 + i))];

const euros = (n) => `${Number(n).toFixed(2).replace('.', ',')} €`;
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const sig = (ids) => [...new Set(ids)].sort((a, b) => a - b).join(',');
const catIds = (c) => (Array.isArray(c) ? c : typeof c === 'number' ? [c] : (c?.ids ?? []));
const findFeed = (feeds, name) => feeds.find((f) => typeof f?.name === 'string' && normalize(f.name) === normalize(name));
const brandNames = (feed) =>
  (Array.isArray(feed.brands) ? feed.brands : [feed.brand]).map((b) => (b && typeof b === 'object' ? b.name : b)).filter((b) => typeof b === 'string' && b.trim());

/** Types d'article du menu : tous les modèles, rayons hommes et femmes réunis. */
export function fluxChoices(presets) {
  return presets.names
    .map((name) => {
      const p = presets.byName.get(normalize(name));
      const ids = [...new Set([...(p.hommes ?? []), ...(p.femmes ?? [])])].sort((a, b) => a - b);
      return { name, title: p.title ?? capitalize(name), ids };
    })
    .filter((c) => c.ids.length)
    .slice(0, MENU_SIZE);
}

/** Types d'article d'un flux dérivé : les groupes de catégories de sa source (ce qu'elle surveille vraiment). */
export function sourceChoices(source) {
  return (Array.isArray(source?.categories) ? source.categories : [])
    .map((c) => {
      const ids = [...new Set(catIds(c).map(Number))].sort((a, b) => a - b);
      const title = clamp(c && typeof c === 'object' && !Array.isArray(c) && c.label ? c.label : `catégories ${ids.join(', ')}`, 100);
      return { name: `c${createHash('sha1').update(sig(ids)).digest('hex').slice(0, 10)}`, title, ids };
    })
    .filter((c) => c.ids.length)
    .slice(0, MENU_SIZE);
}

export function describeFlux(raw, feedName, presets) {
  const feeds = Array.isArray(raw?.feeds) ? raw.feeds : [];
  const feed = findFeed(feeds, feedName);
  if (!feed) throw new ControlError(`Le feed « ${feedName} » n'existe pas dans la configuration.`);
  const derived = typeof feed.source === 'string' && feed.source.trim() !== '';
  const source = derived ? findFeed(feeds, feed.source) : null;
  if (derived && !source) throw new ControlError(`Le feed « ${feed.source} », repris par ce flux, n'existe plus dans la configuration.`);
  const categories = Array.isArray(feed.categories) ? feed.categories : [];
  const sigs = new Set(categories.map((c) => sig(catIds(c))));
  const choices = derived ? sourceChoices(source) : fluxChoices(presets);
  return {
    feed,
    derived,
    source,
    brands: derived ? brandNames(source) : brandNames(feed),
    disabled: new Set((Array.isArray(feed.disabledBrands) ? feed.disabledBrands : []).map(normalize)),
    choices,
    categories,
    selected: choices.filter((c) => sigs.has(sig(c.ids))).map((c) => c.name),
    sizes: (Array.isArray(feed.sizes) ? feed.sizes : []).map((s) => String(s).toUpperCase()),
    minPrice: Number(feed.minPrice) || 0,
    maxPrice: Number(feed.maxPrice) || 0,
    minDiscount: Number(feed.minDiscount) ? Math.round(parseDiscount(feed.minDiscount) * 100) : 0,
    sourceDiscount: derived ? Math.round(parseDiscount(source.discount) * 100) : 0,
  };
}

const parsePrice = (text, label) => {
  const t = String(text ?? '').replace('€', '').replace(',', '.').trim();
  if (!t) return 0;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || n > 100_000) throw new ControlError(`${label} : « ${text} » n'est pas un prix valide.`);
  return Math.round(n * 100) / 100;
};

const describeDiscount = (d, n) =>
  n ? `−${n} % sous le prix moyen ou mieux` : d.sourceDiscount ? `comme le flux principal (−${d.sourceDiscount} % ou mieux)` : 'comme le flux principal';

/** Applique un réglage au feed du flux, sur une copie de la configuration. */
export function applyFluxAction(raw, action, { feedName, presets }) {
  const next = structuredClone(raw);
  const d = describeFlux(next, feedName, presets);
  const feed = d.feed;
  switch (action.type) {
    case 'cats': {
      const wanted = new Set(action.values ?? []);
      const chosen = d.choices.filter((c) => wanted.has(c.name));
      // Flux complet : les catégories ajoutées à la main (hors menu) restent. Flux dérivé : seules
      // comptent celles de la source.
      const known = new Set(d.choices.map((c) => sig(c.ids)));
      const manual = d.derived ? [] : d.categories.filter((c) => !known.has(sig(catIds(c))));
      const result = [...manual, ...chosen.map((c) => ({ label: c.title, ids: c.ids }))];
      if (result.length) feed.categories = result;
      else delete feed.categories;
      return { raw: next, note: chosen.length ? `articles : ${chosen.map((c) => c.title).join(', ')}` : 'tous les articles' };
    }
    case 'sizes': {
      const sizes = SIZE_CHOICES.filter((s) => (action.values ?? []).includes(s));
      if (sizes.length) feed.sizes = sizes;
      else delete feed.sizes;
      return { raw: next, note: sizes.length ? `tailles : ${sizes.join(', ')}` : 'toutes les tailles' };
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
    case 'brands': {
      if (!d.derived) throw new ControlError('Les marques de ce flux se règlent dans le salon de réglages principal.');
      const shown = d.brands.slice(0, MENU_SIZE);
      const shownKeys = new Set(shown.map(normalize));
      const keep = new Set((action.values ?? []).map(normalize));
      const disabled = d.brands.filter((b) => (shownKeys.has(normalize(b)) ? !keep.has(normalize(b)) : d.disabled.has(normalize(b))));
      if (disabled.length >= d.brands.length) throw new ControlError('Garde au moins une marque.');
      if (disabled.length) feed.disabledBrands = disabled;
      else delete feed.disabledBrands;
      return { raw: next, note: `${d.brands.length - disabled.length} marque(s) sur ${d.brands.length}` };
    }
    case 'discount': {
      if (!d.derived) throw new ControlError('Réglage inconnu.');
      const n = Number(action.value);
      if (!Number.isInteger(n) || n < 0 || n >= 95) throw new ControlError('Remise invalide.');
      if (n) feed.minDiscount = n;
      else delete feed.minDiscount;
      return { raw: next, note: `remise : ${describeDiscount(d, n)}` };
    }
    default:
      throw new ControlError('Réglage inconnu.');
  }
}

const list = (items, empty) => (items.length ? clamp(items.map((s) => escapeMarkdown(s)).join(', '), 1024) : empty);

export function buildFluxPanel(raw, { feedName, presets, status = '', note = '' }) {
  const d = describeFlux(raw, feedName, presets);
  const price = !d.minPrice && !d.maxPrice ? 'pas de limite' : `${d.minPrice ? `à partir de ${euros(d.minPrice)}` : ''}${d.minPrice && d.maxPrice ? ', ' : ''}${d.maxPrice ? `jusqu'à ${euros(d.maxPrice)}` : ''}`;
  const titles = d.choices.filter((c) => d.selected.includes(c.name)).map((c) => c.title);
  const active = d.brands.filter((b) => !d.disabled.has(normalize(b)));
  const fields = [
    { name: 'Prix', value: price, inline: true },
    { name: 'Tailles', value: d.sizes.length ? d.sizes.join(', ') : 'toutes', inline: true },
  ];
  if (d.derived) {
    fields.push({ name: 'Remise', value: capitalize(describeDiscount(d, d.minDiscount)), inline: true });
    fields.push({ name: `Marques (${active.length}/${d.brands.length})`, value: list(active, 'aucune') });
    fields.push({ name: 'Articles', value: titles.length ? list(titles, '—') : '**Tous** ceux du flux principal' });
  } else {
    fields.push({ name: 'Marques', value: list(d.brands, 'aucune'), inline: true });
    fields.push({ name: 'Articles', value: titles.length || d.categories.length ? list(titles.length ? titles : [`${d.categories.length} catégorie(s)`], '—') : '**Tous** (vêtements, chaussures, accessoires…)' });
  }
  if (status) fields.push({ name: 'Activité', value: clamp(status, 1024) });
  const sizesHelp = "Tailles : une annonce sans taille (taille unique, enfant…) est écartée dès qu'une taille est cochée ; pour les chaussures, coche aussi les pointures.";
  const embed = d.derived
    ? {
        title: 'Réglages de ton flux',
        description: `Les bonnes affaires du flux principal, en direct, triées pour toi : tes articles, tes tailles, tes marques, ton budget et la remise minimale. Chaque changement s'applique en quelques secondes.\n${sizesHelp}`,
        color: 0x9b59b6,
        fields,
      }
    : {
        title: 'Réglages du flux',
        description: `Toutes les nouvelles annonces qui passent ces filtres arrivent dans les salons de la catégorie, au fil de l'eau. Chaque changement s'applique en quelques secondes.\n${sizesHelp}`,
        color: 0xe67e22,
        fields,
      };
  if (note) embed.footer = { text: clamp(`Dernier réglage : ${note}`, 2048) };
  const select = (custom_id, placeholder, options, min_values = 0) => ({
    type: 1,
    components: [{ type: 3, custom_id, placeholder, options, min_values, max_values: options.length }],
  });
  const rows = [];
  if (d.choices.length) {
    rows.push(select(FLUX_IDS.cats, 'Articles : tous', d.choices.map((c) => ({ label: c.title, value: c.name, default: d.selected.includes(c.name) }))));
  }
  rows.push(
    select(
      FLUX_IDS.sizes,
      'Tailles : toutes',
      SIZE_CHOICES.map((s) => ({ label: /^\d/.test(s) ? `Pointure ${s}` : `Taille ${s}`, value: s, default: d.sizes.includes(s) })),
    ),
  );
  if (d.derived && d.brands.length) {
    rows.push(
      select(
        FLUX_IDS.brands,
        'Marques : aucune',
        d.brands.slice(0, MENU_SIZE).map((b) => ({ label: clamp(b, 100), value: clamp(normalize(b), 100), default: !d.disabled.has(normalize(b)) })),
        1,
      ),
    );
  }
  if (d.derived) {
    const levels = [...new Set([0, ...MIN_DISCOUNTS.filter((n) => n > d.sourceDiscount), d.minDiscount])].sort((a, b) => a - b);
    const options = levels.map((n) => ({ label: clamp(capitalize(describeDiscount(d, n)), 100), value: String(n), default: n === d.minDiscount }));
    rows.push({ type: 1, components: [{ type: 3, custom_id: FLUX_IDS.discount, placeholder: 'Remise minimale', options, min_values: 1, max_values: 1 }] });
  }
  rows.push({
    type: 1,
    components: [
      { type: 2, custom_id: FLUX_IDS.price, label: 'Prix min / max', style: 1 },
      { type: 2, custom_id: FLUX_IDS.refresh, label: 'Actualiser', style: 2 },
    ],
  });
  return { embeds: [embed], components: rows };
}

function priceModal(d) {
  const input = (custom_id, label, value) => ({
    type: 1,
    components: [{ type: 4, custom_id, label, style: 1, required: false, max_length: 10, ...(value ? { value: String(value) } : {}) }],
  });
  return {
    custom_id: FLUX_IDS.priceModal,
    title: 'Limites de prix',
    components: [input('min', 'Prix minimum en € (vide = aucun)', d.minPrice || ''), input('max', 'Prix maximum en € (vide = aucun)', d.maxPrice || '')],
  };
}

/** Le message du bot qui porte un panneau de flux (première rangée de menus en « vf: »). */
const isFluxMessage = (m) => m.author?.bot && (m.components ?? []).some((row) => (row.components ?? []).some((c) => String(c.custom_id ?? '').startsWith('vf:')));

export class FluxPanel {
  /**
   * @param {object} deps
   * @param {(method: string, path: string, body?: object, opts?: {auth?: boolean}) => Promise<any>} deps.api appels à Discord (ceux du salon principal)
   * @param {string} deps.channelId salon de réglages du flux
   * @param {string} deps.feedName nom du feed réglé
   * @param {string} [deps.metaKey] où retenir le numéro du message (un par salon)
   * @param {(task: () => Promise<void>) => Promise<void>} [deps.serial] file partagée avec les autres salons de réglages
   */
  constructor({ api, channelId, feedName, metaKey = 'fluxPanel', root, presets, store, log, getStatus, onChange, serial = serialQueue(), env = process.env }) {
    this.api = api;
    this.channelId = String(channelId).trim();
    this.feedName = feedName;
    this.metaKey = metaKey;
    this.root = root;
    this.presets = presets;
    this.store = store;
    this.log = log;
    this.getStatus = getStatus ?? (() => '');
    this.onChange = onChange;
    this.serial = serial;
    this.env = env;
    this.note = '';
  }

  _ctx() {
    return { feedName: this.feedName, presets: this.presets, status: this.getStatus(), note: this.note };
  }

  async publish() {
    const raw = await readRawConfig(this.root);
    const saved = this.store.meta[this.metaKey];
    const ids = saved?.channelId === this.channelId ? { ...saved } : { channelId: this.channelId };
    if (!ids.mainId) {
      try {
        const messages = await this.api('GET', `/channels/${this.channelId}/messages?limit=50`);
        const mine = (Array.isArray(messages) ? messages : []).find(isFluxMessage);
        if (mine) ids.mainId = mine.id;
      } catch {
        /* historique illisible : on poste un nouveau message */
      }
    }
    const body = buildFluxPanel(raw, this._ctx());
    let done = false;
    if (ids.mainId) {
      try {
        await this.api('PATCH', `/channels/${this.channelId}/messages/${ids.mainId}`, body);
        done = true;
      } catch (err) {
        if (err.status !== 404) throw err;
      }
    }
    if (!done) ids.mainId = (await this.api('POST', `/channels/${this.channelId}/messages`, body)).id;
    this.store.setMeta(this.metaKey, ids);
  }

  /** Un clic à la fois, comme le salon principal (la file est partagée entre tous les salons). */
  handle(interaction) {
    return this.serial(() => this._handle(interaction)).catch((err) => this.log?.error(`Salon du flux « ${this.feedName} » : ${err.stack ?? err.message}`));
  }

  async _handle(i) {
    if (i.type !== 3 && i.type !== 5) return;
    const id = i.data?.custom_id ?? '';
    if (!id.startsWith('vf:')) return;
    const reply = (type, data) => this.api('POST', `/interactions/${i.id}/${i.token}/callback`, data === undefined ? { type } : { type, data }, { auth: false });
    const tell = (content) => reply(4, { content: clamp(content, 1900), flags: EPHEMERAL, allowed_mentions: { parse: [] } });
    if (String(i.channel_id) !== this.channelId) return tell('Ces réglages ne fonctionnent que dans le salon prévu pour.');
    const user = i.member?.user ?? i.user ?? {};
    const who = user.global_name || user.username || 'quelqu’un';

    const raw = await readRawConfig(this.root);
    if (id === FLUX_IDS.price) {
      try {
        return await reply(9, priceModal(describeFlux(raw, this.feedName, this.presets)));
      } catch (err) {
        if (err instanceof ControlError) return tell(`❌ ${err.message}`);
        throw err;
      }
    }
    if (id === FLUX_IDS.refresh) {
      try {
        return await reply(7, buildFluxPanel(raw, this._ctx()));
      } catch (err) {
        if (err instanceof ControlError) return tell(`❌ ${err.message}`);
        throw err;
      }
    }

    let action;
    if (id === FLUX_IDS.cats) action = { type: 'cats', values: i.data?.values ?? [] };
    else if (id === FLUX_IDS.sizes) action = { type: 'sizes', values: i.data?.values ?? [] };
    else if (id === FLUX_IDS.brands) action = { type: 'brands', values: i.data?.values ?? [] };
    else if (id === FLUX_IDS.discount) action = { type: 'discount', value: i.data?.values?.[0] };
    else if (id === FLUX_IDS.priceModal) {
      const v = {};
      for (const row of i.data?.components ?? []) for (const c of row.components ?? []) v[c.custom_id] = c.value ?? '';
      action = { type: 'price', min: v.min, max: v.max };
    } else return tell('❌ Réglage inconnu.');

    let next;
    let note;
    try {
      ({ raw: next, note } = applyFluxAction(raw, action, this._ctx()));
      parseConfig(next, this.env);
    } catch (err) {
      if (err instanceof ControlError || err.name === 'ConfigError') return tell(`❌ ${err.message}`);
      throw err;
    }
    await writeRawConfig(this.root, next);
    this.note = `${note} — par ${who}`;
    this.log?.info(`Réglage du flux « ${this.feedName} » depuis Discord (${who}) : ${note}.`);
    await reply(7, buildFluxPanel(next, this._ctx()));
    await this.onChange?.();
  }
}

/**
 * Donne chaque clic « vf: » au panneau de son salon. Un clic venu d'un autre salon reçoit un refus
 * poli (en privé) d'un seul panneau, jamais une modification.
 */
export function dispatchFlux(panels, interaction) {
  const id = interaction?.data?.custom_id ?? '';
  if (!String(id).startsWith('vf:') || !panels.length) return undefined;
  const panel = panels.find((p) => p.channelId === String(interaction.channel_id)) ?? panels[0];
  return panel.handle(interaction);
}
