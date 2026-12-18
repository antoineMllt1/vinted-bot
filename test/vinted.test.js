import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Session, decodeJwtPayload, extractAccessToken } from '../src/session.js';
import { VintedClient, VintedError, buildItemsQuery, normalizeItem } from '../src/vinted.js';
import { fakeClock, silentLog } from './helpers.js';

const jwt = (payload) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;

function response(status, { body = '', type = 'application/json', headers = {}, cookies = [] } = {}) {
  const h = new Headers({ 'content-type': type, ...headers });
  for (const c of cookies) h.append('set-cookie', c);
  return new Response(status === 204 || status === 304 ? null : body, { status, headers: h });
}

test('buildItemsQuery : filtres par identifiant au format attribute_ids, ordre stable', () => {
  const q = buildItemsQuery({ brandIds: [53], catalogIds: [584, 77, 77], statusIds: [6, 1], priceTo: 8.39 });
  assert.equal(
    q,
    'page=1&per_page=96&order=newest_first&price_to=8.39&currency=EUR&attribute_ids[catalog]=584,77&attribute_ids[brand]=53&attribute_ids[status]=6,1',
  );
});

test('buildItemsQuery : bornes, texte encodé, pas de devise sans prix', () => {
  assert.equal(buildItemsQuery({ perPage: 500, page: 0 }), 'page=1&per_page=96&order=newest_first');
  assert.equal(
    buildItemsQuery({ searchText: ' air max & co ', priceFrom: 5, priceTo: 20.1 + 0.02 }),
    'page=1&per_page=96&order=newest_first&search_text=air%20max%20%26%20co&price_from=5.00&price_to=20.12&currency=EUR',
  );
  assert.ok(!buildItemsQuery({ brandIds: ['x', -1, 0] }).includes('attribute_ids'));
});

test('normalizeItem : taille, état, marque et adresse complète', () => {
  const item = normalizeItem({
    id: 11252480237,
    title: 'Nike Pullover',
    url: '/items/11252480237-nike-pullover',
    price: { amount: '10.0', currency_code: 'EUR' },
    total_item_price: { amount: '11.2', currency_code: 'EUR' },
    item_box: { first_line: 'Nike', second_line: 'L · Bon état' },
    photo: { url: 'https://images1.vinted.net/a.webp' },
    user: { id: 42, login: 'bob', business: true },
    promoted: false,
    favourite_count: 3,
  });
  assert.deepEqual(item, {
    id: 11252480237,
    title: 'Nike Pullover',
    url: 'https://www.vinted.fr/items/11252480237-nike-pullover',
    price: 10,
    currency: 'EUR',
    totalPrice: 11.2,
    brand: 'Nike',
    size: 'L',
    condition: 'Bon état',
    photoUrl: 'https://images1.vinted.net/a.webp',
    seller: 'bob',
    sellerId: 42,
    sellerUrl: 'https://www.vinted.fr/member/42',
    business: true,
    promoted: false,
    favourites: 3,
  });
});

test('normalizeItem : sans marque ni taille, et entrées invalides', () => {
  const item = normalizeItem({ id: 5, title: 'Lot', item_box: { first_line: 'Lot', second_line: 'Satisfaisant' }, price: {} });
  assert.equal(item.brand, '');
  assert.equal(item.size, '');
  assert.equal(item.condition, 'Satisfaisant');
  assert.equal(item.price, null);
  assert.equal(normalizeItem({ id: 'abc' }), null);
  assert.equal(normalizeItem(null), null);
});

test('extractAccessToken garde la dernière valeur non vide ; decodeJwtPayload tolère les jetons illisibles', () => {
  assert.equal(
    extractAccessToken(['access_token_web=; Max-Age=0', 'refresh_token_web=r; Path=/', 'access_token_web=abc.def.ghi; Path=/; HttpOnly']),
    'abc.def.ghi',
  );
  assert.equal(extractAccessToken([]), '');
  assert.equal(decodeJwtPayload('pas-un-jeton'), null);
  assert.equal(decodeJwtPayload(jwt({ exp: 42 })).exp, 42);
});

function makeStack(handler, { tokenTtlMs = 24 * 3_600_000 } = {}) {
  const now = fakeClock();
  const calls = [];
  let minted = 0;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {} });
    if (String(url).startsWith('https://www.vinted.fr')) {
      minted++;
      const token = jwt({ exp: Math.floor((now() + tokenTtlMs) / 1000), n: minted });
      return response(200, { type: 'text/html', cookies: ['access_token_web=; Max-Age=0', `access_token_web=${token}; Path=/`] });
    }
    return handler(String(url), init, calls);
  };
  const log = silentLog();
  const session = new Session({ userAgent: 'test-agent/1.0', fetchImpl, now, log });
  const client = new VintedClient({ session, userAgent: 'test-agent/1.0', fetchImpl, now, log });
  return { now, calls, session, client, minted: () => minted };
}

