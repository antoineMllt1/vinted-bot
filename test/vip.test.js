import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ConfigError, buildDerived, buildSegments, parseConfig, vipsFromEnv } from '../src/config.js';
import { ControlError } from '../src/control.js';
import { Engine } from '../src/engine.js';
import { loadPresets } from '../src/feeds.js';
import { FLUX_IDS, FluxPanel, applyFluxAction, buildFluxPanel, describeFlux, dispatchFlux } from '../src/flux-panel.js';
import { IdFrontier } from '../src/frontier.js';
import { serialQueue } from '../src/log.js';
import { Router } from '../src/router.js';
import { SeenStore } from '../src/store.js';
import { derivedMatches, ensureVipFeeds, vipTemplateName } from '../src/vip.js';
import { FakeVinted, fakeClock, makeItem, silentLog } from './helpers.js';

const presets = await loadPresets(resolve(dirname(fileURLToPath(import.meta.url)), '../resources/presets.fr.json'));

// Numéros de salon factices.
const CTRL_A = '111111111111111111';
const FLUX_A = '222222222222222222';
const FLUX_A2 = '333333333333333333';
const CTRL_B = '444444444444444444';
const FLUX_B = '555555555555555555';
const CTRL_OLD = '666666666666666666';

const base = () => ({
  feeds: [
    {
      name: 'Revente',
      discount: 20,
      brands: [{ name: 'Nike', id: 53 }, { name: 'Ralph Lauren', id: 88 }, { name: 'adidas', id: 14 }],
      categories: [
        { label: 'T-shirt (Hommes)', ids: [77, 584] },
        { label: 'Sweat (Hommes)', ids: [264, 267] },
        { label: 'Baskets (Hommes)', ids: [1242, 1452] },
      ],
    },
    { name: 'Flux', discount: 0, maxPrice: 30, fast: true, mainChannel: false, brands: [{ name: 'Nike', id: 53 }, { name: 'Under Armour', id: 52035 }], sizes: ['XS', 'S', 'M', 'L'] },
  ],
});
const ENV = {
  DISCORD_BOT_TOKEN: 'jeton',
  DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/abc',
  DISCORD_FLUX_CONTROL_CHANNEL_ID: CTRL_OLD,
  DISCORD_VIP_CLIENT_1_CONTROL_CHANNEL_ID: CTRL_A,
  DISCORD_VIP_CLIENT_1_CHANNEL_ID: `${FLUX_A}, ${FLUX_A2}`,
  DISCORD_VIP_BOB_CONTROL_CHANNEL_ID: CTRL_B,
  DISCORD_VIP_BOB_CHANNEL_ID: FLUX_B,
};
const withVips = () => ensureVipFeeds(base(), vipsFromEnv(ENV).vips).raw;

test('VIP : deux variables par VIP, nom lisible, plusieurs salons de flux possibles', () => {
  const { vips, problems } = vipsFromEnv({ ...ENV, DISCORD_VIP_X_CHANNEL_ID: 'salon-general', AUTRE: '1' });
  assert.deepEqual(
    vips.map((v) => [v.key, v.name, v.feedName, v.controlChannelId, v.channelIds]),
    [
      ['BOB', 'Bob', 'VIP Bob', CTRL_B, [FLUX_B]],
      ['CLIENT_1', 'Client 1', 'VIP Client 1', CTRL_A, [FLUX_A, FLUX_A2]],
    ],
  );
  assert.equal(problems.length, 1);
  assert.match(problems[0], /DISCORD_VIP_X_CHANNEL_ID/);
  assert.match(vipsFromEnv({ DISCORD_VIP_SEUL_CHANNEL_ID: FLUX_A }).problems.join(), /CONTROL_CHANNEL_ID manque/);
  assert.deepEqual(vipsFromEnv({}).vips, []);
});

