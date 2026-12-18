import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSegments, parseConfig } from '../src/config.js';
import { ControlError, ControlPanel, IDS, applyAction, buildBrandPanel, buildMainPanel, buildModal, describe, presetChoices, toAction } from '../src/control.js';
import { loadPresets } from '../src/feeds.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const presets = await loadPresets(resolve(ROOT, 'resources', 'presets.fr.json'));
const ctx = { presets };

const base = () => ({
  requestIntervalMs: 1000,
  feeds: [
    { name: 'Ancien', enabled: false, brand: 'Nike', brandId: 53, categories: [[77, 584]] },
    {
      name: 'Revente',
      discount: 20,
      brands: [
        { name: 'Nike', id: 53 },
        { name: 'Ralph Lauren', id: 88 },
        { name: 'adidas', id: 14 },
      ],
      categories: [
        { label: 'T-shirt (Hommes)', ids: [77, 584] },
        { label: 'T-shirt (Femmes)', ids: [221, 576] },
        { label: 'Polo (Hommes)', ids: [5492] },
        { label: 'Sur mesure', ids: [999999] },
      ],
      channels: [{ name: 'nike', brands: ['Nike'], webhookEnv: 'DISCORD_WEBHOOK_NIKE' }],
    },
  ],
});
const feedOf = (raw) => raw.feeds[1];

test('le salon règle le premier feed actif et reconnaît ses types d’article', () => {
  const d = describe(base(), presets);
  assert.equal(d.index, 1);
  assert.equal(d.discount, 20);
  assert.deepEqual(d.selectedChoices, ['t-shirt', 'polo']);
  assert.equal(d.paused, false);
});

test('le menu des types d’article exclut les rayons entiers et tient dans un menu Discord', () => {
  const choices = presetChoices(presets);
  assert.ok(choices.length > 5 && choices.length <= 25);
  assert.ok(!choices.some((c) => ['vetements', 'chaussures', 'accessoires'].includes(c.name)));
  assert.ok(choices.every((c) => c.groups.every((g) => g.ids.length)));
});

test('remise : change le pourcentage, refuse une valeur absurde', () => {
  const { raw, note } = applyAction(base(), { type: 'discount', value: '40' }, ctx);
  assert.equal(feedOf(raw).discount, 40);
  assert.match(note, /40/);
  assert.throws(() => applyAction(base(), { type: 'discount', value: '99' }, ctx), ControlError);
  assert.equal(feedOf(applyAction(base(), { type: 'discount', value: '0' }, ctx).raw).discount, 0);
});

test('pause : bascule un réglage global sans toucher aux feeds', () => {
  const paused = applyAction(base(), { type: 'pause' }, ctx).raw;
  assert.equal(paused.paused, true);
  assert.deepEqual(paused.feeds, base().feeds);
  assert.equal(parseConfig(paused, {}).paused, true);
  assert.equal(applyAction(paused, { type: 'pause' }, ctx).raw.paused, undefined);
});

test('marques : décocher désactive sans supprimer, tout décocher est refusé', () => {
  const { raw } = applyAction(base(), { type: 'brands', chunk: 0, values: ['nike', 'adidas'] }, ctx);
  assert.deepEqual(feedOf(raw).disabledBrands, ['Ralph Lauren']);
  assert.equal(feedOf(raw).brands.length, 3);
  const segs = buildSegments(parseConfig(raw, {}).feeds);
  assert.deepEqual(segs[0].mutedBrands, ['ralph lauren']);
  const back = applyAction(raw, { type: 'brands', chunk: 0, values: ['nike', 'adidas', 'ralph lauren'] }, ctx).raw;
  assert.equal(feedOf(back).disabledBrands, undefined);
  assert.throws(() => applyAction(base(), { type: 'brands', chunk: 0, values: [] }, ctx), ControlError);
});

test('types d’article : ajoute, retire, garde les catégories faites à la main', () => {
  const { raw } = applyAction(base(), { type: 'cats', values: ['t-shirt', 'sweat'] }, ctx);
  const labels = feedOf(raw).categories.map((c) => c.label);
  assert.deepEqual(labels, ['Sur mesure', 'T-shirt (Hommes)', 'T-shirt (Femmes)', 'Sweat (Hommes)', 'Sweat (Femmes)']);
  assert.ok(buildSegments(parseConfig(raw, {}).feeds).length === 5);
  const only = { ...base() };
  only.feeds[1].categories = only.feeds[1].categories.slice(0, 3);
  assert.throws(() => applyAction(only, { type: 'cats', values: [] }, ctx), ControlError);
});