test('session : un seul jeton demandé même pour des appels simultanés, envoyé en Bearer', async () => {
  const t = makeStack(() => response(200, { body: JSON.stringify({ items: [], pagination: { total_entries: 0 } }) }));
  await Promise.all([t.client.searchItems({}), t.client.searchItems({}), t.client.searchItems({})]);
  assert.equal(t.minted(), 1);
  const api = t.calls.filter((c) => c.url.startsWith('https://api.vinted.fr'));
  assert.equal(api.length, 3);
  assert.match(api[0].headers.Authorization, /^Bearer h\./);
  assert.equal(api[0].headers['User-Agent'], 'test-agent/1.0');
  assert.equal(api[0].headers.Locale, 'fr-FR');
  assert.equal(t.calls[0].method, 'HEAD');
});

test('session : le jeton est renouvelé avant son expiration, pas à chaque requête', async () => {
  const t = makeStack(() => response(200, { body: JSON.stringify({ items: [] }) }), { tokenTtlMs: 3 * 3_600_000 });
  await t.client.searchItems({});
  t.now.advance(60 * 60_000);
  await t.client.searchItems({});
  assert.equal(t.minted(), 1);
  t.now.advance(90 * 60_000); // il reste 30 min : on renouvelle
  await t.client.searchItems({});
  assert.equal(t.minted(), 2);
});

test('jeton refusé (401) : un nouveau jeton, une seule nouvelle tentative', async () => {
  let n = 0;
  const t = makeStack(() => (++n === 1 ? response(401, { body: '{"code":"UNAUTHORIZED"}' }) : response(200, { body: '{"items":[]}' })));
  const res = await t.client.searchItems({});
  assert.deepEqual(res.items, []);
  assert.equal(t.minted(), 2);
  n = -10; // désormais toujours 401
  const t2 = makeStack(() => response(401, { body: '{"code":"UNAUTHORIZED"}' }));
  await assert.rejects(t2.client.searchItems({}), (err) => err instanceof VintedError && err.kind === 'unauthorized');
  assert.equal(t2.calls.filter((c) => c.url.startsWith('https://api.')).length, 2);
});

test('classement des refus : défi, limite de débit, jeton manquant, requête invalide, panne', async () => {
  const kindOf = async (res) => {
    const t = makeStack(() => res());
    try {
      await t.client.searchItems({});
      return 'ok';
    } catch (err) {
      return `${err.kind}:${err.status}:${err.retryAfterMs}`;
    }
  };
  assert.equal(await kindOf(() => response(403, { type: 'text/html', body: '<html>', headers: { 'cf-mitigated': 'challenge' } })), 'blocked:403:0');
  assert.equal(await kindOf(() => response(429, { body: '{}', headers: { 'retry-after': '120' } })), 'blocked:429:120000');
  assert.equal(await kindOf(() => response(403, { body: '{"code":"FORBIDDEN"}' })), 'unauthorized:403:0');
  assert.equal(await kindOf(() => response(400, { body: '{"code":"INVALID_REQUEST"}' })), 'bad_request:400:0');
  assert.equal(await kindOf(() => response(503, { body: 'oops', type: 'text/plain' })), 'server:503:0');
  assert.equal(await kindOf(() => response(200, { body: '<html>', type: 'text/html' })), 'parse:200:0');
  assert.equal(await kindOf(() => response(200, { body: '{"nope":1}' })), 'parse:0:0');
});

test("la page d'accueil qui refuse la session est signalée comme un blocage", async () => {
  const now = fakeClock();
  const fetchImpl = async () => response(403, { type: 'text/html', headers: { 'cf-mitigated': 'challenge' } });
  const session = new Session({ userAgent: 'x', fetchImpl, now, log: silentLog() });
  const client = new VintedClient({ session, userAgent: 'x', fetchImpl, now });
  await assert.rejects(client.searchItems({}), (err) => err instanceof VintedError && err.kind === 'blocked');
});

test('searchBrands renvoie les marques proposées par Vinted', async () => {
  const t = makeStack((url) => {
    assert.ok(url.includes('/svc-filters/filters/search?filter_search_code=brand&filter_search_text=ralph%20lauren'));
    return response(200, { body: JSON.stringify({ options: [{ id: '88', title: 'Ralph Lauren' }, { id: 'x', title: 'bad' }] }) });
  });
  assert.deepEqual(await t.client.searchBrands(' ralph lauren '), [{ id: 88, title: 'Ralph Lauren' }]);
});
