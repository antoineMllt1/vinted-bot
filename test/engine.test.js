import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Engine } from '../src/engine.js';
import { IdFrontier } from '../src/frontier.js';
import { SeenStore } from '../src/store.js';
import { VintedError } from '../src/vinted.js';
import { FakeVinted, fakeClock, makeItem, silentLog } from './helpers.js';

const SETTINGS = {
  requestIntervalMs: 1000,
  maxAgeSeconds: 180,
  cacheTtlSeconds: 120,
  probeEverySeconds: 15,
  referenceRefreshHours: 6,
  referencePages: 3,
  minSample: 30,
  notifyExistingOnStart: false,
};

const segment = (over = {}) => ({
  key: 'seg-nike',
  feedName: 'Nike',
  label: 'T-shirt (Hommes)',
  brandIds: [53],
  brands: ['Nike'],
  catalogIds: [77],
  statusIds: [],
  discount: 0.2,
  postAll: false,
  reference: 'trimmed',
  minPrice: 0,
  maxPrice: 0,
  maxAgeSeconds: null,
  exclude: [],
  include: [],
  mention: '',
  webhookUrl: '',
  channelId: '',
  ...over,
});

function setup({ segments = [segment()], settings = {} } = {}) {
  const now = fakeClock();
  const client = new FakeVinted(now);
  client.referencePrices.set(53, Array(120).fill(10)); // prix moyen 10 € → seuil 8 €
  client.referencePrices.set(88, Array(120).fill(50)); // prix moyen 50 € → seuil 40 €
  const store = new SeenStore(null);
  const frontier = new IdFrontier({ now });
  const log = silentLog();
  const alerts = [];
  const system = [];
  const engine = new Engine({
    client,
    store,
    frontier,
    log,
    now,
    settings: { ...SETTINGS, ...settings },
    onListing: (seg, item, info) => alerts.push({ seg, item, info }),
    onSystem: (e) => system.push(e),
  });
  engine.setSegments(segments);
  /** Fait tourner la boucle pendant `seconds` secondes simulées, une requête par seconde au plus. */
  const run = async (seconds) => {
    const kinds = [];
    for (let i = 0; i < seconds; i++) {
      kinds.push((await engine.tick()).kind);
      now.advance(1000);
    }
    return kinds;
  };
  return { now, client, store, frontier, log, alerts, system, engine, run };
}

test('démarrage : sonde, prix moyen, puis veille sans notifier les annonces déjà en ligne', async () => {
  const t = setup();
  t.client.listings.set(53, [makeItem(t.client.frontierId() - 50, 5), makeItem(t.client.frontierId() - 80, 7)]);
  const kinds = await t.run(25);
  assert.equal(kinds[0], 'probe');
  assert.ok(kinds.includes('reference'));
  assert.ok(kinds.includes('poll'));
  assert.equal(t.alerts.length, 0);
  const p = t.engine.pricing(t.engine.rt.get('seg-nike'));
  assert.equal(p.reference, 10);
  assert.equal(p.cap, 8);
  assert.equal(t.store.get('seg-nike').primed, true);
});

test('une nouvelle annonce sous le seuil est notifiée une seule fois, avec sa remise', async () => {
  const t = setup();
  t.client.listings.set(53, []);
  await t.run(25);
  t.client.listings.get(53).unshift(makeItem(t.client.frontierId() - 100, 6));
  await t.run(10);
  assert.equal(t.alerts.length, 1);
  const { info, item } = t.alerts[0];
  assert.equal(item.price, 6);
  assert.equal(info.reference, 10);
  assert.ok(Math.abs(info.discount - 0.4) < 1e-9);
  assert.ok(info.ageSeconds < 20);
});

