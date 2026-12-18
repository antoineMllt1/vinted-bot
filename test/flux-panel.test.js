import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSegments, parseConfig, sizeMatches } from '../src/config.js';
import { ControlError } from '../src/control.js';
import { FLUX_IDS, SIZE_CHOICES, applyFluxAction, buildFluxPanel, describeFlux } from '../src/flux-panel.js';
import { loadPresets } from '../src/feeds.js';

const presets = await loadPresets(resolve(dirname(fileURLToPath(import.meta.url)), '../resources/presets.fr.json'));
const raw = () => ({
  feeds: [
    { name: 'Revente', discount: 20, brands: [{ name: 'Nike', id: 53 }], categories: [{ label: 'T-shirt', ids: [77] }], maxPrice: 28 },
    { name: 'Flux', discount: 0, maxPrice: 30, fast: true, brands: [{ name: 'Nike', id: 53 }, { name: 'Under Armour', id: 52035 }], sizes: ['XS', 'S', 'M', 'L'] },
  ],
});
const ctx = { feedName: 'Flux', presets };

test('panneau du flux : prix, tailles et articles du seul feed « Flux »', () => {
  let { raw: r, note } = applyFluxAction(raw(), { type: 'price', min: '', max: '25,5' }, ctx);
  assert.equal(r.feeds[1].maxPrice, 25.5);
  assert.equal(r.feeds[0].maxPrice, 28); // l'autre feed ne bouge pas
  assert.match(note, /25,50 €/);

  ({ raw: r } = applyFluxAction(r, { type: 'sizes', values: ['M', 'XS', '42', 'inconnue'] }, ctx));
  assert.deepEqual(r.feeds[1].sizes, ['XS', 'M', '42']);
  ({ raw: r, note } = applyFluxAction(r, { type: 'sizes', values: [] }, ctx));
  assert.equal(r.feeds[1].sizes, undefined);
  assert.equal(note, 'toutes les tailles');

  ({ raw: r, note } = applyFluxAction(r, { type: 'cats', values: ['chaussures', 'sweat'] }, ctx));
  assert.deepEqual(r.feeds[1].categories.map((c) => c.label).sort(), ['Chaussures', 'Sweat']);
  assert.equal(describeFlux(r, 'Flux', presets).selected.length, 2);
  ({ raw: r } = applyFluxAction(r, { type: 'cats', values: [] }, ctx));
  assert.equal(r.feeds[1].categories, undefined); // plus rien coché = tous les articles
  // Toujours une configuration valide, en mode « toutes les annonces » sans catégorie.
  assert.doesNotThrow(() => parseConfig(r));

  assert.throws(() => applyFluxAction(raw(), { type: 'price', min: '40', max: '30' }, ctx), ControlError);
  assert.throws(() => applyFluxAction(raw(), { type: 'sizes', values: [] }, { ...ctx, feedName: 'Absent' }), ControlError);
});

test('panneau du flux : menus dans les limites de Discord', () => {
  const panel = buildFluxPanel(raw(), { ...ctx, status: 'ok' });
  const [cats, sizes, buttons] = panel.components;
  assert.equal(cats.components[0].custom_id, FLUX_IDS.cats);
  assert.ok(cats.components[0].options.length <= 25 && cats.components[0].options.some((o) => o.value === 'chaussures'));
  assert.equal(sizes.components[0].options.length, SIZE_CHOICES.length);
  assert.ok(SIZE_CHOICES.length <= 25);
  assert.deepEqual(sizes.components[0].options.filter((o) => o.default).map((o) => o.value), ['XS', 'S', 'M', 'L']);
  assert.deepEqual(buttons.components.map((b) => b.custom_id), [FLUX_IDS.price, FLUX_IDS.refresh]);
  assert.match(JSON.stringify(panel.embeds[0].fields), /Tous/);
});

test('tailles du feed : transmises aux recherches ; demi-pointure comptée', () => {
  const [, flux] = buildSegments(parseConfig(raw()).feeds);
  assert.deepEqual(flux.sizes, ['XS', 'S', 'M', 'L']);
  assert.ok(sizeMatches('42,5', ['42']));
  assert.ok(!sizeMatches('43', ['42']));
});
