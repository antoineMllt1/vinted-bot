/**
 * Salon de réglages du flux complet (par exemple le salon privé d'un ami) : prix, tailles et types
 * d'article d'un seul feed, nommé dans la configuration. Il partage la connexion Discord du salon
 * de réglages principal et ne touche à aucun autre feed.
 *
 * Accès : toute personne qui voit le salon. Le salon doit donc être privé.
 */

import { normalize } from './catalogs.js';
import { parseConfig, readRawConfig, writeRawConfig } from './config.js';
import { ControlError } from './control.js';
import { clamp, escapeMarkdown } from './discord.js';

const EPHEMERAL = 64;

export const FLUX_IDS = {
  cats: 'vf:cats',
  sizes: 'vf:sizes',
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

/** Types d'article du menu : tous les modèles, rayons hommes et femmes réunis. */
export function fluxChoices(presets) {
  return presets.names
    .map((name) => {
      const p = presets.byName.get(normalize(name));
      const ids = [...new Set([...(p.hommes ?? []), ...(p.femmes ?? [])])].sort((a, b) => a - b);
      return { name, title: p.title ?? capitalize(name), ids };
    })
    .filter((c) => c.ids.length)
    .slice(0, 25);
}

export function describeFlux(raw, feedName, presets) {
  const feeds = Array.isArray(raw?.feeds) ? raw.feeds : [];
  const feed = feeds.find((f) => typeof f?.name === 'string' && normalize(f.name) === normalize(feedName));
  if (!feed) throw new ControlError(`Le feed « ${feedName} » n'existe pas dans la configuration.`);
  const categories = Array.isArray(feed.categories) ? feed.categories : [];
  const sigs = new Set(categories.map((c) => sig(catIds(c))));
  const choices = fluxChoices(presets);
  const brands = (Array.isArray(feed.brands) ? feed.brands : []).map((b) => (b && typeof b === 'object' ? b.name : String(b))).filter(Boolean);
  return {
    feed,
    brands,
    choices,
    categories,
    selected: choices.filter((c) => sigs.has(sig(c.ids))).map((c) => c.name),
    sizes: (Array.isArray(feed.sizes) ? feed.sizes : []).map((s) => String(s).toUpperCase()),
    minPrice: Number(feed.minPrice) || 0,
    maxPrice: Number(feed.maxPrice) || 0,
  };
}

const parsePrice = (text, label) => {
  const t = String(text ?? '').replace('€', '').replace(',', '.').trim();
  if (!t) return 0;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || n > 100_000) throw new ControlError(`${label} : « ${text} » n'est pas un prix valide.`);
  return Math.round(n * 100) / 100;
};