test('états : la sélection devient un filtre appliqué par le bot, tout cocher l’enlève', () => {
  const { raw } = applyAction(base(), { type: 'cond', values: ['1', '6'] }, ctx);
  assert.deepEqual(feedOf(raw).conditions, [6, 1]);
  const seg = buildSegments(parseConfig(raw, {}).feeds)[0];
  assert.deepEqual([...seg.conditions].sort(), ['neuf avec etiquette', 'neuf sans etiquette']);
  assert.deepEqual(seg.statusIds ?? [], []); // la requête Vinted, et donc le prix moyen, ne changent pas
  assert.equal(feedOf(applyAction(raw, { type: 'cond', values: [] }, ctx).raw).conditions, undefined);
  assert.equal(feedOf(applyAction(raw, { type: 'cond', values: ['6', '1', '2', '3', '4'] }, ctx).raw).conditions, undefined);
});

test('prix et mots : lit la saisie, refuse un minimum au-dessus du maximum', () => {
  const { raw } = applyAction(base(), { type: 'price', min: '5', max: '80,50 €' }, ctx);
  assert.equal(feedOf(raw).minPrice, 5);
  assert.equal(feedOf(raw).maxPrice, 80.5);
  assert.throws(() => applyAction(base(), { type: 'price', min: '90', max: '10' }, ctx), ControlError);
  assert.throws(() => applyAction(base(), { type: 'price', min: 'cher', max: '' }, ctx), ControlError);
  const cleared = applyAction(raw, { type: 'price', min: '', max: '' }, ctx).raw;
  assert.equal(feedOf(cleared).maxPrice, undefined);
  const words = applyAction(base(), { type: 'words', exclude: 'Enfant, lot ;  FAKE', include: '' }, ctx).raw;
  assert.deepEqual(feedOf(words).exclude, ['enfant', 'lot', 'fake']);
  assert.equal(feedOf(words).include, undefined);
});

test('ajout de marque : ajoute, réactive une marque coupée, refuse un doublon', () => {
  const { raw } = applyAction(base(), { type: 'addBrand', brand: { name: 'Lacoste', id: 304 } }, ctx);
  assert.deepEqual(feedOf(raw).brands.at(-1), { name: 'Lacoste', id: 304 });
  assert.throws(() => applyAction(raw, { type: 'addBrand', brand: { name: 'lacoste', id: 304 } }, ctx), ControlError);
  const muted = applyAction(base(), { type: 'brands', chunk: 0, values: ['nike'] }, ctx).raw;
  const back = applyAction(muted, { type: 'addBrand', brand: { name: 'adidas', id: 14 } }, ctx);
  assert.deepEqual(feedOf(back.raw).disabledBrands, ['Ralph Lauren']);
  assert.match(back.note, /réactivée/);
});

