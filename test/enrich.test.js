import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Enricher } from '../src/enrich.js';
import { VintedError } from '../src/vinted.js';

function fakeClient({ fail = null } = {}) {
  const calls = [];
  return {
    calls,
    async sellerProfile(id) {
      calls.push(['seller', id]);
      if (fail) throw fail;
      return { rating: 4.5, feedbackCount: 12, country: 'FR', city: '' };
    },
    async itemPhotos(uid, itemId) {
      calls.push(['photos', uid, itemId]);
      return [`https://img/${itemId}-1.jpg`, `https://img/${itemId}-2.jpg`];
    },
  };
}
const quick = { minGapMs: 0, sleepImpl: async () => {} };

test('détails : note et photos, note du vendeur gardée en mémoire', async () => {
  const client = fakeClient();
  const e = new Enricher({ client, ...quick });
  const a = await e.enrich({ id: 1, sellerId: 7 });
  assert.deepEqual(a.seller, { rating: 4.5, feedbackCount: 12, country: 'FR', city: '' });
  assert.equal(a.photos.length, 2);
  await e.enrich({ id: 2, sellerId: 7 });
  assert.deepEqual(client.calls.map((c) => c[0]), ['photos', 'seller', 'photos']); // un seul profil lu
  assert.equal(await e.enrich({ id: 3 }), null); // vendeur inconnu : rien à lire
});

test('détails : au premier refus de Vinted, plus aucune lecture pendant 30 min', async () => {
  let t = 1_000_000;
  const client = fakeClient({ fail: new VintedError('blocked', 'défi', { status: 403 }) });
  const e = new Enricher({ client, ...quick, now: () => t });
  const first = await e.enrich({ id: 1, sellerId: 7 });
  assert.equal(first.seller, null); // les photos sont passées, le profil a été refusé
  assert.equal(await e.enrich({ id: 2, sellerId: 8 }), null);
  assert.equal(client.calls.length, 2);
  assert.equal(e.minGapMs, 0); // 0 × 1,33 : en vrai 1,5 s devient 2 s
  t += 31 * 60_000;
  await e.enrich({ id: 3, sellerId: 9 });
  assert.equal(client.calls.length, 4);
});

test('détails : trop d\'annonces en attente, les suivantes partent sans détails', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const client = { profiles: 0, async sellerProfile() { this.profiles++; return { rating: 5, feedbackCount: 1, country: 'FR' }; }, async itemPhotos() { await gate; return ['https://img/1.jpg']; } };
  const e = new Enricher({ client, ...quick, maxWaiting: 3, sellerQueueLimit: 1 });
  const first = [e.enrich({ id: 1, sellerId: 1 }), e.enrich({ id: 2, sellerId: 2 }), e.enrich({ id: 3, sellerId: 3 })];
  assert.equal(await e.enrich({ id: 4, sellerId: 4 }), null); // file pleine : sans détails
  release();
  const done = await Promise.all(first);
  assert.ok(done.every((d) => d && d.photos.length === 1)); // toutes ont leurs photos
  assert.ok(client.profiles < 3); // la note est sautée tant que des cartes attendent
});

test('détails : une carte n\'attend jamais plus que le délai prévu', async () => {
  const client = { async sellerProfile() { return new Promise(() => {}); }, async itemPhotos() { return []; } };
  const e = new Enricher({ client, ...quick, timeoutMs: 30 });
  assert.equal(await e.enrich({ id: 1, sellerId: 1 }), null);
});