test('VIP : son feed est créé une fois, dérivé du premier feed actif, et jamais écrasé ensuite', () => {
  const { raw, added } = ensureVipFeeds(base(), vipsFromEnv(ENV).vips);
  assert.deepEqual(added, ['VIP Bob', 'VIP Client 1']);
  assert.deepEqual(raw.feeds.at(-1), { name: 'VIP Client 1', source: 'Revente', mainChannel: false });
  assert.ok(!JSON.stringify(raw).includes(FLUX_A), 'aucun numéro de salon dans config.json');
  // Réglé ensuite par le VIP : un nouveau démarrage ne touche à rien.
  raw.feeds.at(-1).sizes = ['M'];
  const again = ensureVipFeeds(raw, vipsFromEnv(ENV).vips);
  assert.equal(again.raw, raw);
  assert.deepEqual(again.added, []);
  // Modèle au choix, et refus propre s'il n'y en a pas.
  assert.equal(vipTemplateName({ ...base(), vipTemplate: 'Flux' }), 'Flux');
  assert.equal(ensureVipFeeds({ ...base(), vipTemplate: 'Absent' }, vipsFromEnv(ENV).vips).added.length, 0);
  assert.match(ensureVipFeeds({ feeds: [] }, vipsFromEnv(ENV).vips).problem, /aucun feed/);
});

test('VIP : feed dérivé valide sans marques, salons pris dans l’environnement, aucune recherche en plus', () => {
  const raw = withVips();
  const config = parseConfig(raw, ENV);
  const vip = config.feeds.find((f) => f.name === 'VIP Client 1');
  assert.equal(vip.source, 'Revente');
  assert.deepEqual(vip.channelIds, [FLUX_A, FLUX_A2]);
  assert.deepEqual(vip.brands, []);
  assert.equal(buildSegments(config.feeds).length, buildSegments(parseConfig(base(), ENV).feeds).length);
  const derived = buildDerived(config.feeds);
  assert.deepEqual(derived.map((d) => d.feedName), ['VIP Bob', 'VIP Client 1']);
  assert.equal(derived[0].mainChannel, false);
  // Salons de réglages : l'ancien en premier (même mémoire qu'avant), puis un par VIP.
  assert.deepEqual(config.fluxPanels, [
    { feedName: 'Flux', channelId: CTRL_OLD, metaKey: 'fluxPanel' },
    { feedName: 'VIP Bob', channelId: CTRL_B, metaKey: 'fluxPanel:BOB' },
    { feedName: 'VIP Client 1', channelId: CTRL_A, metaKey: 'fluxPanel:CLIENT_1' },
  ]);
  // Sans variable VIP, la configuration d'avant reste identique.
  assert.deepEqual(parseConfig(base(), { DISCORD_FLUX_CONTROL_CHANNEL_ID: CTRL_OLD }).fluxPanels, [{ feedName: 'Flux', channelId: CTRL_OLD, metaKey: 'fluxPanel' }]);
});

test('VIP : sources invalides refusées, rythme prioritaire réservé aux flux existants', () => {
  const self = base();
  self.feeds.push({ name: 'Boucle', source: 'Boucle' });
  assert.throws(() => parseConfig(self, {}), ConfigError);
  const chain = withVips();
  chain.feeds.push({ name: 'Chaîne', source: 'VIP Bob' });
  assert.throws(() => parseConfig(chain, ENV), /reprend lui-même/);
  const own = withVips();
  own.feeds[own.feeds.length - 1] = { name: 'VIP Client 1', discount: 0, fast: true, brands: [{ name: 'Nike', id: 53 }], categories: [{ ids: [77] }] };
  const config = parseConfig(own, ENV);
  assert.equal(config.feeds.find((f) => f.name === 'VIP Client 1').fast, false);
  assert.match(config.problems.join(), /"fast" est ignoré/);
});