test("une vieille annonce qui remonte dans les résultats n'est pas notifiée", async () => {
  const t = setup();
  t.client.listings.set(53, []);
  await t.run(25);
  const tenMinutesOfIds = 600 * t.client.rate;
  t.client.listings.get(53).unshift(makeItem(t.client.frontierId() - tenMinutesOfIds, 3));
  await t.run(10);
  assert.equal(t.alerts.length, 0);
  assert.equal(t.engine.counters.tooOld, 1);
});

test('maxAgeSeconds du feed remplace le réglage général', async () => {
  const t = setup({ segments: [segment({ maxAgeSeconds: 3600 })] });
  t.client.listings.set(53, []);
  await t.run(25);
  t.client.listings.get(53).unshift(makeItem(t.client.frontierId() - 600 * t.client.rate, 3));
  await t.run(10);
  assert.equal(t.alerts.length, 1);
});

test('une annonce juste au-dessus du seuil (ramenée par une variante de requête) est écartée', async () => {
  const t = setup();
  t.client.listings.set(53, []);
  await t.run(25);
  t.client.listings.get(53).unshift(makeItem(t.client.frontierId() - 10, 8.05));
  t.client.listings.get(53).unshift(makeItem(t.client.frontierId() - 5, 8));
  await t.run(10);
  assert.deepEqual(
    t.alerts.map((a) => a.item.price),
    [8],
  );
});

test('mots exclus, mots requis et prix minimum', async () => {
  const t = setup({ segments: [segment({ exclude: ['lot'], include: ['tech'], minPrice: 2 })] });
  t.client.listings.set(53, []);
  await t.run(25);
  const top = t.client.frontierId();
  t.client.listings.get(53).unshift(
    makeItem(top - 1, 5, { title: 'LOT de t-shirts Tech' }),
    makeItem(top - 2, 5, { title: 'T-shirt basique' }),
    makeItem(top - 3, 1, { title: 'Tech fleece' }),
    makeItem(top - 4, 5, { title: 'Nike TECH Fleece' }),
  );
  await t.run(10);
  assert.deepEqual(
    t.alerts.map((a) => a.item.title),
    ['Nike TECH Fleece'],
  );
});

test('rotation : une même variante de requête ne revient jamais pendant la durée du cache', async () => {
  const t = setup();
  t.client.listings.set(53, []);
  await t.run(400);
  const polls = t.client.calls.filter((c) => c.brandIds && c.priceTo !== undefined);
  assert.ok(polls.length > 300);
  const lastUse = new Map();
  for (const call of polls) {
    const key = call.priceTo.toFixed(2);
    if (lastUse.has(key)) assert.ok(call.at - lastUse.get(key) > 125_000, `variante ${key} réutilisée trop tôt`);
    lastUse.set(key, call.at);
    assert.ok(call.priceTo >= 8 - 1e-9);
  }
  // Même règle pour les sondes.
  const probes = t.client.calls.filter((c) => !c.brandIds);
  const lastProbe = new Map();
  for (const call of probes.slice(4)) {
    if (lastProbe.has(call.priceTo)) assert.ok(call.at - lastProbe.get(call.priceTo) > 125_000);
    lastProbe.set(call.priceTo, call.at);
  }
});

test('cacheTtlSeconds à 0 : une seule variante, celle du seuil exact', async () => {
  const t = setup({ settings: { cacheTtlSeconds: 0 } });
  t.client.listings.set(53, []);
  await t.run(60);
  const caps = new Set(t.client.calls.filter((c) => c.brandIds && c.priceTo !== undefined).map((c) => c.priceTo.toFixed(2)));
  assert.deepEqual([...caps], ['8.00']);
});

