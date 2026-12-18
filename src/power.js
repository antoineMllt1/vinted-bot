/**
 * Marche / arrêt des bots, depuis le salon de réglages principal (un message à part, préfixe « pw: »).
 *
 * Deux sortes de bots :
 *   - le bot Vinted lui-même : il ne peut pas s'éteindre (plus personne pour le rallumer), donc
 *     « éteint » = toute la veille Vinted en pause (la même pause que le bouton du salon de
 *     réglages, gardée dans config.json) ; la connexion à Discord reste ouverte ;
 *   - les autres bots, chacun dans son service Railway (POWER_SERVICES) : éteint = déploiement
 *     arrêté, rallumé = déploiement relancé (voir railway.js).
 *
 * Mode nuit : à l'heure de début (heure de Paris), le bot éteint les bots choisis qui tournent ; à
 * l'heure de fin, il rallume ceux que LUI a éteints. Un bot touché à la main pendant la nuit sort de
 * cette liste. L'état est gardé sur le disque : un redémarrage pendant la nuit ne change rien, et un
 * redémarrage après la fin rallume ce qui doit l'être.
 */

import { normalize } from './catalogs.js';
import { parseConfig, readRawConfig, writeRawConfig } from './config.js';
import { ControlError, isManager } from './control.js';
import { clamp, escapeMarkdown } from './discord.js';
import { serialQueue } from './log.js';

const EPHEMERAL = 64;
const MAX_SERVICES = 9; // + le bot Vinted = 10 boutons, deux rangées de Discord
const DAY_MS = 86_400_000;
const RETRY = 'rallumage'; // fausse nuit : des bots restent à rallumer

export const POWER_IDS = {
  bot: 'pw:bot:', // suivi de la clé du bot
  allOff: 'pw:alloff',
  allOn: 'pw:allon',
  refresh: 'pw:refresh',
  night: 'pw:night',
  nightBots: 'pw:nightbots',
};

export const VINTED_KEY = 'vinted';

/** Plages du mode nuit proposées (heures pleines, heure de Paris). */
export const NIGHT_WINDOWS = [
  { id: 'off' },
  ...[
    [23, 7],
    [0, 7],
    [0, 8],
    [1, 8],
    [1, 9],
    [2, 8],
    [2, 9],
    [3, 9],
  ].map(([start, end]) => ({ id: `${start}-${end}`, start, end })),
];

const windowOf = (id) => NIGHT_WINDOWS.find((w) => w.id === id && w.start !== undefined) ?? null;
export const describeWindow = (id) => {
  const w = windowOf(id);
  return w ? `de ${w.start} h à ${w.end} h` : 'désactivé';
};

// ───────────────────────────── heure de Paris ─────────────────────────────

/** Dernier dimanche du mois (0 = janvier), à 01:00 UTC : l'instant du changement d'heure européen. */
const changeAt = (year, month) => {
  const last = new Date(Date.UTC(year, month + 1, 0));
  return Date.UTC(year, month, last.getUTCDate() - last.getUTCDay(), 1);
};

/** Décalage de Paris sur UTC, en minutes : 120 en heure d'été (fin mars → fin octobre), 60 sinon. */
export function parisOffsetMinutes(ms) {
  const year = new Date(ms).getUTCFullYear();
  return ms >= changeAt(year, 2) && ms < changeAt(year, 9) ? 120 : 60;
}

/** Date et heure à Paris, calculées sans dépendre du fuseau de la machine (TZ). */
export function parisTime(ms) {
  const d = new Date(ms + parisOffsetMinutes(ms) * 60_000);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}

/**
 * La nuit en cours pour une plage : « AAAA-MM-JJ@plage » (date du soir où elle commence), ou null
 * hors de la plage.
 */