test('VIP : le filtre trie les cartes de la source (marques, tailles, prix, articles, remise, mots)', () => {
  const raw = withVips();
  Object.assign(raw.feeds.find((f) => f.name === 'VIP Bob'), {
    disabledBrands: ['adidas'],
    sizes: ['M', '42'],
    minPrice: 5,
    maxPrice: 40,
    minDiscount: 30,
    categories: [{ label: 'Sweat (Hommes)', ids: [264, 267] }],
    exclude: ['lot'],
  });
  const d = buildDerived(parseConfig(raw, ENV).feeds).find((x) => x.feedName === 'VIP Bob');
  const sweat = { catalogIds: [264, 267] };
  const tshirt = { catalogIds: [77, 584] };
  const ok = makeItem(1, 20, { size: 'M / 38', brand: 'Nike', title: 'Sweat Nike' });
  const info = { discount: 0.35 };
  assert.equal(derivedMatches(d, sweat, ok, info), true);
  assert.equal(derivedMatches(d, tshirt, ok, info), false, 'autre type d’article');
  assert.equal(derivedMatches(d, sweat, { ...ok, brand: 'adidas' }, info), false, 'marque décochée');
  assert.equal(derivedMatches(d, sweat, { ...ok, size: 'XL' }, info), false, 'taille');
  assert.equal(derivedMatches(d, sweat, { ...ok, price: 45 }, info), false, 'trop cher');
  assert.equal(derivedMatches(d, sweat, { ...ok, price: 3 }, info), false, 'trop bon marché');
  assert.equal(derivedMatches(d, sweat, ok, { discount: 0.25 }), false, 'remise trop faible');
  assert.equal(derivedMatches(d, sweat, ok, { discount: null }), false, 'remise inconnue');
  assert.equal(derivedMatches(d, sweat, { ...ok, title: 'Lot de sweats' }, info), false, 'mot exclu');
  // Réglages vides : tout ce que la source envoie passe.
  const open = buildDerived(parseConfig(withVips(), ENV).feeds)[0];
  assert.equal(derivedMatches(open, tshirt, { ...ok, size: '' }, { discount: null }), true);
});

test('panneau VIP : articles de la source, marques, remise ; dans les limites de Discord', () => {
  const raw = withVips();
  const ctx = { feedName: 'VIP Client 1', presets };
  const d = describeFlux(raw, 'VIP Client 1', presets);
  assert.equal(d.derived, true);
  assert.deepEqual(d.choices.map((c) => c.title), ['T-shirt (Hommes)', 'Sweat (Hommes)', 'Baskets (Hommes)']);
  assert.deepEqual(d.brands, ['Nike', 'Ralph Lauren', 'adidas']);
  assert.equal(d.sourceDiscount, 20);

  let { raw: r } = applyFluxAction(raw, { type: 'cats', values: [d.choices[1].name] }, ctx);
  assert.deepEqual(r.feeds.at(-1).categories, [{ label: 'Sweat (Hommes)', ids: [264, 267] }]);
  ({ raw: r } = applyFluxAction(r, { type: 'brands', values: ['nike', 'adidas'] }, ctx));
  assert.deepEqual(r.feeds.at(-1).disabledBrands, ['Ralph Lauren']);
  assert.throws(() => applyFluxAction(r, { type: 'brands', values: [] }, ctx), ControlError);
  ({ raw: r } = applyFluxAction(r, { type: 'discount', value: '40' }, ctx));
  assert.equal(r.feeds.at(-1).minDiscount, 40);
  assert.equal(parseConfig(r, ENV).feeds.at(-1).minDiscount, 0.4);
  ({ raw: r } = applyFluxAction(r, { type: 'sizes', values: ['M'] }, ctx));
  assert.deepEqual(r.feeds.slice(0, 2), base().feeds, 'les autres feeds ne bougent pas');
  assert.deepEqual(r.feeds[2], withVips().feeds[2], 'l’autre VIP ne bouge pas');

  const panel = buildFluxPanel(r, ctx);
  assert.equal(panel.components.length, 5);
  for (const row of panel.components) {
    for (const c of row.components) {
      if (c.type !== 3) continue;
      assert.ok(c.options.length >= 1 && c.options.length <= 25 && c.max_values <= c.options.length);
      assert.ok(c.options.every((o) => o.value.length <= 100 && o.label.length <= 100));
    }
  }
  const menu = (id) => panel.components.flatMap((row) => row.components).find((c) => c.custom_id === id);
  assert.deepEqual(menu(FLUX_IDS.discount).options.map((o) => o.value), ['0', '25', '30', '35', '40', '50', '60']);
  assert.equal(menu(FLUX_IDS.discount).options.find((o) => o.default).value, '40');
  assert.deepEqual(menu(FLUX_IDS.brands).options.filter((o) => o.default).map((o) => o.value), ['nike', 'adidas']);
  // Le flux complet d'avant garde exactement ses trois rangées et n'a pas de menu des marques.
  const old = buildFluxPanel(raw, { feedName: 'Flux', presets });
  assert.deepEqual(old.components.map((row) => row.components[0].custom_id), [FLUX_IDS.cats, FLUX_IDS.sizes, FLUX_IDS.price]);
  assert.throws(() => applyFluxAction(raw, { type: 'brands', values: ['nike'] }, { feedName: 'Flux', presets }), ControlError);
});