test('deux segments sont interrogés à tour de rôle, avec chacun son seuil', async () => {
  const t = setup({ segments: [segment(), segment({ key: 'seg-rl', feedName: 'Ralph Lauren', brandIds: [88], brands: ['Ralph Lauren'] })] });
  t.client.listings.set(53, []);
  t.client.listings.set(88, []);
  await t.run(40);
  const top = t.client.frontierId();
  t.client.listings.get(53).unshift(makeItem(top - 1, 30)); // trop cher pour Nike (seuil 8 €)
  t.client.listings.get(88).unshift(makeItem(top - 2, 30, { brand: 'Ralph Lauren' })); // sous le seuil RL (40 €)
  await t.run(10);
  assert.deepEqual(
    t.alerts.map((a) => a.seg.feedName),
    ['Ralph Lauren'],
  );
  const polls = t.client.calls.filter((c) => c.brandIds && c.priceTo !== undefined).slice(-10);
  const nike = polls.filter((c) => c.brandIds[0] === 53).length;
  assert.ok(nike >= 4 && nike <= 6);
});

test('la même annonce vue par deux segments ne part qu’une fois', async () => {
  const t = setup({ segments: [segment(), segment({ key: 'seg-2', label: 'Sport (Hommes)', catalogIds: [584] })] });
  t.client.listings.set(53, []);
  await t.run(40);
  t.client.listings.get(53).unshift(makeItem(t.client.frontierId() - 1, 5));
  await t.run(10);
  assert.equal(t.alerts.length, 1);
});

test('filtre de marque ignoré par Vinted : la réponse est écartée', async () => {
  const t = setup();
  t.client.listings.set(53, []);
  await t.run(25);
  const top = t.client.frontierId();
  t.client.listings.set(53, Array.from({ length: 20 }, (_, i) => makeItem(top - i, 5, { brand: 'Zara' })));
  await t.run(10);
  assert.equal(t.alerts.length, 0);
  assert.ok(t.log.lines.some((l) => l.startsWith('warn') && l.includes('filtre semble ignoré')));
});

test('refus de Vinted : pause complète, alerte, puis reprise à cadence réduite', async () => {
  const t = setup();
  t.client.listings.set(53, []);
  await t.run(25);
  t.client.failNext = new VintedError('blocked', 'Vinted a refusé la requête (HTTP 403, page de défi)', { status: 403 });
  await t.run(1);
  assert.deepEqual(
    t.system.map((e) => e.type),
    ['blocked'],
  );
  const before = t.client.calls.length;
  const kinds = await t.run(300);
  assert.ok(kinds.every((k) => k === 'blocked'));
  assert.equal(t.client.calls.length, before); // aucune requête pendant la pause
  await t.run(320);
  assert.ok(t.client.calls.length > before);
  assert.deepEqual(
    t.system.map((e) => e.type),
    ['blocked', 'resumed'],
  );
  assert.equal(t.engine.intervalMs(), 2000);
});

test('requête refusée pour un segment : lui seul est mis en pause', async () => {
  const t = setup({ segments: [segment(), segment({ key: 'seg-rl', feedName: 'Ralph Lauren', brandIds: [88], brands: ['Ralph Lauren'] })] });
  t.client.listings.set(53, []);
  t.client.listings.set(88, []);
  await t.run(40);
  // La prochaine requête de veille échoue en 400.
  t.client.failNext = new VintedError('bad_request', 'HTTP 400 INVALID_REQUEST', { status: 400 });
  await t.run(1);
  const paused = [...t.engine.rt.values()].filter((rt) => rt.pausedUntil > t.now());
  assert.equal(paused.length <= 1, true);
  const before = t.client.calls.length;
  await t.run(20);
  assert.ok(t.client.calls.length > before + 10); // l'autre segment continue
});

test('erreur réseau : nouvelle tentative après un délai croissant, sans alerte de blocage', async () => {
  const t = setup();
  t.client.listings.set(53, []);
  await t.run(25);
  t.client.failNext = new VintedError('network', 'TimeoutError');
  const kinds = await t.run(4);
  assert.equal(kinds[1], 'backoff');
  assert.equal(t.system.length, 0);
  const kindsAfter = await t.run(5);
  assert.ok(kindsAfter.includes('poll') || kindsAfter.includes('probe'));
});

