import assert from 'node:assert/strict';
import { test } from 'node:test';
import { embedSize, entryEmbeds } from '../src/discord.js';
import { buildListingEmbed, buildPhotoEmbeds, buildSystemEmbed, flagOf, sampleListing, starsOf } from '../src/embed.js';
import { makeItem } from './helpers.js';

const seg = { feedName: 'Revente', label: 'Vêtements (Hommes)' };
const at = 1_800_000_000_000;
const fieldsOf = (e) => Object.fromEntries(e.fields.map((f) => [f.name, f.value]));

test('carte : vendeur en haut, puis publié, marque, taille, état et prix', () => {
  const item = makeItem(42, 12.5, { title: 'Sweat Nike gris', seller: 'bob_91', business: true, sellerUrl: 'https://www.vinted.fr/member/7' });
  const e = buildListingEmbed(seg, item, { reference: null, discount: null, sample: 0, detectedAt: at, postedAt: at - 45_000 });
  assert.equal(e.title, 'Sweat Nike gris');
  assert.equal(e.url, 'https://www.vinted.fr/items/42');
  assert.deepEqual(e.author, { name: 'bob_91 · pro', url: 'https://www.vinted.fr/member/7' });
  assert.equal(e.image.url, item.photoUrl);
  assert.equal(e.description, undefined);
  const f = fieldsOf(e);
  assert.equal(f['⏳ Publié'], `<t:${(at - 45_000) / 1000}:R>`);
  assert.equal(f['🏷️ Marque'], 'Nike');
  assert.equal(f['📏 Taille'], 'M');
  assert.equal(f['💎 État'], 'Très bon état');
  assert.equal(f['💰 Prix'], '**12,50 €** | ≈ 13,50 € (TTC)');
  assert.equal(e.footer.text, 'Revente');
});

test('carte du flux : drapeau, étoiles et nombre d\'avis, galerie de 4 photos au plus', () => {
  const item = makeItem(42, 9, { seller: 'portici', sellerUrl: 'https://www.vinted.fr/member/7' });
  const photos = ['https://img/1.jpg', 'https://img/2.jpg', 'https://img/3.jpg', 'https://img/4.jpg', 'https://img/5.jpg'];
  const extra = { photos, seller: { rating: 4.9, feedbackCount: 65, country: 'IT' } };
  const e = buildListingEmbed(seg, item, { reference: null, discount: null, sample: 0, detectedAt: at, postedAt: at }, extra);
  assert.equal(e.author.name, `${flagOf('IT')} portici · ★★★★★ 4,9/5 (65 avis)`);
  assert.equal(e.image.url, 'https://img/1.jpg');
  const more = buildPhotoEmbeds(item, extra);
  assert.deepEqual(more.map((x) => x.image.url), ['https://img/2.jpg', 'https://img/3.jpg', 'https://img/4.jpg']);
  assert.ok(more.every((x) => x.url === e.url)); // même lien : Discord en fait une galerie
  assert.equal(entryEmbeds({ embed: e, extraEmbeds: more }).length, 4);
  // Vendeur sans avis, et détails absents.
  const none = buildListingEmbed(seg, item, { reference: null, discount: null, sample: 0, detectedAt: at }, { photos: [], seller: { rating: null, feedbackCount: 0, country: '' } });
  assert.equal(none.author.name, 'portici · aucun avis');
  assert.deepEqual(buildPhotoEmbeds(item, null), []);
  assert.equal(starsOf(3.4), '★★★☆☆');
  assert.equal(flagOf('fr'), '\u{1F1EB}\u{1F1F7}');
  assert.equal(flagOf('???'), '');
});

test('carte avec prix moyen : la remise est affichée, y compris quand le prix est au-dessus', () => {
  const below = buildListingEmbed(seg, makeItem(1, 6), { reference: 10, discount: 0.4, sample: 288, detectedAt: at, postedAt: at });
  assert.match(below.description, /\*\*40 % sous le prix moyen\*\* \(10,00 €\)/);
  assert.match(below.footer.text, /prix moyen calculé sur 288 annonces/);
  const above = buildListingEmbed(seg, makeItem(1, 12), { reference: 10, discount: -0.2, sample: 288, detectedAt: at, postedAt: at });
  assert.match(above.description, /20 % au-dessus du prix moyen/);
});

test('carte : champs manquants, textes trop longs et heure dans le futur', () => {
  const item = makeItem(7, 3, { title: 'x'.repeat(400), size: '', condition: '', seller: '', brand: '', photoUrl: 'javascript:alert(1)', totalPrice: null });
  const e = buildListingEmbed(seg, item, { reference: null, discount: null, sample: 0, detectedAt: at, postedAt: at + 60_000 }, { photos: ['http://pas-https/x.jpg'] });
  assert.equal(e.title.length, 256);
  assert.equal(e.image, undefined);
  assert.equal(e.author, undefined);
  assert.deepEqual(e.fields.map((f) => f.name), ['⏳ Publié', '💰 Prix']);
  assert.equal(e.fields[0].value, `<t:${at / 1000}:R>`); // jamais « dans une minute »
  assert.ok(embedSize(e) < 6000);
});

test("une taille ou une marque ne peut pas injecter de mise en forme ni de mention dans les champs", () => {
  const item = makeItem(9, 5, { brand: '@everyone **x** <@&1>', size: '[lien](http://x)' });
  const f = fieldsOf(buildListingEmbed(seg, item, { reference: null, discount: null, sample: 0, detectedAt: at, postedAt: at }));
  assert.ok(!/(^|[^\\])[*\[<@]/.test(f['🏷️ Marque']));
  assert.ok(!/(^|[^\\])[\[(]/.test(f['📏 Taille']));
});

test('messages du bot et exemple de --test-discord', () => {
  assert.equal(buildSystemEmbed('blocked', 'pause').title, 'Veille Vinted en pause');
  assert.equal(buildSystemEmbed('inconnu', 'x').title, 'Test de connexion');
  const s = sampleListing(at);
  const e = buildListingEmbed(s.seg, s.item, s.info);
  assert.equal(e.image, undefined);
  assert.ok(e.fields.some((f) => f.name === '⏳ Publié'));
});
