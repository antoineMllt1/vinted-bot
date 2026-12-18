import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ConfigError, parseConfig } from '../src/config.js';
import { IDS, applyAction, buildMainPanel, toAction } from '../src/control.js';
import { loadPresets } from '../src/feeds.js';
import { DelayedRelay, freeEntry, freeNotice, teaserText } from '../src/free.js';
import { Router } from '../src/router.js';
import { fakeClock, silentLog } from './helpers.js';

const presets = await loadPresets(resolve(dirname(fileURLToPath(import.meta.url)), '../resources/presets.fr.json'));
const MIN = 60_000;

const fakeSender = (dest = {}) => ({ dest, queue: [], sent: [], enqueue(e) { this.queue.push(e); this.sent.push(e); }, flush: async () => true, stats: { sent: 0, dropped: 0 } });
const card = (id, discount = 0.25) => ({
  entry: { embed: { title: `Annonce ${id}`, description: `**${Math.round(discount * 100)} % sous le prix moyen**` }, mention: '<@&111111111111111111>', meta: { id } },
  info: { discount },
});

function setup(over = {}) {
  const now = fakeClock();
  const sender = fakeSender();
  const times = [];
  const enqueue = sender.enqueue.bind(sender);
  sender.enqueue = (e) => {
    if (e.meta) times.push(now());
    enqueue(e);
  };
  sender.times = times;
  let busy = false;
  const relay = new DelayedRelay({ sender, delayMs: 5 * MIN, now, isBusy: () => busy, log: silentLog(), setTimer: () => null, clearTimer: () => {}, ...over });
  const push = (id, discount) => {
    const c = card(id, discount);
    relay.push(c.entry, c.info);
    return c;
  };
  /** Avance l'horloge seconde par seconde en faisant tourner la pompe. */
  const run = (ms) => {
    for (let t = 0; t < ms; t += 1000) {
      now.advance(1000);
      relay.pump();
      sender.queue.length = 0; // Discord a tout envoyé
    }
  };
  const cards = () => sender.sent.filter((e) => e.meta);
  const teasers = () => sender.sent.filter((e) => !e.meta);
  return { now, sender, relay, push, run, cards, teasers, setBusy: (b) => (busy = b) };
}