test('trop peu d’annonces pour un prix moyen : le segment reste inactif', async () => {
  const t = setup();
  t.client.referencePrices.set(53, Array(10).fill(10));
  t.client.listings.set(53, [makeItem(t.client.frontierId(), 1)]);
  const kinds = await t.run(40);
  assert.ok(!kinds.includes('poll'));
  assert.ok(t.log.lines.some((l) => l.startsWith('warn') && l.includes('seulement 10 annonce')));
});

test('le prix moyen est recalculé quand il est périmé', async () => {
  const t = setup({ settings: { referenceRefreshHours: 0.25 } });
  t.client.listings.set(53, []);
  await t.run(30);
  assert.equal(t.engine.pricing(t.engine.rt.get('seg-nike')).reference, 10);
  t.client.referencePrices.set(53, Array(120).fill(20));
  await t.run(16 * 60);
  assert.equal(t.engine.pricing(t.engine.rt.get('seg-nike')).reference, 20);
  assert.equal(t.engine.pricing(t.engine.rt.get('seg-nike')).cap, 16);
});

test('setSegments conserve l’état des segments inchangés et oublie les autres', async () => {
  const t = setup();
  t.client.listings.set(53, []);
  await t.run(25);
  const polls = t.engine.rt.get('seg-nike').polls;
  assert.ok(polls > 0);
  t.engine.setSegments([segment({ discount: 0.5 }), segment({ key: 'seg-new', catalogIds: [1] })]);
  assert.equal(t.engine.rt.get('seg-nike').polls, polls);
  assert.equal(t.engine.pricing(t.engine.rt.get('seg-nike')).cap, 5); // nouveau seuil appliqué tout de suite
  t.engine.setSegments([segment({ key: 'seg-new', catalogIds: [1] })]);
  assert.equal(t.store.searches.has('seg-nike'), false);
});

test('passer en « toutes les annonces » puis revenir à une remise garde les prix moyens déjà calculés', async () => {
  const t = setup();
  t.client.listings.set(53, []);
  await t.run(25);
  assert.ok(t.engine._ref('seg-nike'), 'le prix moyen est calculé');
  t.engine.setSegments([segment({ key: 'all', postAll: true, discount: 0, retainKeys: ['seg-nike'] })]);
  assert.ok(t.store.searches.has('seg-nike'), 'gardé pendant le mode « toutes les annonces »');
  t.engine.setSegments([segment()]);
  assert.equal(t.engine.pricing(t.engine.rt.get('seg-nike')).cap, 8, 'seuil disponible tout de suite, sans recalcul');
});

test('mode « tout poster » : aucune attente de prix moyen, tout ce qui est récent part, quel que soit le prix', async () => {
  const t = setup({ segments: [segment({ key: 'all', postAll: true, discount: 0, brandIds: [53, 88], brands: ['Nike', 'Ralph Lauren'] })] });
  t.client.referencePrices.clear();
  t.client.listings.set(53, [makeItem(t.client.frontierId() - 5, 999)]);
  const kinds = await t.run(20);
  assert.ok(!kinds.includes('reference'));
  assert.ok(kinds.includes('poll'));
  assert.equal(t.alerts.length, 0); // déjà en ligne au démarrage
  const top = t.client.frontierId();
  t.client.listings.get(53).unshift(makeItem(top - 1, 250), makeItem(top - 600 * t.client.rate, 5));
  await t.run(5);
  assert.deepEqual(
    t.alerts.map((a) => a.item.price),
    [250],
  );
  const { info } = t.alerts[0];
  assert.equal(info.reference, null);
  assert.equal(info.discount, null);
  assert.ok(Math.abs(info.postedAt - (info.detectedAt - info.ageSeconds * 1000)) <= 1);
  const polls = t.client.calls.filter((c) => c.brandIds && c.priceTo !== undefined);
  assert.deepEqual(polls[0].brandIds, [53, 88]);
  assert.ok(polls.every((c) => c.priceTo > 999_000));
  assert.ok(new Set(polls.map((c) => c.priceTo)).size === polls.length); // une variante différente à chaque requête
});

