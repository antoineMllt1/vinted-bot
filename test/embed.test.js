import assert from 'node:assert/strict';
import { test } from 'node:test';
import { embedSize } from '../src/discord.js';
import { buildListingEmbed, buildSystemEmbed, sampleListing } from '../src/embed.js';
import { makeItem } from './helpers.js';

const seg = { feedName: 'Revente', label: 'Vêtements (Hommes)' };
const at = 1_800_000_000_000;

test('carte « tout poster » : photo, prix, taille, état, vendeur et heure de mise en ligne', () => {
  const item = makeItem(42, 12.5, { title: 'Sweat Nike gris', seller: 'bob_91', business: true });
  const e = buildListingEmbed(seg, item, { reference: null, discount: null, sample: 0, detectedAt: at, postedAt: at - 45_000 });
  assert.equal(e.title, 'Sweat Nike gris');
  assert.equal(e.url, 'https://www.vinted.fr/items/42');
  assert.equal(e.author.name, 'Nike');
  assert.equal(e.image.url, item.photoUrl);
  assert.match(e.description, /^## 12,50 €\n13,50 € avec la protection acheteurs$/);
  const fields = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
  assert.equal(fields.Taille, 'M');
  assert.equal(fields['État'], 'Très bon état');
  assert.equal(fields['Mis en ligne'], `<t:${(at - 45_000) / 1000}:R>`);
  assert.equal(fields.Vendeur, 'bob\\_91 (pro)');
  assert.equal(e.footer.text, 'Revente');
  assert.ok(Number.isInteger(e.color));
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
  const e = buildListingEmbed(seg, item, { reference: null, discount: null, sample: 0, detectedAt: at, postedAt: at + 60_000 });
  assert.equal(e.title.length, 256);
  assert.equal(e.image, undefined);
  assert.equal(e.author, undefined);
  assert.deepEqual(e.fields.map((f) => f.name), ['Mis en ligne']);
  assert.equal(e.fields[0].value, `<t:${at / 1000}:R>`); // jamais « dans une minute »
  assert.ok(e.fields.every((f) => f.name && f.value));
  assert.ok(embedSize(e) < 6000);
});

test("un titre ou un vendeur ne peut pas injecter de mise en forme ni de mention dans les champs", () => {
  const item = makeItem(9, 5, { seller: '@everyone **x** <@&1>', size: '[lien](http://x)' });
  const e = buildListingEmbed(seg, item, { reference: null, discount: null, sample: 0, detectedAt: at, postedAt: at });
  const fields = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
  assert.ok(!/(^|[^\\])[*\[<@]/.test(fields.Vendeur));
  assert.ok(!/(^|[^\\])[\[(]/.test(fields.Taille));
});

test('messages du bot et exemple de --test-discord', () => {
  assert.equal(buildSystemEmbed('blocked', 'pause').title, 'Veille Vinted en pause');
  assert.equal(buildSystemEmbed('inconnu', 'x').title, 'Test de connexion');
  const s = sampleListing(at);
  const e = buildListingEmbed(s.seg, s.item, s.info);
  assert.equal(e.image, undefined);
  assert.ok(e.fields.some((f) => f.name === 'Mis en ligne'));
});