test('flux gratuit : la carte arrive après le retard, avec la mention, sans mention de rôle', () => {
  const t = setup();
  const original = t.push(1, 0.25);
  const before = structuredClone(original.entry);
  t.run(4 * MIN + 50_000);
  assert.equal(t.cards().length, 0, 'rien avant 5 min');
  t.run(15_000);
  assert.equal(t.cards().length, 1);
  const sent = t.cards()[0];
  assert.ok(sent.embed.description.startsWith(freeNotice(5 * MIN)));
  assert.match(sent.embed.description, /5 min de retard — les clients l'ont reçue en direct/);
  assert.match(sent.embed.description, /25 % sous le prix moyen/);
  assert.equal(sent.mention, undefined);
  assert.deepEqual(original.entry, before, 'la carte payante n\'est pas modifiée');
});

test('flux gratuit : 20 cartes par heure au plus, espacées, jamais les meilleures affaires', () => {
  const t = setup();
  // 240 cartes en une heure (une toutes les 15 s), remises de 21 % à 60 %.
  for (let i = 0; i < 240; i++) {
    t.push(i, 0.21 + (i % 40) / 100);
    t.run(15_000);
  }
  t.run(15 * MIN);
  const sent = t.cards();
  assert.ok(sent.length <= 20 + 5, `${sent.length} cartes en 75 min`); // 75 min à 20/h : 25 au plus
  assert.ok(sent.length >= 20, 'le quota est utilisé');
  const gaps = t.sender.times.slice(1).map((at, i) => at - t.sender.times[i]);
  assert.ok(gaps.every((g) => g >= 3 * MIN), 'une carte toutes les 3 min au plus (20 par heure)');
  const discounts = sent.map((e) => Number(/(\d+) %/.exec(e.embed.description.split('\n')[1])[1]));
  assert.ok(discounts.every((d) => d < 40), `aucune carte à −40 % ou plus : ${discounts.join(', ')}`);
  assert.ok(discounts.filter((d) => d >= 30).length > discounts.length / 2, 'de préférence les bonnes affaires correctes');
  assert.equal(t.relay.stats.reserved, 6 * 21, 'les cartes à −40 % et plus (21 sur 40) sont réservées aux clients');
});

test('flux gratuit : choisit la plus forte remise non réservée parmi les cartes dont le retard est écoulé', () => {
  const t = setup();
  t.push(1, 0.22);
  t.push(2, 0.35);
  t.push(3, 0.55); // réservée
  t.push(4, 0.3);
  t.run(5 * MIN);
  assert.deepEqual(t.cards().map((e) => e.meta.id), [2]);
  t.run(3 * MIN);
  assert.deepEqual(t.cards().map((e) => e.meta.id), [2, 4]);
});

test('flux gratuit : attend que les salons payants aient tout envoyé, et oublie les cartes trop vieilles', () => {
  const t = setup();
  t.push(1, 0.3);
  t.setBusy(true);
  t.run(6 * MIN);
  assert.equal(t.cards().length, 0, 'une carte payante en attente bloque le flux gratuit');
  t.setBusy(false);
  t.run(2000);
  assert.equal(t.cards().length, 1);
  // Une carte jamais choisie (voie occupée) est oubliée 10 min après son heure.
  t.push(2, 0.3);
  t.setBusy(true);
  t.run(16 * MIN);
  assert.equal(t.relay.pending.length, 0);
  assert.equal(t.relay.stats.expired, 1);
});

test('flux gratuit : sa propre file vers Discord ne se remplit pas', () => {
  const now = fakeClock();
  const sender = fakeSender();
  const relay = new DelayedRelay({ sender, delayMs: MIN, perHour: 3600, now, setTimer: () => null });
  for (let i = 0; i < 10; i++) relay.push(card(i).entry, card(i).info);
  now.advance(2 * MIN);
  for (let i = 0; i < 10; i++) {
    now.advance(1000);
    relay.pump();
  }
  assert.equal(sender.queue.length, 3, 'au plus 3 cartes en route tant que Discord ne les a pas prises');
});

test('teaser : chiffres réels de la période, texte d’appel facultatif, rien si aucune carte', () => {
  const t = setup({ callToAction: 'Pour tout recevoir en direct : voir le salon des abonnements.' });
  for (let i = 0; i < 30; i++) t.push(i, i < 6 ? 0.5 : 0.25);
  t.run(60 * MIN);
  const [teaser] = t.teasers();
  assert.ok(teaser, 'un message par heure');
  const text = teaser.embed.description;
  assert.match(text, /Cette dernière heure, les clients ont reçu \*\*30\*\* annonce\(s\) en direct, dont 6 à −40 % ou plus\./);
  assert.match(text, new RegExp(`Ici, tu en as vu ${t.cards().length}, avec 5 min de retard\\.`));
  assert.match(text, /voir le salon des abonnements/);
  t.run(60 * MIN);
  assert.equal(t.teasers().length, 1, 'heure sans carte : pas de message');
  const off = setup({ teaserEveryMs: 0 });
  off.push(1, 0.3);
  off.run(3 * 60 * MIN);
  assert.equal(off.teasers().length, 0);
  assert.match(teaserText({ periodMs: 120 * MIN, received: 1, top: 0, shown: 0, delayMs: 5 * MIN, reservePct: 0 }), /^Ces 2 dernières heures, les clients ont reçu \*\*1\*\* annonce\(s\) en direct\./);
});

test('freeEntry garde les photos et l’identifiant (pour ne jamais doubler une carte)', () => {
  const entry = { embed: { title: 'x' }, extraEmbeds: [{ url: 'u', image: { url: 'https://a' } }], meta: { id: 9 }, mention: '<@1>' };
  const out = freeEntry(entry, 10 * MIN);
  assert.equal(out.embed.description, freeNotice(10 * MIN));
  assert.deepEqual(out.extraEmbeds, entry.extraEmbeds);
  assert.notEqual(out.extraEmbeds, entry.extraEmbeds);
  assert.equal(out.meta.id, 9);
});

const baseRaw = () => ({ feeds: [{ name: 'Revente', discount: 20, brands: [{ name: 'Nike', id: 53 }], categories: [{ label: 'T-shirt', ids: [77] }] }] });

test('config : valeurs par défaut sûres du flux gratuit, valeurs absurdes refusées', () => {
  const c = parseConfig(baseRaw(), {});
  assert.deepEqual(c.free, { feed: '', delayMinutes: 5, perHour: 20, reserveDiscount: 0.4, teaserEveryMinutes: 60, teaserText: '', maxPending: 1000 });
  assert.equal(c.discord.freeChannelId, '');
  assert.equal(parseConfig(baseRaw(), { DISCORD_CHANNEL_FREE: ' 111111111111111111 ' }).discord.freeChannelId, '111111111111111111');
  const custom = parseConfig({ ...baseRaw(), free: { feed: 'Revente', delayMinutes: 10, perHour: 5, reserveDiscount: 0, teaserEveryMinutes: 0, teaserText: 'Abonne-toi' } }, {});
  assert.equal(custom.free.reserveDiscount, 0);
  assert.equal(custom.free.perHour, 5);
  assert.throws(() => parseConfig({ ...baseRaw(), free: { delayMinutes: 0 } }, {}), ConfigError);
  assert.throws(() => parseConfig({ ...baseRaw(), free: 'oui' }, {}), ConfigError);
  assert.throws(() => parseConfig({ ...baseRaw(), free: { reserveDiscount: 99 } }, {}), ConfigError);
});

test('salon de réglages : menu du retard seulement si le flux gratuit est actif', () => {
  const raw = baseRaw();
  const off = buildMainPanel(raw, { presets });
  assert.ok(!off.components.flatMap((r) => r.components).some((c) => c.custom_id === IDS.freeDelay));
  const on = buildMainPanel(raw, { presets, free: true });
  assert.equal(on.components.length, 5, 'Discord : 5 rangées au plus');
  const menu = on.components.at(-1).components[0];
  assert.equal(menu.custom_id, IDS.freeDelay);
  assert.deepEqual(menu.options.filter((o) => o.default).map((o) => o.value), ['5']);
  assert.match(JSON.stringify(on.embeds[0].fields), /5 min de retard, 20 carte\(s\)\/h/);

  const action = toAction({ data: { custom_id: IDS.freeDelay, values: ['15'] } });
  const { raw: next, note } = applyAction({ ...raw, free: { perHour: 8 } }, action, { presets });
  assert.deepEqual(next.free, { perHour: 8, delayMinutes: 15 });
  assert.match(note, /15 min/);
  assert.doesNotThrow(() => parseConfig(next, {}));
  assert.equal(buildMainPanel(next, { presets, free: true }).components.at(-1).components[0].options.find((o) => o.default).value, '15');
});

test('aiguillage : le flux gratuit a sa propre file, même s’il vise un salon payant', () => {
  const made = [];
  const config = parseConfig(baseRaw(), { DISCORD_BOT_TOKEN: 'jeton', DISCORD_CHANNEL_ID: '222222222222222222' });
  const router = new Router(config, silentLog(), { makeSender: (dest) => (made.push(fakeSender(dest)), made.at(-1)) });
  router.setup([{ key: 'a', feedName: 'Revente', channels: [] }]);
  const free = router.setupFree('222222222222222222');
  assert.notEqual(free, router.default, 'deux files distinctes');
  assert.equal(router.busy(), false);
  router.send({ key: 'a', feedName: 'Revente' }, { embed: {} });
  assert.equal(router.busy(), true, 'une carte payante en attente : le flux gratuit patiente');
  router.default.queue.length = 0;
  free.queue.push({});
  assert.equal(router.busy(), false, 'la file gratuite ne compte pas');
  const noBot = new Router(parseConfig(baseRaw(), { DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/abc' }), silentLog(), { makeSender: fakeSender });
  assert.throws(() => noBot.setupFree('222222222222222222'), /DISCORD_BOT_TOKEN/);
});