test('prix maximum du feed : il plafonne aussi bien le mode « tout poster » que le seuil calculé', async () => {
  const t = setup({ segments: [segment({ key: 'all', postAll: true, discount: 0, maxPrice: 50 }), segment({ maxPrice: 6 })] });
  t.client.listings.set(53, []);
  await t.run(40);
  const top = t.client.frontierId();
  t.client.listings.get(53).unshift(makeItem(top - 1, 60), makeItem(top - 2, 45), makeItem(top - 3, 7), makeItem(top - 4, 5));
  await t.run(10);
  assert.deepEqual(t.alerts.map((a) => a.item.price).sort((a, b) => a - b), [5, 7, 45]);
  assert.equal(t.engine.pricing(t.engine.rt.get('seg-nike')).cap, 6);
});

// ───────────── plusieurs marques dans une même recherche ─────────────

const grouped = (over = {}) =>
  segment({
    key: 'seg-groupe',
    feedName: 'Revente',
    brandIds: [53, 88, 99],
    brands: ['Nike', 'Ralph Lauren', 'Marque rare'],
    refs: [
      { key: 'ref-nike', brandId: 53, brand: 'Nike' },
      { key: 'ref-rl', brandId: 88, brand: 'Ralph Lauren' },
      { key: 'ref-rare', brandId: 99, brand: 'Marque rare' },
    ],
    ...over,
  });

test('plusieurs marques : une seule recherche, mais chaque annonce est jugée sur le prix moyen de sa marque', async () => {
  const t = setup({ segments: [grouped()] });
  t.client.referencePrices.set(99, Array(5).fill(20)); // trop peu d'annonces : pas de prix moyen
  for (const id of [53, 88, 99]) t.client.listings.set(id, []);
  await t.run(60);
  const p = t.engine.pricing(t.engine.rt.get('seg-groupe'));
  assert.equal(p.cap, 40); // plafond envoyé à Vinted = seuil le plus haut (Ralph Lauren)
  assert.deepEqual([...p.byBrand.keys()], ['nike', 'ralph lauren']);
  assert.equal(t.engine.summary().references, 3);
  assert.equal(t.engine.summary().referencesReady, 2);

  const top = t.client.frontierId();
  t.client.listings.get(53).unshift(makeItem(top - 1, 30)); // 30 € : cher pour du Nike (seuil 8 €)
  t.client.listings.get(53).unshift(makeItem(top - 2, 6)); // bonne affaire Nike
  t.client.listings.get(88).unshift(makeItem(top - 3, 30, { brand: 'Ralph Lauren' })); // bonne affaire RL (seuil 40 €)
  t.client.listings.get(99).unshift(makeItem(top - 4, 1, { brand: 'Marque rare' })); // pas de prix moyen connu
  await t.run(6);
  assert.deepEqual(
    t.alerts.map((a) => [a.item.brand, a.item.price, a.info.reference, a.info.cap, Math.round(a.info.discount * 100)]).sort(),
    [
      ['Nike', 6, 10, 8, 40],
      ['Ralph Lauren', 30, 50, 40, 40],
    ],
  );
  const polls = t.client.calls.filter((c) => c.priceTo !== undefined && c.brandIds?.length === 3);
  assert.ok(polls.length > 10);
  assert.ok(polls.every((c) => c.priceTo >= 40 && c.priceTo < 42));
  assert.ok(t.log.lines.some((l) => /pas de prix moyen pour la marque « Marque rare »/.test(l)));
});

