import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Catalogs } from '../src/catalogs.js';
import { ConfigError, buildSegments, mergeSeedFeeds, parseConfig, parseDiscount, segmentKey, sizeMatches } from '../src/config.js';
import { loadPresets, matchBrand, parseSections, resolveCategories } from '../src/feeds.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const catalogs = await Catalogs.load(resolve(ROOT, 'resources', 'catalogs.fr.json'));
const presets = await loadPresets(resolve(ROOT, 'resources', 'presets.fr.json'));

const feed = (over = {}) => ({ brand: 'Nike', brandId: 53, categories: [[77, 584], { label: 'Joggings', ids: [1821] }], ...over });

test('parseDiscount accepte 20, "20%", "0,2" et refuse le reste', () => {
  assert.equal(parseDiscount(20), 0.2);
  assert.equal(parseDiscount('20%'), 0.2);
  assert.equal(parseDiscount('0,2'), 0.2);
  assert.equal(parseDiscount(undefined), 0.2);
  assert.throws(() => parseDiscount('beaucoup'), ConfigError);
  assert.throws(() => parseDiscount(99), ConfigError);
  assert.throws(() => parseDiscount(-5), ConfigError);
  assert.equal(parseDiscount(0), 0); // 0 = tout poster
});

test('parseConfig : valeurs par défaut et feed complet', () => {
  const c = parseConfig({ feeds: [feed({ discount: 30, statuses: [6, 1], exclude: [' Lot '], mention: '<@&1>' })] }, {});
  assert.equal(c.requestIntervalMs, 1000);
  assert.equal(c.maxAgeSeconds, 180);
  assert.equal(c.cacheTtlSeconds, 120);
  assert.equal(c.feeds.length, 1);
  const f = c.feeds[0];
  assert.equal(f.name, 'Nike');
  assert.equal(f.discount, 0.3);
  assert.deepEqual(f.categories, [
    { label: '', ids: [77, 584] },
    { label: 'Joggings', ids: [1821] },
  ]);
  assert.deepEqual(f.statusIds, [1, 6]);
  assert.deepEqual(f.exclude, ['lot']);
});