export function nightOf(ms, windowId) {
  const w = windowOf(windowId);
  if (!w) return null;
  const p = parisTime(ms);
  const wraps = w.start > w.end;
  const inside = wraps ? p.hour >= w.start || p.hour < w.end : p.hour >= w.start && p.hour < w.end;
  if (!inside) return null;
  let date = Date.UTC(p.year, p.month - 1, p.day);
  if (wraps && p.hour < w.end) date -= DAY_MS; // après minuit : la nuit a commencé la veille
  return `${new Date(date).toISOString().slice(0, 10)}@${w.id}`;
}

// ───────────────────────────── bots ─────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POWER_SERVICES = « Nom=numéro-du-service » séparés par des virgules.
 * @returns {{services: {key: string, name: string, serviceId: string}[], problems: string[]}}
 */
export function parsePowerServices(env = process.env) {
  const self = String(env.RAILWAY_SERVICE_ID ?? '').trim();
  const services = [];
  const problems = [];
  const keys = new Set([VINTED_KEY]);
  for (const part of String(env.POWER_SERVICES ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const eq = part.lastIndexOf('=');
    const name = eq > 0 ? part.slice(0, eq).trim() : '';
    const serviceId = eq > 0 ? part.slice(eq + 1).trim() : '';
    if (!name || !UUID.test(serviceId)) {
      problems.push(`POWER_SERVICES : « ${clamp(part, 60)} » n'a pas la forme Nom=numéro-du-service (le numéro est dans l'adresse du service sur Railway).`);
      continue;
    }
    if (serviceId === self) {
      problems.push(`POWER_SERVICES : « ${name} » est ce bot lui-même, ignoré (le bot Vinted se met en pause, il ne s'éteint pas).`);
      continue;
    }
    if (services.length >= MAX_SERVICES) {
      problems.push(`POWER_SERVICES : ${MAX_SERVICES} bots au plus, « ${name} » est ignoré.`);
      continue;
    }
    const base = `s-${normalize(name).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'bot'}`;
    let key = base;
    for (let n = 2; keys.has(key); n++) key = `${base}-${n}`;
    keys.add(key);
    services.push({ key, name: clamp(name, 40), serviceId });
  }
  return { services, problems };
}

// ───────────────────────────── message du salon ─────────────────────────────

const STATE_TEXT = {
  on: ['🟢', 'allumé'],
  off: ['🔴', 'éteint'],
  pending: ['🟡', 'démarrage en cours'],
  nokey: ['⚪', 'clé Railway manquante (RAILWAY_TOKEN)'],
  error: ['⚠️', 'état inconnu'],
};

function botLine(b) {
  const [icon, text] = STATE_TEXT[b.state] ?? STATE_TEXT.error;
  let detail = text;
  if (b.kind === 'vinted') detail = b.state === 'off' ? 'éteint (veille Vinted en pause, Discord reste connecté)' : 'allumé (veille Vinted en marche)';
  else if (b.state === 'error' && b.error) detail = `état inconnu : ${b.error}`;
  else if (b.status && b.state !== 'nokey' && !['SUCCESS', 'REMOVED', 'NONE'].includes(b.status)) detail += ` (${b.status})`;
  return `${icon} **${escapeMarkdown(b.name)}** — ${detail}`;
}

function botButton(b) {
  const base = { type: 2, custom_id: `${POWER_IDS.bot}${b.key}` };
  if (b.state === 'on') return { ...base, label: clamp(`${b.name} : Allumé`, 80), style: 3 };
  if (b.state === 'off') return { ...base, label: clamp(`${b.name} : Éteint`, 80), style: 4 };
  if (b.state === 'pending') return { ...base, label: clamp(`${b.name} : démarrage…`, 80), style: 2 };
  if (b.state === 'nokey') return { ...base, label: clamp(`${b.name} : clé Railway manquante`, 80), style: 2, disabled: true };
  return { ...base, label: clamp(`${b.name} : état inconnu`, 80), style: 2 };
}

/**
 * Le message « Marche / arrêt des bots ».
 * @param {object} view
 * @param {{key: string, name: string, kind: 'vinted'|'railway', state: string, status?: string, error?: string}[]} view.bots
 * @param {string} view.window plage du mode nuit
 * @param {string[]|null} view.nightBots bots du mode nuit (null = tous)
 * @param {{id: string, turnedOff: string[]}|null} view.night nuit en cours
 */
export function buildPowerPanel({ bots, window = 'off', nightBots = null, night = null, note = '', hasKey = true }) {
  const names = (keys) => keys.map((k) => bots.find((b) => b.key === k)?.name).filter(Boolean);
  const w = windowOf(window);
  const chosen = nightBots === null ? bots.map((b) => b.key) : nightBots.filter((k) => bots.some((b) => b.key === k));
  let nightText = 'désactivé';
  if (w) {
    nightText = `${describeWindow(window)} (heure de Paris) · bots : ${chosen.length === bots.length ? 'tous' : escapeMarkdown(names(chosen).join(', ') || 'aucun')}`;
    const off = night?.turnedOff ?? [];
    if (night && off.length) nightText += `\nEn cours : ${escapeMarkdown(names(off).join(', '))} éteint(s) par le mode nuit, rallumé(s) à ${w.end} h.`;
  }
  const fields = [
    { name: 'Bots', value: clamp(bots.map(botLine).join('\n'), 1024) },
    { name: '🌙 Mode nuit', value: clamp(nightText, 1024) },
  ];
  if (!hasKey && bots.some((b) => b.kind === 'railway')) {
    fields.push({ name: 'Railway', value: 'Clé Railway manquante : ajoute RAILWAY_TOKEN (jeton de projet) dans les variables du service pour piloter les autres bots.' });
  }
  const embed = {
    title: '⚡ Marche / arrêt des bots',
    description:
      'Un clic sur un bot l’allume ou l’éteint. Le bot Vinted ne s’éteint pas vraiment : sa veille se met en pause (tous les salons, flux perso et VIP compris).\nMode nuit : à l’heure de début, les bots choisis s’éteignent ; à l’heure de fin, ceux que le mode nuit a éteints se rallument.',
    color: bots.every((b) => b.state === 'off') ? 0x99aab5 : 0xf1c40f,
    fields,
  };
  if (note) embed.footer = { text: clamp(`Dernier changement : ${note}`, 2048) };

  const rows = [
    {
      type: 1,
      components: [
        {
          type: 3,
          custom_id: POWER_IDS.night,
          placeholder: 'Mode nuit',
          min_values: 1,
          max_values: 1,
          options: NIGHT_WINDOWS.map((x) => ({
            label: x.start === undefined ? 'Mode nuit désactivé' : `Mode nuit : ${describeWindow(x.id)} (Paris)`,
            value: x.id,
            default: x.id === (w ? window : 'off'),
          })),
        },
      ],
    },
    {
      type: 1,
      components: [
        {
          type: 3,
          custom_id: POWER_IDS.nightBots,
          placeholder: 'Bots éteints la nuit',
          min_values: 1,
          max_values: bots.length,
          options: bots.map((b) => ({ label: clamp(`La nuit : ${b.name}`, 100), value: b.key, default: chosen.includes(b.key) })),
        },
      ],
    },
  ];
  for (let i = 0; i < bots.length; i += 5) rows.push({ type: 1, components: bots.slice(i, i + 5).map(botButton) });
  rows.push({
    type: 1,
    components: [
      { type: 2, custom_id: POWER_IDS.allOff, label: '🌙 Tout éteindre', style: 4 },
      { type: 2, custom_id: POWER_IDS.allOn, label: '☀️ Tout rallumer', style: 3 },
      { type: 2, custom_id: POWER_IDS.refresh, label: '🔄 Actualiser', style: 2 },
    ],
  });
  return { embeds: [embed], components: rows };
}

const isPowerMessage = (m) => m.author?.bot && (m.components ?? []).some((row) => (row.components ?? []).some((c) => String(c.custom_id ?? '').startsWith('pw:')));

// ───────────────────────────── le panneau ─────────────────────────────

export class PowerPanel {
  /**
   * @param {object} deps
   * @param {(method: string, path: string, body?: object, opts?: {auth?: boolean}) => Promise<any>} deps.api appels à Discord (ceux du salon principal)
   * @param {string} deps.channelId salon de réglages principal
   * @param {string} deps.root dossier de config.json
   * @param {{key: string, name: string, serviceId: string}[]} [deps.services] autres bots (POWER_SERVICES)
   * @param {import('./railway.js').RailwayClient|null} [deps.railway] null sans RAILWAY_TOKEN
   * @param {(task: () => Promise<any>) => Promise<any>} [deps.serial] file partagée pour écrire config.json
   * @param {() => Promise<void>} [deps.onVintedChange] après une pause / reprise de la veille
   * @param {string} [deps.logChannelId] salon journal (messages du mode nuit) ; sinon les logs
   */
  constructor({
    api,
    channelId,
    root,
    store,
    log,
    services = [],
    railway = null,
    serial = serialQueue(),
    onVintedChange,
    logChannelId = '',
    env = process.env,
    now = Date.now,
    tickMs = 30_000,
    followUpsMs = [45_000, 120_000],
  }) {
    this.api = api;
    this.channelId = String(channelId).trim();
    this.root = root;
    this.store = store;
    this.log = log;
    this.services = services;
    this.railway = railway;
    this.serial = serial;
    this.onVintedChange = onVintedChange;
    this.logChannelId = String(logChannelId ?? '').trim();
    this.env = env;
    this.now = now;
    this.tickMs = tickMs;
    this.followUpsMs = followUpsMs;
    this.queue = serialQueue(); // actions du panneau et mode nuit, une à la fois
    this.states = new Map(); // clé → { state, status, error } des services Railway
    this.timers = new Set();
    this.interval = null;
  }

  // ── mémoire (store.meta.power) ──

  get meta() {
    const m = this.store.meta.power;
    return m && typeof m === 'object' ? m : {};
  }

  _save(patch) {
    this.store.setMeta('power', { ...this.meta, ...patch });
  }

  bots() {
    return [{ key: VINTED_KEY, name: 'Vinted', kind: 'vinted' }, ...this.services.map((s) => ({ ...s, kind: 'railway' }))];
  }

  // ── état ──

  async _vintedState() {
    const raw = await readRawConfig(this.root);
    return raw?.paused === true ? 'off' : 'on';
  }

  async _readService(s) {
    if (!this.railway) return { state: 'nokey' };
    try {
      const { state, status } = await this.railway.status(s.serviceId);
      return { state, status };
    } catch (err) {
      return { state: 'error', error: err.message };
    }
  }

  /** Relit l'état réel des services Railway (tous, ou ceux donnés). */
  async refreshStates(keys = null) {
    const list = this.services.filter((s) => !keys || keys.includes(s.key));
    if (this.railway && list.length) {
      try {
        await this.railway.context();
      } catch (err) {
        for (const s of list) this.states.set(s.key, { state: 'error', error: err.message });
        return;
      }
    }
    const results = await Promise.all(list.map((s) => this._readService(s)));
    list.forEach((s, i) => this.states.set(s.key, results[i]));
  }

  async _view() {
    const vinted = await this._vintedState();
    const bots = this.bots().map((b) => (b.kind === 'vinted' ? { ...b, state: vinted } : { ...b, ...(this.states.get(b.key) ?? (this.railway ? { state: 'error', error: 'pas encore lu' } : { state: 'nokey' })) }));
    const m = this.meta;
    return { bots, window: m.window ?? 'off', nightBots: Array.isArray(m.bots) ? m.bots : null, night: m.night ?? null, note: m.note ?? '', hasKey: Boolean(this.railway) };
  }

  /** État frais d'un bot (relu sur Railway). */
  async _current(bot) {
    if (bot.kind === 'vinted') return this._vintedState();
    const s = await this._readService(bot);
    this.states.set(bot.key, s);
    if (s.state === 'error') throw new ControlError(`${bot.name} : ${s.error}`);
    return s.state;
  }

  /** Allume (on = true) ou éteint un bot. */
  async _set(bot, on) {
    if (bot.kind === 'vinted') {
      const changed = await this.serial(async () => {
        const raw = await readRawConfig(this.root);
        if (!raw) throw new ControlError('config.json est introuvable.');
        if ((raw.paused === true) === !on) return false;
        const next = structuredClone(raw);
        if (on) delete next.paused;
        else next.paused = true;
        parseConfig(next, this.env); // jamais de réglages invalides écrits sur le disque
        await writeRawConfig(this.root, next);
        return true;
      });
      if (changed) await this.onVintedChange?.();
      return;
    }
    if (bot.state === 'nokey' || !this.railway) throw new ControlError(`${bot.name} : clé Railway manquante (RAILWAY_TOKEN).`);
    try {
      if (on) await this.railway.start(bot.serviceId);
      else await this.railway.stop(bot.serviceId);
    } catch (err) {
      this.states.set(bot.key, { state: 'error', error: err.message });
      throw new ControlError(`${bot.name} : ${err.message}`);
    }
    // Railway met quelques secondes à quelques minutes : on affiche la demande, puis on relit.
    this.states.set(bot.key, on ? { state: 'pending', status: 'DEPLOYING' } : { state: 'off', status: 'REMOVED' });
    for (const ms of this.followUpsMs) {
      const t = setTimeout(() => {
        this.timers.delete(t);
        this.queue(async () => {
          await this.refreshStates([bot.key]);
          await this.publish();
        }).catch((err) => this.log?.warn(`Marche / arrêt : relecture impossible (${err.message}).`));
      }, ms);
      t.unref?.();
      this.timers.add(t);
    }
  }

  /** Un bot touché à la main sort de la liste des bots à rallumer au matin. */
  _manual(keys) {
    const night = this.meta.night;
    if (!night?.turnedOff?.length) return;
    const turnedOff = night.turnedOff.filter((k) => !keys.includes(k));
    if (turnedOff.length !== night.turnedOff.length) this._save({ night: { ...night, turnedOff } });
  }

  // ── Discord ──

  async publish() {
    const saved = this.store.meta.powerPanel;
    const ids = saved?.channelId === this.channelId ? { ...saved } : { channelId: this.channelId };
    if (!ids.mainId) {
      try {
        const messages = await this.api('GET', `/channels/${this.channelId}/messages?limit=50`);
        const mine = (Array.isArray(messages) ? messages : []).find(isPowerMessage);
        if (mine) ids.mainId = mine.id;
      } catch {
        /* historique illisible : on poste un nouveau message */
      }
    }
    const body = buildPowerPanel(await this._view());
    let done = false;
    if (ids.mainId) {
      try {
        await this.api('PATCH', `/channels/${this.channelId}/messages/${ids.mainId}`, body);
        done = true;
      } catch (err) {
        if (err.status !== 404) throw err; // message supprimé à la main : on le reposte
      }
    }
    if (!done) ids.mainId = (await this.api('POST', `/channels/${this.channelId}/messages`, body)).id;
    this.store.setMeta('powerPanel', ids);
  }

  /** Le mode nuit tourne même si le message ne peut pas être posté (erreur renvoyée ensuite). */
  async start() {
    this.interval = setInterval(() => this.tick(), this.tickMs);
    this.interval.unref?.();
    await this.refreshStates();
    await this.tick(); // rattrapage : nuit commencée ou finie pendant que le bot était arrêté
    await this.publish();
  }

  stop() {
    clearInterval(this.interval);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  async _announce(text) {
    this.log?.info(text);
    if (!this.logChannelId) return;
    try {
      await this.api('POST', `/channels/${this.logChannelId}/messages`, { content: clamp(text, 1900), allowed_mentions: { parse: [] } });
    } catch (err) {
      this.log?.warn(`Salon journal inaccessible (${err.message}).`);
    }
  }

  /**
   * Clic sur le message. Discord attend une réponse sous 3 s : on accuse réception tout de suite,
   * puis on agit (Railway peut être lent) et on met le message à jour.
   */
  handle(i) {
    return this._handle(i).catch((err) => this.log?.error(`Marche / arrêt des bots : ${err.stack ?? err.message}`));
  }

  async _handle(i) {
    if (i?.type !== 3) return;
    const id = String(i.data?.custom_id ?? '');
    if (!id.startsWith('pw:')) return;
    const reply = (type, data) => this.api('POST', `/interactions/${i.id}/${i.token}/callback`, data === undefined ? { type } : { type, data }, { auth: false });
    const tell = (content) => reply(4, { content: clamp(content, 1900), flags: EPHEMERAL, allowed_mentions: { parse: [] } });
    if (String(i.channel_id) !== this.channelId) return tell('Ces réglages ne fonctionnent que dans le salon prévu pour.');
    if (!isManager(i.member)) return tell('Seul un administrateur du serveur peut allumer ou éteindre les bots.');
    const user = i.member?.user ?? i.user ?? {};
    const who = user.global_name || user.username || 'quelqu’un';

    await reply(6); // accusé de réception : le message sera modifié juste après
    const followUp = (content) =>
      this.api('POST', `/webhooks/${i.application_id}/${i.token}`, { content: clamp(content, 1900), flags: EPHEMERAL, allowed_mentions: { parse: [] } }, { auth: false });
    await this.queue(async () => {
      let problems = [];
      try {
        problems = (await this._act(id, i.data?.values ?? [], who)) ?? [];
      } catch (err) {
        if (!(err instanceof ControlError) && err.name !== 'ConfigError') throw err;
        problems = [err.message];
      }
      await this.publish();
      if (problems.length) await followUp(`❌ ${problems.join('\n')}`);
    });
  }

  _note(note, who) {
    this._save({ note: `${note} — par ${who}` });
    this.log?.info(`Marche / arrêt depuis Discord (${who}) : ${note}.`);
  }

  /** @returns {Promise<string[]|void>} les problèmes à signaler en privé */
  async _act(id, values, who) {
    const bots = this.bots();
    if (id === POWER_IDS.refresh) return this.refreshStates();

    if (id.startsWith(POWER_IDS.bot)) {
      const bot = bots.find((b) => b.key === id.slice(POWER_IDS.bot.length));
      if (!bot) throw new ControlError('Ce bot n’existe plus : clique sur « Actualiser ».');
      if (bot.kind === 'railway' && !this.railway) throw new ControlError(`${bot.name} : clé Railway manquante (RAILWAY_TOKEN).`);
      const on = (await this._current(bot)) === 'off';
      await this._set(bot, on);
      this._manual([bot.key]);
      this._note(`${bot.name} ${on ? 'rallumé' : 'éteint'}`, who);
      return;
    }

    if (id === POWER_IDS.allOff || id === POWER_IDS.allOn) {
      const on = id === POWER_IDS.allOn;
      const problems = [];
      const touched = [];
      for (const bot of bots) {
        if (bot.kind === 'railway' && !this.railway) continue;
        try {
          const state = await this._current(bot);
          if (on ? state === 'off' : state !== 'off') await this._set(bot, on);
          touched.push(bot.key);
        } catch (err) {
          if (!(err instanceof ControlError) && err.name !== 'ConfigError') throw err;
          problems.push(err.message);
        }
      }
      this._manual(touched);
      const skipped = !this.railway && this.services.length ? ' (autres bots : clé Railway manquante)' : '';
      this._note(`${on ? 'tout rallumé' : 'tout éteint'}${skipped}`, who);
      return problems;
    }

    if (id === POWER_IDS.night) {
      const value = String(values[0] ?? '');
      if (!NIGHT_WINDOWS.some((w) => w.id === value)) throw new ControlError('Plage inconnue.');
      const current = nightOf(this.now(), value);
      const patch = { window: value };
      // Choisie en pleine nuit : rien ne s'éteint d'un coup (« Tout éteindre » sert à ça) ; ce que
      // le mode nuit a déjà éteint se rallumera à la fin de la nouvelle plage.
      if (current) patch.night = { id: current, turnedOff: this.meta.night?.turnedOff ?? [] };
      this._save(patch);
      const w = windowOf(value);
      this._note(w ? `mode nuit ${describeWindow(value)}${current ? ' (déjà dans la plage : effet la nuit prochaine)' : ''}` : 'mode nuit désactivé', who);
      await this._tick(); // plage retirée ou déplacée : rallume tout de suite ce qu'elle avait éteint
      return;
    }

    if (id === POWER_IDS.nightBots) {
      const keys = bots.map((b) => b.key).filter((k) => values.includes(k));
      if (!keys.length) throw new ControlError('Choisis au moins un bot.');
      this._save({ bots: keys.length === bots.length ? null : keys });
      this._note(`mode nuit pour : ${keys.length === bots.length ? 'tous les bots' : keys.map((k) => bots.find((b) => b.key === k).name).join(', ')}`, who);
      return;
    }

    throw new ControlError('Bouton inconnu.');
  }

  // ── mode nuit ──

  /** Vérifie l'heure : début ou fin de nuit. Appelé toutes les 30 s et au démarrage. */
  tick() {
    return this.queue(() => this._tick()).catch((err) => this.log?.error(`Mode nuit : ${err.stack ?? err.message}`));
  }

  async _tick() {
    const m = this.meta;
    const current = nightOf(this.now(), m.window ?? 'off');
    let changed = false;
    if (m.night && m.night.id !== current) changed = (await this._endNight()) || changed;
    if (current && !this.meta.night) changed = (await this._startNight(current)) || changed;
    if (changed) await this.publish().catch((err) => this.log?.warn(`Marche / arrêt : message non mis à jour (${err.message}).`));
  }

  async _startNight(id) {
    const m = this.meta;
    const wanted = Array.isArray(m.bots) ? m.bots : null;
    const targets = this.bots().filter((b) => wanted === null || wanted.includes(b.key));
    const turnedOff = [];
    const failed = [];
    this._save({ night: { id, turnedOff } });
    for (const bot of targets) {
      if (bot.kind === 'railway' && !this.railway) continue;
      try {
        if ((await this._current(bot)) === 'off') continue; // déjà éteint à la main : il le reste au matin
        await this._set(bot, false);
        turnedOff.push(bot.key);
        this._save({ night: { id, turnedOff: [...turnedOff] } }); // noté au fur et à mesure (redémarrage possible)
      } catch (err) {
        failed.push(`${bot.name} (${err.message})`);
      }
    }
    const names = turnedOff.map((k) => targets.find((b) => b.key === k).name);
    if (names.length || failed.length) {
      await this._announce(`🌙 Mode nuit : ${names.length ? `${names.join(', ')} éteint(s)` : 'rien à éteindre'}.${failed.length ? ` Échec : ${failed.join(', ')}.` : ''}`);
    }
    return true;
  }

  async _endNight() {
    const night = this.meta.night;
    const bots = this.bots();
    const back = [];
    const failed = [];
    const retry = [];
    for (const key of night.turnedOff ?? []) {
      const bot = bots.find((b) => b.key === key);
      if (!bot) continue; // retiré de POWER_SERVICES entre-temps
      try {
        if ((await this._current(bot)) === 'off') await this._set(bot, true);
        back.push(bot.name);
      } catch (err) {
        failed.push(`${bot.name} (${err.message})`);
        retry.push(key);
      }
    }
    // Un bot qui n'a pas pu être rallumé reste noté : nouvel essai au prochain passage (sans
    // répéter le message d'échec toutes les 30 s).
    const retrying = night.id === RETRY;
    this._save({ night: retry.length ? { id: RETRY, turnedOff: retry } : null });
    if (back.length || (failed.length && !retrying)) {
      await this._announce(`☀️ Mode nuit terminé : ${back.length ? `${back.join(', ')} rallumé(s)` : 'rien à rallumer'}.${failed.length ? ` Échec : ${failed.join(', ')}.` : ''}`);
    }
    return true;
  }
}