/** Applique un réglage au feed du flux, sur une copie de la configuration. */
export function applyFluxAction(raw, action, { feedName, presets }) {
  const next = structuredClone(raw);
  const d = describeFlux(next, feedName, presets);
  const feed = d.feed;
  switch (action.type) {
    case 'cats': {
      const wanted = new Set(action.values ?? []);
      const chosen = d.choices.filter((c) => wanted.has(c.name));
      // Les catégories ajoutées à la main (hors menu) restent.
      const known = new Set(d.choices.map((c) => sig(c.ids)));
      const manual = d.categories.filter((c) => !known.has(sig(catIds(c))));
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
    default:
      throw new ControlError('Réglage inconnu.');
  }
}

const list = (items, empty) => (items.length ? clamp(items.map((s) => escapeMarkdown(s)).join(', '), 1024) : empty);

export function buildFluxPanel(raw, { feedName, presets, status = '', note = '' }) {
  const d = describeFlux(raw, feedName, presets);
  const price = !d.minPrice && !d.maxPrice ? 'pas de limite' : `${d.minPrice ? `à partir de ${euros(d.minPrice)}` : ''}${d.minPrice && d.maxPrice ? ', ' : ''}${d.maxPrice ? `jusqu'à ${euros(d.maxPrice)}` : ''}`;
  const titles = d.choices.filter((c) => d.selected.includes(c.name)).map((c) => c.title);
  const fields = [
    { name: 'Prix', value: price, inline: true },
    { name: 'Tailles', value: d.sizes.length ? d.sizes.join(', ') : 'toutes', inline: true },
    { name: 'Marques', value: list(d.brands, 'aucune'), inline: true },
    { name: 'Articles', value: titles.length || d.categories.length ? list(titles.length ? titles : [`${d.categories.length} catégorie(s)`], '—') : '**Tous** (vêtements, chaussures, accessoires…)' },
  ];
  if (status) fields.push({ name: 'Activité', value: clamp(status, 1024) });
  const embed = {
    title: 'Réglages du flux',
    description: `Toutes les nouvelles annonces qui passent ces filtres arrivent dans les salons de la catégorie, au fil de l'eau. Chaque changement s'applique en quelques secondes.\nTailles : une annonce sans taille (taille unique, enfant…) est écartée dès qu'une taille est cochée ; pour les chaussures, coche aussi les pointures.`,
    color: 0xe67e22,
    fields,
  };
  if (note) embed.footer = { text: clamp(`Dernier réglage : ${note}`, 2048) };
  const select = (custom_id, placeholder, options) => ({
    type: 1,
    components: [{ type: 3, custom_id, placeholder, options, min_values: 0, max_values: options.length }],
  });
  return {
    embeds: [embed],
    components: [
      select(
        FLUX_IDS.cats,
        'Articles : tous',
        d.choices.map((c) => ({ label: c.title, value: c.name, default: d.selected.includes(c.name) })),
      ),
      select(
        FLUX_IDS.sizes,
        'Tailles : toutes',
        SIZE_CHOICES.map((s) => ({ label: /^\d/.test(s) ? `Pointure ${s}` : `Taille ${s}`, value: s, default: d.sizes.includes(s) })),
      ),
      {
        type: 1,
        components: [
          { type: 2, custom_id: FLUX_IDS.price, label: 'Prix min / max', style: 1 },
          { type: 2, custom_id: FLUX_IDS.refresh, label: 'Actualiser', style: 2 },
        ],
      },
    ],
  };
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

export class FluxPanel {
  /**
   * @param {object} deps
   * @param {(method: string, path: string, body?: object, opts?: {auth?: boolean}) => Promise<any>} deps.api appels à Discord (ceux du salon principal)
   * @param {string} deps.channelId salon de réglages du flux
   * @param {string} deps.feedName nom du feed réglé
   */
  constructor({ api, channelId, feedName, root, presets, store, log, getStatus, onChange, env = process.env }) {
    this.api = api;
    this.channelId = String(channelId).trim();
    this.feedName = feedName;
    this.root = root;
    this.presets = presets;
    this.store = store;
    this.log = log;
    this.getStatus = getStatus ?? (() => '');
    this.onChange = onChange;
    this.env = env;
    this.note = '';
    this.queue = Promise.resolve();
  }

  _ctx() {
    return { feedName: this.feedName, presets: this.presets, status: this.getStatus(), note: this.note };
  }

  async publish() {
    const raw = await readRawConfig(this.root);
    const saved = this.store.meta.fluxPanel;
    const ids = saved?.channelId === this.channelId ? { ...saved } : { channelId: this.channelId };
    if (!ids.mainId) {
      try {
        const messages = await this.api('GET', `/channels/${this.channelId}/messages?limit=50`);
        const mine = (Array.isArray(messages) ? messages : []).find((m) => m.author?.bot && m.components?.[0]?.components?.[0]?.custom_id === FLUX_IDS.cats);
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
    this.store.setMeta('fluxPanel', ids);
  }

  /** Un clic à la fois, comme le salon principal. */
  handle(interaction) {
    this.queue = this.queue
      .then(() => this._handle(interaction))
      .catch((err) => this.log?.error(`Salon du flux : ${err.stack ?? err.message}`));
    return this.queue;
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
    if (id === FLUX_IDS.refresh) return reply(7, buildFluxPanel(raw, this._ctx()));

    let action;
    if (id === FLUX_IDS.cats) action = { type: 'cats', values: i.data?.values ?? [] };
    else if (id === FLUX_IDS.sizes) action = { type: 'sizes', values: i.data?.values ?? [] };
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
    this.log?.info(`Réglage du flux depuis Discord (${who}) : ${note}.`);
    await reply(7, buildFluxPanel(next, this._ctx()));
    await this.onChange?.();
  }
}