test('les messages respectent les limites de Discord et reflètent les réglages', () => {
  const raw = applyAction(base(), { type: 'cond', values: ['6'] }, ctx).raw;
  const main = buildMainPanel(raw, { presets, status: '3 alertes', note: 'test' });
  assert.ok(main.components.length <= 5);
  const ids = new Set();
  for (const row of main.components) {
    assert.ok(row.components.length <= 5);
    for (const c of row.components) {
      assert.ok(c.custom_id.length <= 100 && !ids.has(c.custom_id));
      ids.add(c.custom_id);
      if (c.type === 3) {
        assert.ok(c.options.length >= 1 && c.options.length <= 25);
        assert.ok(c.max_values <= c.options.length);
        assert.ok(c.options.filter((o) => o.default).length <= c.max_values);
        assert.ok(c.options.every((o) => o.label.length <= 100 && (o.description ?? '').length <= 100));
      } else assert.ok(c.label.length <= 80);
    }
  }
  const select = (id) => main.components.flatMap((r) => r.components).find((c) => c.custom_id === id);
  assert.deepEqual(select(IDS.discount).options.filter((o) => o.default).map((o) => o.value), ['20']);
  assert.equal(select(IDS.discount).options[0].value, '0', 'toutes les annonces : premier choix du menu');
  assert.match(select(IDS.discount).options[0].label, /Toutes les annonces/);
  const all = buildMainPanel(applyAction(raw, { type: 'discount', value: '0' }, ctx).raw, ctx);
  assert.match(all.embeds[0].fields[0].value, /Toutes/);
  assert.equal(all.components[0].components[0].options.filter((o) => o.default)[0].value, '0');
  assert.deepEqual(select(IDS.cats).options.filter((o) => o.default).map((o) => o.value), ['t-shirt', 'polo']);
  assert.deepEqual(select(IDS.cond).options.filter((o) => o.default).map((o) => o.value), ['6']);
  assert.match(main.embeds[0].description, /En marche/);
  assert.match(buildMainPanel({ ...raw, paused: true }, ctx).embeds[0].description, /En pause/);

  const many = base();
  many.feeds[1].brands = Array.from({ length: 30 }, (_, i) => ({ name: `Marque ${i}`, id: 1000 + i }));
  const brands = buildBrandPanel(many, ctx);
  assert.deepEqual(brands.components.map((r) => r.components[0].options.length), [25, 5]);
  const second = applyAction(many, { type: 'brands', chunk: 1, values: ['marque 25'] }, ctx).raw;
  assert.equal(feedOf(second).disabledBrands.length, 4);
  assert.equal(buildModal(IDS.price, raw, ctx).components.length, 2);
  assert.ok(buildModal(IDS.addBrand, raw, ctx).title.length <= 45);
});

test('toAction traduit les clics et les saisies', () => {
  assert.deepEqual(toAction({ data: { custom_id: IDS.discount, values: ['30'] } }), { type: 'discount', value: '30' });
  assert.deepEqual(toAction({ data: { custom_id: `${IDS.brands}1`, values: ['nike'] } }), { type: 'brands', chunk: 1, values: ['nike'] });
  const modal = { data: { custom_id: IDS.priceModal, components: [{ components: [{ custom_id: 'min', value: '3' }] }, { components: [{ custom_id: 'max', value: '' }] }] } };
  assert.deepEqual(toAction(modal), { type: 'price', min: '3', max: '' });
  assert.equal(toAction({ data: { custom_id: 'autre' } }), null);
});

// ───────────────────────────── ControlPanel face à un faux Discord ─────────────────────────────

class FakeGateway {
  constructor(opts) {
    this.opts = opts;
  }
  start() {
    this.started = true;
  }
  stop() {
    this.stopped = true;
  }
}

async function setup(t, { searchBrand } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'vinted-control-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'config.json'), JSON.stringify(base()), 'utf8');
  const calls = [];
  const history = [];
  let nextId = 100;
  const fetchImpl = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: url.replace('https://discord.com/api/v10', ''), body, auth: init.headers.Authorization });
    if (init.method === 'GET') return { ok: true, status: 200, text: async () => JSON.stringify(history) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: String(nextId++) }) };
  };
  const store = { meta: {}, setMeta(k, v) { this.meta[k] = v; } };
  let changes = 0;
  const panel = new ControlPanel({
    token: 'jeton-de-test',
    channelId: '42',
    root: dir,
    presets,
    store,
    searchBrand: searchBrand ?? (async (name) => ({ id: 304, title: name })),
    onChange: async () => void changes++,
    env: { DISCORD_WEBHOOK_NIKE: 'https://discord.com/api/webhooks/1/abc' },
    fetchImpl,
    GatewayImpl: FakeGateway,
  });
  const click = (data, over = {}) => ({
    id: '9', token: 'tok', application_id: '7', type: 3, channel_id: '42',
    member: { permissions: '32', user: { username: 'antoine' } }, data, ...over,
  });
  const config = async () => JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  return { panel, calls, store, click, config, history, changes: () => changes };
}

test('au démarrage : poste les deux messages une fois, puis les modifie', async (t) => {
  const { panel, calls, store } = await setup(t);
  await panel.start();
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['GET /channels/42/messages?limit=50', 'POST /channels/42/messages', 'POST /channels/42/messages']);
  assert.ok(calls.every((c) => c.auth === 'Bot jeton-de-test'));
  assert.deepEqual(store.meta.controlPanel, { channelId: '42', mainId: '100', brandsId: '101' });
  assert.equal(panel.gateway.started, true);
  calls.length = 0;
  await panel.publish();
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['PATCH /channels/42/messages/100', 'PATCH /channels/42/messages/101']);
});