test('parseConfig : les secrets viennent de l’environnement, jamais de config.json', () => {
  const c = parseConfig(
    { feeds: [feed()], discord: { webhookUrl: 'https://exemple.invalid' } },
    { DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/abc', REQUEST_INTERVAL_MS: '500', LOG_LEVEL: 'debug' },
  );
  assert.equal(c.discord.webhookUrl, 'https://discord.com/api/webhooks/1/abc');
  assert.equal(c.requestIntervalMs, 500);
  assert.equal(c.logLevel, 'debug');
});

test('parseConfig refuse les configurations incohérentes avec un message clair', () => {
  const bad = (raw, re) => assert.throws(() => parseConfig(raw, {}), (err) => err instanceof ConfigError && re.test(err.message));
  bad([], /objet JSON/);
  bad({}, /"feeds"/);
  bad({ feeds: [{ categories: [1] }] }, /marque/);
  bad({ feeds: [feed({ brands: [] })] }, /au moins une marque/);
  bad({ feeds: [{ brands: [{ id: 'x' }], categories: [1] }] }, /identifiant de marque invalide/);
  bad({ feeds: [feed({ categories: [] })] }, /au moins une catégorie/);
  bad({ feeds: [feed({ categories: ['abc'] })] }, /identifiants numériques/);
  bad({ feeds: [feed({ statuses: [9] })] }, /état inconnu/);
  bad({ feeds: [feed({ reference: 'mode' })] }, /reference/);
  bad({ feeds: [feed(), feed()] }, /même nom/);
  bad({ feeds: [feed()], requestIntervalMs: 10 }, /requestIntervalMs/);
  bad({ feeds: [feed({ maxAgeSeconds: 1 })] }, /maxAgeSeconds/);
});

test('feeds désactivés et feeds sans identifiant de marque', () => {
  const c = parseConfig({ feeds: [feed({ enabled: false }), { name: 'RL', brand: 'Ralph Lauren', categories: [77] }] }, {});
  assert.deepEqual(c.disabled, ['Nike']);
  assert.deepEqual(c.feeds[0].brands, [{ name: 'Ralph Lauren', id: null }]);
  assert.equal(buildSegments(c.feeds).length, 0); // marque pas encore résolue
});

test('buildSegments : un segment par groupe de catégories, clé stable, doublons fusionnés', () => {
  const c = parseConfig({ feeds: [feed(), feed({ name: 'Nike bis', categories: [[584, 77]] })] }, {});
  const segs = buildSegments(c.feeds, { labelFor: (ids) => `cat ${ids.join('+')}` });
  assert.equal(segs.length, 2);
  assert.equal(segs[0].label, 'cat 77+584');
  assert.equal(segs[1].label, 'Joggings');
  assert.equal(segs[0].key, segmentKey({ brandIds: [53], catalogIds: [77, 584], statusIds: [] }));
  assert.notEqual(segs[0].key, segmentKey({ brandIds: [53], catalogIds: [77, 584], statusIds: [6] }));
  assert.deepEqual(segs[0].brandIds, [53]);
  assert.deepEqual(segs[0].brands, ['Nike']);
  assert.equal(segs[0].postAll, false);
  assert.equal(segs[0].discount, 0.2);
});

test('catalogue : chemins, recherche tolérante et sous-catégories', () => {
  assert.ok(catalogs.size > 2000);
  assert.equal(catalogs.pathOf(1821), 'Hommes > Vêtements > Pantalons > Jogging');
  assert.equal(catalogs.rootOf(1821).title, 'Hommes');
  assert.equal(catalogs.isAncestor(77, 1806), true);
  assert.equal(catalogs.isAncestor(1806, 77), false);
  assert.deepEqual(catalogs.topMost([77, 1806, 1807, 584]).sort(), [584, 77]);
  assert.deepEqual(
    catalogs.search('sac a dos', { sections: ['Hommes'] }).map((f) => f.id),
    [246],
  );
  const tshirts = catalogs.search('t-shirt').map((f) => f.path);
  assert.ok(tshirts.includes('Hommes > Vêtements > Hauts et t-shirts > T-shirts'));
  assert.ok(!tshirts.some((p) => /sweat-shirts$/.test(p))); // « t-shirt » ne doit pas attraper « sweat-shirts »
});

test('resolveCategories : raccourcis par rayon, fusion, identifiants et recherche libre', () => {
  const sections = parseSections('hommes,femmes');
  const r = resolveCategories('t-shirt, Jogging', { catalogs, presets, sections });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(
    r.groups.map((g) => [g.label, g.ids]),
    [
      ['T-shirt (Hommes)', [77, 584]],
      ['T-shirt (Femmes)', [221, 576]],
      ['Jogging (Hommes)', [583, 1821]],
      ['Jogging (Femmes)', [573]],
    ],
  );
  const merged = resolveCategories('hoodie', { catalogs, presets, sections, merge: true });
  assert.equal(merged.groups.length, 1);
  assert.equal(merged.groups[0].label, 'Sweat (Hommes, Femmes)');
  assert.equal(merged.groups[0].ids.length, 10);

  const ids = resolveCategories('1242, 77+584', { catalogs, presets, sections });
  assert.deepEqual(
    ids.groups.map((g) => g.ids),
    [[1242], [77, 584]],
  );
  const free = resolveCategories('sac a dos', { catalogs, presets, sections: ['hommes'] });
  assert.deepEqual(free.groups, [{ label: 'Sac a dos (Hommes)', ids: [246] }]);
});

test('resolveCategories signale ce qu’il ne comprend pas', () => {
  const sections = ['hommes'];
  const r = resolveCategories('zzzz, 99999999, polo', { catalogs, presets, sections: ['femmes'] });
  assert.equal(r.problems.length, 3);
  assert.match(r.problems[0], /Aucune catégorie trouvée pour « zzzz »/);
  assert.match(r.problems[1], /inconnu : 99999999/);
  assert.match(r.problems[2], /« polo » n'existe pas dans le rayon Femmes/);
  assert.equal(resolveCategories('', { catalogs, presets, sections }).problems.length, 1);
  assert.throws(() => parseSections('martiens'), /Rayon inconnu/);
  assert.deepEqual(parseSections('Homme, FEMMES'), ['hommes', 'femmes']);
});

test('tous les raccourcis pointent vers des catégories qui existent', () => {
  for (const preset of new Set(presets.byName.values())) {
    for (const section of ['hommes', 'femmes', 'enfants']) {
      for (const id of preset[section] ?? []) {
        assert.ok(catalogs.has(id), `${preset.name} → ${id}`);
        assert.equal(catalogs.rootOf(id).title.toLowerCase(), section, `${preset.name} → ${id}`);
      }
    }
  }
});

test('matchBrand exige le nom exact, sans tenir compte de la casse ni des accents', () => {
  const options = [{ id: 1, title: 'Nike Air' }, { id: 53, title: 'Nike' }, { id: 7, title: 'Hermès' }];
  assert.equal(matchBrand('nike', options).id, 53);
  assert.equal(matchBrand('HERMES', options).id, 7);
  assert.equal(matchBrand('Nik', options), null);
});

test('plusieurs marques avec une remise : une recherche par groupe de catégories, un prix moyen par marque', () => {
  const c = parseConfig(
    { feeds: [{ name: 'Revente', brands: [{ name: 'Nike', id: 53 }, { name: 'Ralph Lauren', id: 88 }, 'Marque inconnue'], categories: [[77], [1821]] }] },
    {},
  );
  const segs = buildSegments(c.feeds, { labelFor: (ids) => `cat ${ids.join('+')}` });
  assert.deepEqual(
    segs.map((s) => [s.feedName, s.label, s.brandIds, s.brands, s.catalogIds]),
    [
      ['Revente', 'cat 77', [53, 88], ['Nike', 'Ralph Lauren'], [77]],
      ['Revente', 'cat 1821', [53, 88], ['Nike', 'Ralph Lauren'], [1821]],
    ],
  );
  assert.deepEqual(segs[0].refs, [
    { key: segmentKey({ brandIds: [53], catalogIds: [77], statusIds: [] }), brandId: 53, brand: 'Nike' },
    { key: segmentKey({ brandIds: [88], catalogIds: [77], statusIds: [] }), brandId: 88, brand: 'Ralph Lauren' },
  ]);
  // Une seule marque : le prix moyen garde la même clé que la recherche (état conservé).
  const solo = buildSegments(parseConfig({ feeds: [{ brand: 'Nike', brandId: 53, categories: [[77]] }] }, {}).feeds);
  assert.equal(solo[0].refs[0].key, solo[0].key);
});

test('remise 0 (« tout poster ») : tout le feed tient dans une seule recherche', () => {
  const c = parseConfig(
    {
      feeds: [
        {
          name: 'Revente',
          discount: 0,
          maxPrice: 80,
          brands: [{ name: 'Ralph Lauren', id: 88 }, { name: 'Nike', id: 53 }, { name: 'Nike', id: 53 }],
          categories: [{ label: 'Vêtements (Hommes)', ids: [2050] }, { label: 'Chaussures (Hommes)', ids: [1231, 2050] }],
        },
      ],
    },
    {},
  );
  const segs = buildSegments(c.feeds);
  assert.equal(segs.length, 1);
  assert.deepEqual(segs[0].brandIds, [53, 88]);
  assert.deepEqual(segs[0].brands, ['Ralph Lauren', 'Nike']);
  assert.deepEqual(segs[0].catalogIds, [1231, 2050]);
  assert.equal(segs[0].postAll, true);
  assert.equal(segs[0].maxPrice, 80);
  assert.equal(segs[0].label, 'Vêtements (Hommes) + Chaussures (Hommes)');
});

test('toutes les annonces : la recherche unique garde la liste des prix moyens du mode remise', () => {
  const feed = (discount) => ({
    name: 'Revente',
    discount,
    brands: [{ name: 'Nike', id: 53 }, { name: 'Ralph Lauren', id: 88 }],
    categories: [{ label: 'T-shirt (Hommes)', ids: [77, 584] }, { label: 'Polo (Hommes)', ids: [5492] }],
  });
  const bargain = buildSegments(parseConfig({ feeds: [feed(20)] }, {}).feeds);
  const all = buildSegments(parseConfig({ feeds: [feed(0)] }, {}).feeds);
  const refKeys = bargain.flatMap((s) => s.refs.map((r) => r.key)).sort();
  assert.equal(all.length, 1);
  assert.equal(refKeys.length, 4);
  assert.deepEqual([...all[0].retainKeys].sort(), refKeys);
  assert.equal(bargain[0].retainKeys, undefined);
});

test('salons par marque : adresse lue dans .env ou dans config.json, transmise aux recherches', () => {
  const url = 'https://discord.com/api/webhooks/1/abc';
  const c = parseConfig(
    {
      feeds: [
        {
          name: 'Revente',
          brands: [{ name: 'Nike', id: 53 }, { name: 'Ralph Lauren', id: 88 }],
          categories: [[77]],
          channels: [
            { name: 'nike', brands: ['Nike'], webhookEnv: 'DISCORD_WEBHOOK_NIKE' },
            { brands: ['Ralph Lauren', 'Polo Ralph Lauren'], webhookUrl: url },
            { brands: ['Lacoste'], webhookEnv: 'ABSENTE' },
          ],
        },
      ],
    },
    { DISCORD_WEBHOOK_NIKE: `${url}1` },
  );
  const [seg] = buildSegments(c.feeds);
  assert.deepEqual(seg.channels, [
    { name: 'nike', brands: ['nike'], webhookEnv: 'DISCORD_WEBHOOK_NIKE', webhookUrl: `${url}1`, channelEnv: '', channelId: '' },
    { name: 'ralph lauren + polo ralph lauren', brands: ['ralph lauren', 'polo ralph lauren'], webhookEnv: '', webhookUrl: url, channelEnv: '', channelId: '' },
    { name: 'lacoste', brands: ['lacoste'], webhookEnv: 'ABSENTE', webhookUrl: '', channelEnv: '', channelId: '' },
  ]);
  assert.throws(() => parseConfig({ feeds: [{ brand: 'Nike', categories: [1], channels: [{ brands: [] }] }] }, {}), /au moins une marque/);
  assert.throws(() => parseConfig({ feeds: [{ brand: 'Nike', categories: [1], channels: [{ brands: ['Nike'], webhookEnv: 'pas bon' }] }] }, {}), /nom de variable invalide/);
});

test('flux complet : sans catégorie en mode « toutes les annonces », prioritaire, salon du bot lu dans .env', () => {
  const raw = {
    feeds: [
      {
        name: 'Flux',
        discount: 0,
        maxPrice: 30,
        fast: true,
        mainChannel: false,
        brands: [{ name: 'Nike', id: 53 }, { name: 'Under Armour', id: 52035 }],
        channels: [{ name: 'under-armour', brands: ['Under Armour'], channelEnv: 'SALON_UA' }],
      },
    ],
  };
  const c = parseConfig(raw, { SALON_UA: '123456789012345678' });
  const [seg] = buildSegments(c.feeds);
  assert.deepEqual(seg.catalogIds, []);
  assert.deepEqual(seg.brandIds, [53, 52035]);
  assert.equal(seg.label, 'toutes catégories');
  assert.equal(seg.postAll, true);
  assert.equal(seg.fast, true);
  assert.equal(seg.mainChannel, false);
  assert.equal(seg.maxPrice, 30);
  assert.equal(seg.channels[0].channelId, '123456789012345678');
  // Une remise sans catégorie n'a pas de sens : refusé clairement.
  assert.throws(() => parseConfig({ feeds: [{ ...raw.feeds[0], discount: 20 }] }), ConfigError);
  assert.throws(() => parseConfig({ feeds: [{ ...raw.feeds[0], channels: [{ brands: ['Nike'], channelEnv: 'pas bon' }] }] }), ConfigError);
});

test('réglages de départ : un nouveau feed arrive en ligne une seule fois, sans écraser les réglages', () => {
  const live = { requestIntervalMs: 1000, feeds: [{ name: 'Revente', maxPrice: 28 }] };
  const seed = { feeds: [{ name: 'Revente', maxPrice: 0 }, { name: 'Flux', discount: 0 }] };
  const first = mergeSeedFeeds(live, seed);
  assert.deepEqual(first.added, ['Flux']);
  assert.deepEqual(first.raw.feeds.map((f) => [f.name, f.maxPrice]), [['Revente', 28], ['Flux', undefined]]);
  assert.deepEqual(first.raw.seededFeeds, ['Revente', 'Flux']);
  // Déjà proposé : rien ne change, même si on l'a supprimé depuis.
  assert.equal(mergeSeedFeeds(first.raw, seed).raw, first.raw);
  const removed = { ...first.raw, feeds: first.raw.feeds.slice(0, 1) };
  assert.deepEqual(mergeSeedFeeds(removed, seed).added, []);
});

test('tailles par salon : XS, S, M, L acceptées sous toutes leurs formes, le reste écarté', () => {
  const sizes = ['XS', 'S', 'M', 'L'];
  for (const ok of ['M', 'M / 38 / 10', 's', 'XS / 34 / 6', 'S/M', 'L · 40']) assert.ok(sizeMatches(ok, sizes), ok);
  for (const no of ['XL', 'XXS', '42', '10 ans / 140 cm', 'Taille unique', '', undefined]) assert.ok(!sizeMatches(no, sizes), String(no));
  assert.ok(sizeMatches('', []));
  const c = parseConfig({ feeds: [{ name: 'Flux', discount: 0, brands: [{ name: 'Nike', id: 53 }], channels: [{ brands: ['Nike'], channelId: '123456789012345678', sizes: ['xs', 's'] }] }] });
  assert.deepEqual(c.feeds[0].channels[0].sizes, ['XS', 'S']);
});

test('réglages de départ : un feed marqué d\'une version plus haute remplace celui en ligne, une fois', () => {
  const live = { feeds: [{ name: 'Revente', maxPrice: 28 }, { name: 'Flux', maxPrice: 30 }], seededFeeds: ['Revente', 'Flux'] };
  const seed = { feeds: [{ name: 'Revente', maxPrice: 0 }, { name: 'Flux', maxPrice: 30, seedVersion: 2, channels: [{ brands: ['Nike'], sizes: ['S'] }] }] };
  const first = mergeSeedFeeds(live, seed);
  assert.deepEqual(first.replaced, ['Flux']);
  assert.equal(first.raw.feeds[0].maxPrice, 28); // le feed réglé depuis Discord n'est pas touché
  assert.deepEqual(first.raw.feeds[1].channels[0].sizes, ['S']);
  assert.equal(mergeSeedFeeds(first.raw, seed).raw, first.raw);
});

test('réglages de départ : un nouveau salon rejoint le feed en ligne sans toucher à ses réglages', () => {
  const live = { feeds: [{ name: 'Flux', maxPrice: 22, sizes: ['M'], seedVersion: 3, channels: [{ name: 'nike', brands: ['Nike'] }] }], seededFeeds: ['Flux'] };
  const seed = { feeds: [{ name: 'Flux', maxPrice: 30, seedVersion: 3, channels: [{ name: 'nike', brands: ['Nike'] }, { name: 'tout', brands: ['Nike', 'Under Armour'] }] }] };
  const first = mergeSeedFeeds(live, seed);
  assert.deepEqual(first.channelsAdded, ['Flux → tout']);
  assert.equal(first.raw.feeds[0].maxPrice, 22);
  assert.deepEqual(first.raw.feeds[0].sizes, ['M']);
  assert.deepEqual(first.raw.feeds[0].channels.map((c) => c.name), ['nike', 'tout']);
  assert.equal(mergeSeedFeeds(first.raw, seed).raw, first.raw);
});

test('réglages de départ : « dropChannels » sort un salon du feed en ligne, une seule fois, sans toucher au reste', () => {
  const live = {
    feeds: [{ name: 'Flux', maxPrice: 22, sizes: ['M'], seedVersion: 3, channels: [{ name: 'nike', brands: ['Nike'] }, { name: 'perso', brands: ['Nike'] }] }],
    seededFeeds: ['Flux'],
  };
  const seed = { feeds: [{ name: 'Flux', seedVersion: 3, dropChannels: ['Nike'], channels: [{ name: 'perso', brands: ['Nike'] }, { name: 'nike', brands: ['Nike'] }] }] };
  const first = mergeSeedFeeds(live, seed);
  assert.deepEqual(first.channelsDropped, ['Flux → nike']);
  assert.deepEqual(first.channelsAdded, [], 'un salon retiré ne revient pas par les salons du fichier de départ');
  assert.deepEqual(first.raw.feeds[0].channels.map((c) => c.name), ['perso']);
  assert.equal(first.raw.feeds[0].maxPrice, 22);
  assert.deepEqual(first.raw.feeds[0].sizes, ['M']);
  assert.equal(mergeSeedFeeds(first.raw, seed).raw, first.raw);
});