test('salons de réglages : chaque clic n’agit que sur le flux de son salon', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vinted-vip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'config.json'), JSON.stringify(withVips()), 'utf8');
  const calls = [];
  let nextId = 500;
  const api = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === 'GET') return [];
    return { id: String(nextId++) };
  };
  const store = { meta: { fluxPanel: { channelId: CTRL_OLD, mainId: '42' } }, setMeta(k, v) { this.meta[k] = v; } };
  const serial = serialQueue();
  const make = (p) => new FluxPanel({ api, channelId: p.channelId, feedName: p.feedName, metaKey: p.metaKey, root: dir, presets, store, serial, env: ENV });
  const panels = parseConfig(withVips(), ENV).fluxPanels.map(make);
  for (const p of panels) await p.publish();
  assert.deepEqual(store.meta.fluxPanel, { channelId: CTRL_OLD, mainId: '42' }, 'le message du flux d’avant est réutilisé');
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, 1);
  assert.deepEqual(Object.keys(store.meta).sort(), ['fluxPanel', 'fluxPanel:BOB', 'fluxPanel:CLIENT_1']);

  const config = async () => JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  const click = (channel, data) => ({ id: '9', token: 'tok', type: 3, channel_id: channel, member: { user: { username: 'membre' } }, data });
  calls.length = 0;
  await dispatchFlux(panels, click(CTRL_A, { custom_id: FLUX_IDS.sizes, values: ['L'] }));
  await dispatchFlux(panels, click(CTRL_OLD, { custom_id: FLUX_IDS.sizes, values: ['XS'] }));
  let c = await config();
  assert.deepEqual(c.feeds.find((f) => f.name === 'VIP Client 1').sizes, ['L']);
  assert.equal(c.feeds.find((f) => f.name === 'VIP Bob').sizes, undefined);
  assert.deepEqual(c.feeds.find((f) => f.name === 'Flux').sizes, ['XS']);
  assert.deepEqual(calls.map((x) => x.body.type), [7, 7]);

  // Ailleurs : un seul refus poli, en privé, et rien ne change.
  calls.length = 0;
  await dispatchFlux(panels, click('777777777777777777', { custom_id: FLUX_IDS.sizes, values: ['XXL'] }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.type, 4);
  assert.equal(calls[0].body.data.flags, 64);
  assert.deepEqual(await config(), c);
  assert.equal(dispatchFlux(panels, click(CTRL_A, { custom_id: 'vb:discount' })), undefined, 'les clics du salon principal ne sont pas pour ces panneaux');
});

test('aiguillage : les cartes d’un VIP vont dans ses salons, jamais dans le salon principal', () => {
  const config = parseConfig(withVips(), ENV);
  const made = [];
  const router = new Router(config, silentLog(), {
    makeSender: (dest) => {
      const s = { dest, queue: [], enqueue(e) { this.queue.push(e); }, flush: async () => true, stats: { sent: 0, dropped: 0 } };
      made.push(s);
      return s;
    },
  });
  const segments = buildSegments(config.feeds);
  const derived = buildDerived(config.feeds);
  router.setup(segments, derived);
  const vip = derived.find((d) => d.feedName === 'VIP Client 1');
  router.send(vip, { embed: {}, meta: { id: 1 } }, makeItem(1, 10));
  const hit = made.filter((s) => s.queue.length).map((s) => s.dest.url);
  assert.deepEqual(hit.sort(), [`https://discord.com/api/v10/channels/${FLUX_A}/messages`, `https://discord.com/api/v10/channels/${FLUX_A2}/messages`]);
  assert.equal(router.default.queue.length, 0);
});