test('plusieurs marques : la veille démarre dès la première marque prête, sans attendre les autres', async () => {
  const t = setup();
  t.client.referencePrices.set(88, Array(288).fill(50)); // trois pages à lire pour Ralph Lauren
  t.client.listings.set(53, []);
  t.client.listings.set(88, []);
  await t.run(20); // le rythme des annonces est mesuré : la veille peut tourner
  t.engine.setSegments([grouped({ brandIds: [53, 88], brands: ['Nike', 'Ralph Lauren'], refs: grouped().refs.slice(0, 2) })]);
  const kinds = await t.run(30);
  const firstPoll = kinds.indexOf('poll');
  const lastReference = kinds.lastIndexOf('reference');
  assert.ok(firstPoll > 0 && firstPoll < lastReference, `veille à ${firstPoll}, dernier prix moyen à ${lastReference}`);
  assert.equal(t.engine.summary().referencesReady, 2);
});

test('les prix moyens se calculent marque par marque : la première marque couvre toutes les catégories avant la suivante', async () => {
  const two = (key, catalogIds) =>
    grouped({
      key,
      catalogIds,
      brandIds: [53, 88],
      brands: ['Nike', 'Ralph Lauren'],
      refs: [
        { key: `${key}-nike`, brandId: 53, brand: 'Nike' },
        { key: `${key}-rl`, brandId: 88, brand: 'Ralph Lauren' },
      ],
    });
  const t = setup({ segments: [two('a', [77]), two('b', [1821])] });
  assert.deepEqual([...t.engine.units.keys()], ['a-nike', 'b-nike', 'a-rl', 'b-rl']);
});

test('feed prioritaire : relu au moins une requête sur deux, même avec d\'autres recherches en cours', async () => {
  const slow = Array.from({ length: 6 }, (_, i) => segment({ key: `slow${i}`, feedName: 'Revente', postAll: true, discount: 0, catalogIds: [100 + i] }));
  const fast = segment({ key: 'fast', feedName: 'Flux', postAll: true, discount: 0, fast: true, catalogIds: [], maxPrice: 30 });
  const t = setup({ segments: [...slow, fast] });
  t.client.listings.set(53, []);
  await t.run(30);
  const start = t.client.calls.length;
  await t.run(40);
  const polls = t.client.calls.slice(start).filter((c) => c.priceTo !== undefined && c.brandIds);
  const fastPolls = polls.filter((c) => c.catalogIds.length === 0);
  assert.ok(fastPolls.length >= 18, `flux prioritaire relu ${fastPolls.length} fois en 40 s`);
  assert.ok(polls.length - fastPolls.length >= 10, 'les autres recherches continuent');
  // Assez de variantes de prix pour ne jamais retomber sur une réponse en cache.
  assert.equal(new Set(fastPolls.map((c) => c.priceTo)).size, fastPolls.length);
  assert.ok(fastPolls.every((c) => c.priceTo >= 30 && c.priceTo < 40));
  assert.equal(t.engine.summary().fastSegments, 1);
});

test('une même annonce peut partir dans deux feeds différents, mais une seule fois par feed', async () => {
  const a = segment({ key: 'a', feedName: 'Revente', postAll: true, discount: 0 });
  const b = segment({ key: 'b', feedName: 'Flux', postAll: true, discount: 0, catalogIds: [] });
  const t = setup({ segments: [a, b] });
  t.client.listings.set(53, []);
  await t.run(20);
  t.client.listings.get(53).unshift(makeItem(t.client.frontierId() - 1, 12));
  await t.run(10);
  assert.deepEqual(t.alerts.map((x) => x.seg.feedName).sort(), ['Flux', 'Revente']);
});

test('tailles du feed : les annonces d\'une autre taille sont écartées', async () => {
  const t = setup({ segments: [segment({ key: 'f', postAll: true, discount: 0, sizes: ['S', 'M'] })] });
  t.client.listings.set(53, []);
  await t.run(20);
  const top = t.client.frontierId();
  t.client.listings.get(53).unshift(makeItem(top - 1, 10, { size: 'M / 38' }), makeItem(top - 2, 10, { size: 'XL' }), makeItem(top - 3, 10, { size: '' }));
  await t.run(5);
  assert.deepEqual(t.alerts.map((a) => a.item.size), ['M / 38']);
});