test('un clic sur la remise écrit config.json, met le message à jour et recharge le bot', async (t) => {
  const { panel, calls, click, config, changes } = await setup(t);
  await panel.handle(click({ custom_id: IDS.discount, values: ['35'] }));
  assert.equal(feedOf(await config()).discount, 35);
  const cb = calls[0];
  assert.equal(cb.path, '/interactions/9/tok/callback');
  assert.equal(cb.auth, undefined); // le jeton du bot ne part pas sur cette adresse
  assert.equal(cb.body.type, 7);
  assert.match(cb.body.data.embeds[0].fields[0].value, /35/);
  assert.equal(changes(), 1);
});

test('refuse les personnes sans droit de gestion, et les autres salons', async (t) => {
  const { panel, calls, click, config } = await setup(t);
  await panel.handle(click({ custom_id: IDS.discount, values: ['35'] }, { member: { permissions: '0', user: { username: 'x' } } }));
  await panel.handle(click({ custom_id: IDS.discount, values: ['35'] }, { channel_id: '43' }));
  assert.equal(feedOf(await config()).discount, 20);
  assert.deepEqual(calls.map((c) => [c.body.type, c.body.data.flags]), [[4, 64], [4, 64]]);
});

test('un réglage refusé répond en privé sans rien écrire', async (t) => {
  const { panel, calls, click, config, changes } = await setup(t);
  await panel.handle(click({ custom_id: `${IDS.brands}0`, values: [] }));
  assert.equal(feedOf(await config()).disabledBrands, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.type, 4);
  assert.match(calls[0].body.data.content, /au moins une marque/);
  assert.equal(changes(), 0);
});

test('les boutons de saisie ouvrent une fenêtre, la saisie est appliquée', async (t) => {
  const { panel, calls, click, config } = await setup(t);
  await panel.handle(click({ custom_id: IDS.price }));
  assert.equal(calls[0].body.type, 9);
  assert.equal(calls[0].body.data.custom_id, IDS.priceModal);
  await panel.handle(click({ custom_id: IDS.priceModal, components: [{ components: [{ custom_id: 'min', value: '' }] }, { components: [{ custom_id: 'max', value: '60' }] }] }, { type: 5 }));
  assert.equal(feedOf(await config()).maxPrice, 60);
});

test('ajouter une marque : cherche sur Vinted, écrit, confirme en privé ; inconnue = message d’erreur', async (t) => {
  const { panel, calls, click, config } = await setup(t, {
    searchBrand: async (name) => {
      if (name === 'Inconnue') throw new Error('Marque « Inconnue » introuvable sur Vinted.');
      return { id: 304, title: 'Lacoste' };
    },
  });
  const modal = (name) => click({ custom_id: IDS.addBrandModal, components: [{ components: [{ custom_id: 'name', value: name }] }] }, { type: 5 });
  await panel.handle(modal('lacoste'));
  assert.deepEqual(feedOf(await config()).brands.at(-1), { name: 'Lacoste', id: 304 });
  assert.equal(calls[0].body.type, 6);
  const follow = calls.at(-1);
  assert.equal(follow.path, '/webhooks/7/tok');
  assert.match(follow.body.content, /Lacoste/);
  calls.length = 0;
  await panel.handle(modal('Inconnue'));
  assert.match(calls.at(-1).body.content, /introuvable/);
  assert.equal(feedOf(await config()).brands.length, 4);
});

test('mémoire vide : réutilise les messages de réglages déjà présents dans le salon', async (t) => {
  const { panel, calls, store, history } = await setup(t);
  history.push(
    { id: '900', author: { bot: false }, components: [{ components: [{ custom_id: IDS.discount }] }] },
    { id: '901', author: { bot: true }, components: [{ components: [{ custom_id: `${IDS.brands}0` }] }] },
    { id: '902', author: { bot: true }, components: [{ components: [{ custom_id: IDS.discount }] }] },
    { id: '903', author: { bot: true }, components: [] },
  );
  await panel.publish();
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['GET /channels/42/messages?limit=50', 'PATCH /channels/42/messages/902', 'PATCH /channels/42/messages/901']);
  assert.deepEqual(store.meta.controlPanel, { channelId: '42', mainId: '902', brandsId: '901' });
});