// ───────────── la veille du flux d'avant ne ralentit pas quand on ajoute des VIP ─────────────

/** Requêtes reçues par le segment « Flux » (Nike + Under Armour) en `seconds` secondes de veille. */
async function fluxPolls(raw, env, seconds = 120) {
  const config = parseConfig(raw, env);
  const segments = buildSegments(config.feeds);
  const now = fakeClock();
  const client = new FakeVinted(now);
  client.referencePrices.set(53, Array(120).fill(10));
  client.referencePrices.set(88, Array(120).fill(50));
  client.referencePrices.set(14, Array(120).fill(30));
  const engine = new Engine({
    client,
    store: new SeenStore(null),
    frontier: new IdFrontier({ now }),
    log: silentLog(),
    now,
    settings: { requestIntervalMs: 1000, maxAgeSeconds: 180, cacheTtlSeconds: 120, probeEverySeconds: 15, referenceRefreshHours: 6, referencePages: 3, minSample: 30, notifyExistingOnStart: false },
    onListing: () => {},
  });
  engine.setSegments(segments);
  for (let i = 0; i < 30; i++) {
    await engine.tick();
    now.advance(1000);
  }
  const flux = segments.find((s) => s.feedName === 'Flux');
  const before = engine.rt.get(flux.key).polls;
  for (let i = 0; i < seconds; i++) {
    await engine.tick();
    now.advance(1000);
  }
  return { polls: engine.rt.get(flux.key).polls - before, segments: segments.length };
}

const vipEnv = (n) => {
  const env = { DISCORD_BOT_TOKEN: 'jeton', DISCORD_WEBHOOK_URL: ENV.DISCORD_WEBHOOK_URL, DISCORD_FLUX_CONTROL_CHANNEL_ID: CTRL_OLD };
  for (let i = 1; i <= n; i++) {
    env[`DISCORD_VIP_C${i}_CONTROL_CHANNEL_ID`] = String(800000000000000000n + BigInt(i));
    env[`DISCORD_VIP_C${i}_CHANNEL_ID`] = String(900000000000000000n + BigInt(i));
  }
  return env;
};

test('vitesse : le flux Nike + Under Armour est relu aussi souvent avec 0, 1, 5 ou 10 VIP', async () => {
  const reference = await fluxPolls(base(), vipEnv(0));
  assert.ok(reference.polls >= 55, `flux relu ${reference.polls} fois en 2 min (une requête sur deux)`);
  for (const n of [1, 5, 10]) {
    const env = vipEnv(n);
    const raw = ensureVipFeeds(base(), vipsFromEnv(env).vips).raw;
    const got = await fluxPolls(raw, env);
    assert.equal(got.segments, reference.segments, `${n} VIP : aucune recherche Vinted en plus`);
    assert.equal(got.polls, reference.polls, `${n} VIP : même fréquence pour le flux`);
  }
});

test('vitesse : même un VIP qui fait ses propres recherches ne prend pas le rythme prioritaire', async () => {
  const reference = await fluxPolls(base(), vipEnv(0));
  const env = vipEnv(10);
  const raw = ensureVipFeeds(base(), vipsFromEnv(env).vips).raw;
  // Les 10 VIP réglés à la main en flux complets, « fast » compris : 10 recherches de plus.
  raw.feeds = raw.feeds.map((f, i) => (f.source ? { name: f.name, discount: 0, fast: true, brands: [{ name: 'Nike', id: 53 }], categories: [{ ids: [1000 + i] }] } : f));
  const got = await fluxPolls(raw, env);
  assert.equal(got.segments, reference.segments + 10);
  assert.ok(got.polls >= reference.polls - 1, `flux relu ${got.polls} fois contre ${reference.polls} sans VIP`);
});
