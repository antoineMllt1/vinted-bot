import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NIGHT_WINDOWS, POWER_IDS, PowerPanel, VINTED_KEY, buildPowerPanel, nightOf, parisOffsetMinutes, parisTime, parsePowerServices } from '../src/power.js';
import { GQL, RAILWAY_API, RailwayClient, powerStateOf } from '../src/railway.js';
import { fakeClock, silentLog } from './helpers.js';

const SVC_A = '11111111-1111-4111-8111-111111111111';
const SVC_B = '22222222-2222-4222-8222-222222222222';
const SELF = '33333333-3333-4333-8333-333333333333';
const ENV = { POWER_SERVICES: `Retours en stock=${SVC_A}, Calendrier des sorties=${SVC_B}` };

/** Instant UTC d'une heure de Paris en hiver (UTC+1). */
const winter = (y, m, d, h, min = 0) => Date.UTC(y, m - 1, d, h - 1, min);

// ───────────────────────────── heure de Paris ─────────────────────────────

test('heure de Paris : changements d’heure de mars et d’octobre, sans dépendre de TZ', () => {
  // 29 mars 2026 : 02:00 → 03:00 à 01:00 UTC.
  assert.deepEqual(parisTime(Date.UTC(2026, 2, 29, 0, 59)).hour, 1);
  assert.equal(parisTime(Date.UTC(2026, 2, 29, 1, 0)).hour, 3);
  // 25 octobre 2026 : 03:00 → 02:00 à 01:00 UTC.
  assert.equal(parisTime(Date.UTC(2026, 9, 25, 0, 59)).hour, 2);
  assert.equal(parisTime(Date.UTC(2026, 9, 25, 1, 0)).hour, 2);
  assert.equal(parisOffsetMinutes(Date.UTC(2026, 6, 1)), 120);
  assert.equal(parisOffsetMinutes(Date.UTC(2026, 11, 31, 23, 30)), 60);
  assert.deepEqual(parisTime(Date.UTC(2026, 11, 31, 23, 30)), { year: 2027, month: 1, day: 1, hour: 0, minute: 30 });
  // Toutes les heures de 2026 et 2027, comparées à la base des fuseaux de Node.
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2028, 0, 1); t += 3_600_000) {
    const parts = Object.fromEntries(fmt.formatToParts(t).map((p) => [p.type, Number(p.value)]));
    const p = parisTime(t);
    assert.deepEqual([p.year, p.month, p.day, p.hour], [parts.year, parts.month, parts.day, parts.hour], new Date(t).toISOString());
  }
});

test('plages du mode nuit : dans la plage ou non, date du soir, nuit du changement d’heure', () => {
  assert.equal(nightOf(winter(2027, 1, 15, 0, 59), '1-8'), null);
  assert.equal(nightOf(winter(2027, 1, 15, 1, 0), '1-8'), '2027-01-15@1-8');
  assert.equal(nightOf(winter(2027, 1, 15, 7, 59), '1-8'), '2027-01-15@1-8');
  assert.equal(nightOf(winter(2027, 1, 15, 8, 0), '1-8'), null);
  // Plage à cheval sur minuit : la nuit porte la date du soir.
  assert.equal(nightOf(winter(2027, 1, 14, 23, 10), '23-7'), '2027-01-14@23-7');
  assert.equal(nightOf(winter(2027, 1, 15, 3, 0), '23-7'), '2027-01-14@23-7');
  assert.equal(nightOf(winter(2027, 1, 1, 2, 0), '23-7'), '2026-12-31@23-7');
  assert.equal(nightOf(winter(2027, 1, 15, 12, 0), '23-7'), null);
  assert.equal(nightOf(winter(2027, 1, 15, 3, 0), 'off'), null);
  // 29 mars 2026, 2 h–9 h : 02:00 n'existe pas, la nuit commence à 03:00 (01:00 UTC).
  assert.equal(nightOf(Date.UTC(2026, 2, 29, 0, 59), '2-9'), null);
  assert.equal(nightOf(Date.UTC(2026, 2, 29, 1, 0), '2-9'), '2026-03-29@2-9');
  assert.equal(nightOf(Date.UTC(2026, 2, 29, 6, 59), '2-9'), '2026-03-29@2-9'); // 08:59 heure d'été
  assert.equal(nightOf(Date.UTC(2026, 2, 29, 7, 0), '2-9'), null);
  // 25 octobre 2026 : 02:00–03:00 deux fois, une seule et même nuit.
  assert.equal(nightOf(Date.UTC(2026, 9, 25, 0, 30), '2-9'), '2026-10-25@2-9');
  assert.equal(nightOf(Date.UTC(2026, 9, 25, 1, 30), '2-9'), '2026-10-25@2-9');
  assert.equal(nightOf(Date.UTC(2026, 9, 25, 8, 0), '2-9'), null); // 09:00 heure d'hiver
  assert.ok(NIGHT_WINDOWS.some((w) => w.id === '0-8') && NIGHT_WINDOWS.some((w) => w.id === '2-9'));
});

// ───────────────────────────── variables et message ─────────────────────────────

test('POWER_SERVICES : lit « Nom=numéro », écarte les erreurs et le bot lui-même', () => {
  const { services, problems } = parsePowerServices({
    POWER_SERVICES: `Retours en stock=${SVC_A}, Calendrier des sorties = ${SVC_B},n'importe quoi, Moi=${SELF}, Retours en stock=${SVC_B.replace('2222-4', '2222-5')}`,
    RAILWAY_SERVICE_ID: SELF,
  });
  assert.deepEqual(
    services.map((s) => [s.key, s.name, s.serviceId]),
    [
      ['s-retours-en-stock', 'Retours en stock', SVC_A],
      ['s-calendrier-des-sorties', 'Calendrier des sorties', SVC_B],
      ['s-retours-en-stock-2', 'Retours en stock', '22222222-2222-5222-8222-222222222222'],
    ],
  );
  assert.equal(problems.length, 2);
  assert.match(problems.join('\n'), /forme Nom=numéro/);
  assert.match(problems.join('\n'), /ce bot lui-même/);
  assert.deepEqual(parsePowerServices({}).services, []);
});

test('états Railway : en marche, en cours, arrêté', () => {
  assert.equal(powerStateOf('SUCCESS'), 'on');
  assert.equal(powerStateOf('SLEEPING'), 'on');
  assert.equal(powerStateOf('BUILDING'), 'pending');
  assert.equal(powerStateOf('DEPLOYING'), 'pending');
  assert.equal(powerStateOf('REMOVED'), 'off');
  assert.equal(powerStateOf('CRASHED'), 'off');
  assert.equal(powerStateOf(null), 'off');
});

test('client Railway : construction en cours annulée puis déploiement actif arrêté ; erreurs HTTP lisibles', async () => {
  const rail = fakeRailway();
  rail.services.get(SVC_A).unshift({ id: 'dep-build', status: 'BUILDING' });
  rail.services.get(SVC_A).push({ id: 'dep-old', status: 'REMOVED' });
  const client = new RailwayClient({ token: 'jeton-projet', fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.query === GQL.cancel) return { ok: true, status: 200, text: async () => '{"data":{"deploymentCancel":true}}' };
    return rail.fetchImpl(url, init);
  } });
  assert.equal(await client.stop(SVC_A), 2);
  assert.deepEqual(rail.services.get(SVC_A).map((d) => d.status), ['BUILDING', 'REMOVED', 'REMOVED']);
  const http = (status) => new RailwayClient({ token: 'x', fetchImpl: async () => ({ ok: false, status, text: async () => 'oups' }) });
  await assert.rejects(http(401).context(), (err) => err.kind === 'auth' && /jeton de projet/.test(err.message));
  await assert.rejects(http(429).context(), (err) => err.kind === 'rate');
  await assert.rejects(new RailwayClient({ token: 'x', fetchImpl: async () => { throw new Error('délai dépassé'); } }).context(), (err) => err.kind === 'network' && /ne répond pas/.test(err.message));
});

test('le message respecte les limites de Discord, même avec dix bots', () => {
  const bots = [
    { key: VINTED_KEY, name: 'Vinted', kind: 'vinted', state: 'on' },
    ...Array.from({ length: 9 }, (_, i) => ({ key: `s-${i}`, name: `Bot au nom assez long numéro ${i}`, kind: 'railway', state: ['on', 'off', 'pending', 'error', 'nokey'][i % 5], status: 'BUILDING', error: 'x' })),
  ];
  const msg = buildPowerPanel({ bots, window: '1-8', nightBots: ['s-1'], night: { id: 'n', turnedOff: [VINTED_KEY] }, note: 'test' });
  assert.ok(msg.components.length <= 5);
  const ids = new Set();
  for (const row of msg.components) {
    assert.ok(row.components.length <= 5);
    for (const c of row.components) {
      assert.ok(c.custom_id.startsWith('pw:') && c.custom_id.length <= 100 && !ids.has(c.custom_id));
      ids.add(c.custom_id);
      if (c.type === 3) {
        assert.ok(c.options.length >= 1 && c.options.length <= 25 && c.max_values <= c.options.length);
        assert.ok(c.options.filter((o) => o.default).length <= c.max_values);
        assert.ok(c.options.every((o) => o.label.length <= 100));
      } else assert.ok(c.label.length <= 80);
    }
  }
  const button = (key) => msg.components.flatMap((r) => r.components).find((c) => c.custom_id === `${POWER_IDS.bot}${key}`);
  assert.deepEqual([button(VINTED_KEY).style, button(VINTED_KEY).label], [3, 'Vinted : Allumé']);
  assert.equal(button('s-1').style, 4);
  assert.match(button('s-1').label, /Éteint$/);
  assert.equal(button('s-4').disabled, true);
  assert.match(msg.embeds[0].fields[1].value, /de 1 h à 8 h/);
  assert.match(msg.embeds[0].fields[1].value, /Vinted éteint\(s\) par le mode nuit/);
  assert.equal(msg.embeds[0].footer.text, 'Dernier changement : test');
  const night = msg.components[0].components[0];
  assert.deepEqual(night.options.filter((o) => o.default).map((o) => o.value), ['1-8']);
});

// ───────────────────────────── le panneau face à un faux Discord et un faux Railway ─────────────────────────────

const BASE = {
  requestIntervalMs: 1000,
  feeds: [{ name: 'Revente', discount: 20, brands: [{ name: 'Nike', id: 53 }], categories: [{ label: 'T-shirt', ids: [77, 584] }] }],
};

/** Faux Railway : un service = une liste de déploiements, le plus récent en premier. */
function fakeRailway({ token = 'jeton-projet', known = [SVC_A, SVC_B] } = {}) {
  const services = new Map(known.map((id, i) => [id, [{ id: `dep-${i}-1`, status: 'SUCCESS' }]]));
  const calls = [];
  let n = 10;
  const ok = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify({ data }) });
  const fail = (message) => ({ ok: true, status: 200, text: async () => JSON.stringify({ errors: [{ message }] }) });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const v = body.variables ?? {};
    calls.push({ url, header: init.headers['Project-Access-Token'], query: body.query, variables: v });
    if (init.headers['Project-Access-Token'] !== token) return fail('Not Authorized');
    if (body.query === GQL.context) return ok({ projectToken: { projectId: 'proj', environmentId: 'env' } });
    const list = services.get(v.serviceId ?? v.input?.serviceId);
    if (body.query === GQL.instance) return ok({ serviceInstance: list ? { latestDeployment: list[0] ?? null } : null });
    if (body.query === GQL.deployments) return list ? ok({ deployments: { edges: list.slice(0, v.first).map((node) => ({ node })) } }) : fail('Service not found');
    if (body.query === GQL.stop) {
      for (const deps of services.values()) for (const d of deps) if (d.id === v.id) d.status = 'REMOVED';
      return ok({ deploymentStop: true });
    }
    if (body.query === GQL.redeployService) {
      if (!list) return fail('Service not found');
      list.unshift({ id: `dep-new-${n++}`, status: 'SUCCESS' }); // instantané ici ; quelques minutes en vrai
      return ok({ serviceInstanceRedeploy: true });
    }
    return fail(`requête inattendue : ${body.query}`);
  };
  const state = (id) => powerStateOf(services.get(id)?.[0]?.status);
  return { fetchImpl, calls, services, state };
}

async function setup(t, { env = ENV, token = 'jeton-projet', railwayToken = 'jeton-projet', noKey = false, store, dir: shared, clock, logChannelId = '' } = {}) {
  let dir = shared;
  if (!dir) {
    dir = await mkdtemp(join(tmpdir(), 'vinted-power-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'config.json'), JSON.stringify(BASE), 'utf8');
  }
  const rail = fakeRailway({ token });
  const discord = [];
  let nextId = 500;
  const api = async (method, path, body) => {
    discord.push({ method, path, body });
    if (method === 'GET') return [];
    return { id: String(nextId++) };
  };
  store ??= { meta: {}, setMeta(k, v) { this.meta[k] = v; } };
  const now = clock ?? fakeClock(winter(2027, 1, 14, 20, 0));
  let vintedChanges = 0;
  const { services } = parsePowerServices(env);
  const log = silentLog();
  const panel = new PowerPanel({
    api,
    channelId: '42',
    root: dir,
    store,
    log,
    services,
    railway: noKey ? null : new RailwayClient({ token: railwayToken, fetchImpl: rail.fetchImpl }),
    onVintedChange: async () => void vintedChanges++,
    logChannelId,
    env: {},
    now,
    followUpsMs: [],
  });
  t.after(() => panel.stop());
  const click = (custom_id, over = {}, values) => ({
    id: '9', token: 'tok', application_id: '7', type: 3, channel_id: '42',
    member: { permissions: '32', user: { global_name: 'Camille' } },
    data: { custom_id, ...(values ? { values } : {}) },
    ...over,
  });
  const config = async () => JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  const lastPanel = () => discord.filter((c) => c.method === 'PATCH' || (c.method === 'POST' && c.path === '/channels/42/messages')).at(-1)?.body;
  return { panel, rail, discord, store, now, click, config, lastPanel, dir, log, vintedChanges: () => vintedChanges };
}

const A = 's-retours-en-stock';
const B = 's-calendrier-des-sorties';

test('démarrage : lit l’état réel sur Railway, poste le message une fois puis le modifie', async (t) => {
  const { panel, rail, discord, store, lastPanel } = await setup(t);
  await panel.start();
  assert.ok(rail.calls.every((c) => c.url === RAILWAY_API && c.header === 'jeton-projet'));
  assert.equal(rail.calls[0].query, GQL.context);
  assert.deepEqual(discord.map((c) => `${c.method} ${c.path}`), ['GET /channels/42/messages?limit=50', 'POST /channels/42/messages']);
  assert.deepEqual(store.meta.powerPanel, { channelId: '42', mainId: '500' });
  assert.match(lastPanel().embeds[0].fields[0].value, /🟢 \*\*Retours en stock\*\* — allumé/);
  discord.length = 0;
  await panel.publish();
  assert.deepEqual(discord.map((c) => `${c.method} ${c.path}`), ['PATCH /channels/42/messages/500']);
});

test('bascule du bot Vinted : pause de toute la veille, puis reprise ; réponse immédiate à Discord', async (t) => {
  const { panel, discord, click, config, lastPanel, store, vintedChanges } = await setup(t);
  await panel.start();
  discord.length = 0;
  await panel.handle(click(`${POWER_IDS.bot}${VINTED_KEY}`));
  assert.equal(discord[0].path, '/interactions/9/tok/callback');
  assert.equal(discord[0].body.type, 6);
  assert.equal((await config()).paused, true);
  assert.equal(vintedChanges(), 1);
  assert.match(lastPanel().embeds[0].fields[0].value, /Vinted\*\* — éteint \(veille Vinted en pause/);
  assert.equal(store.meta.power.note, 'Vinted éteint — par Camille');
  assert.equal(lastPanel().embeds[0].footer.text, 'Dernier changement : Vinted éteint — par Camille');
  await panel.handle(click(`${POWER_IDS.bot}${VINTED_KEY}`));
  assert.equal((await config()).paused, undefined);
  assert.deepEqual((await config()).feeds, BASE.feeds);
  assert.equal(vintedChanges(), 2);
});

test('bascule d’un bot Railway : arrête son déploiement, puis le relance', async (t) => {
  const { panel, rail, click, lastPanel } = await setup(t);
  await panel.start();
  rail.calls.length = 0;
  await panel.handle(click(`${POWER_IDS.bot}${A}`));
  const stop = rail.calls.find((c) => c.query === GQL.stop);
  assert.deepEqual(stop.variables, { id: 'dep-0-1' });
  assert.equal(rail.state(SVC_A), 'off');
  assert.equal(rail.state(SVC_B), 'on');
  const btn = lastPanel().components.flatMap((r) => r.components).find((c) => c.custom_id === `${POWER_IDS.bot}${A}`);
  assert.deepEqual([btn.style, btn.label], [4, 'Retours en stock : Éteint']);
  rail.calls.length = 0;
  await panel.handle(click(`${POWER_IDS.bot}${A}`));
  assert.deepEqual(rail.calls.find((c) => c.query === GQL.redeployService).variables, { serviceId: SVC_A, environmentId: 'env' });
  assert.equal(rail.state(SVC_A), 'on');
  assert.match(lastPanel().embeds[0].fields[0].value, /Retours en stock\*\* — démarrage en cours/);
});

test('tout éteindre puis tout rallumer', async (t) => {
  const { panel, rail, click, config, store } = await setup(t);
  await panel.start();
  await panel.handle(click(POWER_IDS.allOff));
  assert.equal((await config()).paused, true);
  assert.deepEqual([rail.state(SVC_A), rail.state(SVC_B)], ['off', 'off']);
  assert.match(store.meta.power.note, /^tout éteint — par Camille$/);
  rail.calls.length = 0;
  await panel.handle(click(POWER_IDS.allOn));
  assert.equal((await config()).paused, undefined);
  assert.deepEqual([rail.state(SVC_A), rail.state(SVC_B)], ['on', 'on']);
  assert.equal(rail.calls.filter((c) => c.query === GQL.redeployService).length, 2);
  // Déjà tout allumé : aucun redéploiement inutile.
  rail.calls.length = 0;
  await panel.handle(click(POWER_IDS.allOn));
  assert.equal(rail.calls.filter((c) => c.query === GQL.redeployService).length, 0);
});

test('refuse les personnes sans droit de gestion et les autres salons ; un administrateur passe', async (t) => {
  const { panel, discord, click, config, rail } = await setup(t);
  await panel.start();
  discord.length = 0;
  rail.calls.length = 0;
  await panel.handle(click(POWER_IDS.allOff, { member: { permissions: '0', user: { username: 'x' } } }));
  await panel.handle(click(POWER_IDS.allOff, { member: { user: { username: 'y' } } }));
  await panel.handle(click(POWER_IDS.allOff, { channel_id: '43' }));
  assert.deepEqual(discord.map((c) => [c.body.type, c.body.data.flags]), [[4, 64], [4, 64], [4, 64]]);
  assert.match(discord[0].body.data.content, /administrateur/);
  assert.equal((await config()).paused, undefined);
  assert.equal(rail.calls.length, 0);
  await panel.handle(click(`${POWER_IDS.bot}${VINTED_KEY}`, { member: { permissions: '8', user: { username: 'admin' } } }));
  assert.equal((await config()).paused, true);
  // Les clics des autres panneaux ne sont pas pour lui.
  discord.length = 0;
  await panel.handle(click('vb:pause'));
  assert.equal(discord.length, 0);
});

test('sans clé Railway : le bot Vinted se pilote, les autres affichent « clé Railway manquante »', async (t) => {
  const { panel, click, config, lastPanel, discord } = await setup(t, { noKey: true });
  await panel.start();
  const msg = lastPanel();
  assert.match(msg.embeds[0].fields[0].value, /clé Railway manquante/);
  assert.ok(msg.embeds[0].fields.some((f) => f.name === 'Railway'));
  const btn = msg.components.flatMap((r) => r.components).find((c) => c.custom_id === `${POWER_IDS.bot}${A}`);
  assert.equal(btn.disabled, true);
  await panel.handle(click(POWER_IDS.allOff));
  assert.equal((await config()).paused, true);
  assert.equal(discord.filter((c) => c.path.startsWith('/webhooks/')).length, 0, 'pas d’erreur pour les bots sans clé');
  await panel.handle(click(`${POWER_IDS.bot}${A}`));
  assert.match(discord.at(-1).body.content, /clé Railway manquante/);
  assert.equal(discord.at(-1).body.flags, 64);
});

test('jeton refusé ou service introuvable : message clair dans le panneau et en privé', async (t) => {
  const bad = await setup(t, { railwayToken: 'mauvais' });
  await bad.panel.start();
  assert.match(bad.lastPanel().embeds[0].fields[0].value, /état inconnu : Railway refuse la clé RAILWAY_TOKEN/);
  await bad.panel.handle(bad.click(`${POWER_IDS.bot}${A}`));
  const follow = bad.discord.at(-1);
  assert.equal(follow.path, '/webhooks/7/tok');
  assert.match(follow.body.content, /Retours en stock : Railway refuse la clé/);

  const missing = await setup(t, { env: { POWER_SERVICES: `Fantôme=${SELF}` } });
  await missing.panel.start();
  assert.match(missing.lastPanel().embeds[0].fields[0].value, /Fantôme\*\* — état inconnu : service introuvable/);
  await missing.panel.handle(missing.click(`${POWER_IDS.bot}s-fantome`));
  assert.match(missing.discord.at(-1).body.content, /introuvable/);
});

// ───────────────────────────── mode nuit ─────────────────────────────

test('mode nuit : éteint à l’heure de début, rallume à l’heure de fin, écrit dans le salon journal', async (t) => {
  const { panel, rail, click, config, now, discord, store } = await setup(t, { logChannelId: '77' });
  await panel.start();
  await panel.handle(click(POWER_IDS.night, {}, ['1-8']));
  assert.equal(store.meta.power.window, '1-8');
  assert.equal((await config()).paused, undefined, 'à 20 h, rien ne change');
  now.advance(4.5 * 3_600_000); // 00:30
  await panel.tick();
  assert.equal((await config()).paused, undefined);
  now.advance(30 * 60_000); // 01:00
  await panel.tick();
  assert.equal((await config()).paused, true);
  assert.deepEqual([rail.state(SVC_A), rail.state(SVC_B)], ['off', 'off']);
  const journal = discord.filter((c) => c.path === '/channels/77/messages').map((c) => c.body.content);
  assert.deepEqual(journal, ['🌙 Mode nuit : Vinted, Retours en stock, Calendrier des sorties éteint(s).']);
  now.advance(3 * 3_600_000);
  await panel.tick(); // 04:00 : rien de plus
  assert.equal(discord.filter((c) => c.path === '/channels/77/messages').length, 1);
  now.advance(4 * 3_600_000); // 08:00
  await panel.tick();
  assert.equal((await config()).paused, undefined);
  assert.deepEqual([rail.state(SVC_A), rail.state(SVC_B)], ['on', 'on']);
  assert.equal(discord.filter((c) => c.path === '/channels/77/messages').at(-1).body.content, '☀️ Mode nuit terminé : Vinted, Retours en stock, Calendrier des sorties rallumé(s).');
  assert.equal(store.meta.power.night, null);
});

test('mode nuit : seulement les bots choisis, et sans salon journal le message va dans les logs', async (t) => {
  const { panel, rail, click, config, now, log } = await setup(t);
  await panel.start();
  await panel.handle(click(POWER_IDS.night, {}, ['0-8']));
  await panel.handle(click(POWER_IDS.nightBots, {}, [A]));
  now.advance(4 * 3_600_000); // minuit
  await panel.tick();
  assert.deepEqual([(await config()).paused, rail.state(SVC_A), rail.state(SVC_B)], [undefined, 'off', 'on']);
  assert.ok(log.lines.some((l) => l.includes('🌙 Mode nuit : Retours en stock éteint(s).')));
});

test('mode nuit : ne rallume pas ce qui a été éteint à la main, avant ou pendant la nuit', async (t) => {
  const { panel, rail, click, config, now } = await setup(t);
  await panel.start();
  await panel.handle(click(POWER_IDS.night, {}, ['1-8']));
  await panel.handle(click(`${POWER_IDS.bot}${B}`)); // éteint à la main la veille au soir
  now.advance(5 * 3_600_000); // 01:00
  await panel.tick();
  assert.deepEqual([(await config()).paused, rail.state(SVC_A), rail.state(SVC_B)], [true, 'off', 'off']);
  // 03:00 : rallumé à la main puis éteint à la main.
  now.advance(2 * 3_600_000);
  await panel.handle(click(`${POWER_IDS.bot}${A}`));
  await panel.handle(click(`${POWER_IDS.bot}${A}`));
  now.advance(5 * 3_600_000); // 08:00
  await panel.tick();
  assert.equal((await config()).paused, undefined, 'Vinted, éteint par le mode nuit, se rallume');
  assert.deepEqual([rail.state(SVC_A), rail.state(SVC_B)], ['off', 'off']);
});

test('mode nuit : redémarrage pendant la nuit, puis après sa fin (rattrapage)', async (t) => {
  const first = await setup(t);
  const { store, dir, now } = first;
  await first.panel.start();
  await first.panel.handle(first.click(POWER_IDS.night, {}, ['1-8']));
  now.advance(5 * 3_600_000); // 01:00
  await first.panel.tick();
  assert.equal((await first.config()).paused, true);
  first.panel.stop();

  // Redémarrage à 03:00 : rien n'est refait, rien n'est rallumé.
  now.advance(2 * 3_600_000);
  const second = await setup(t, { store, dir, clock: now });
  second.rail.services.get(SVC_A)[0].status = 'REMOVED';
  second.rail.services.get(SVC_B)[0].status = 'REMOVED';
  await second.panel.start();
  assert.equal(second.rail.calls.filter((c) => c.query === GQL.stop || c.query === GQL.redeployService).length, 0);
  assert.equal((await second.config()).paused, true);
  second.panel.stop();

  // Le bot était arrêté à 08:00 et revient à 09:30 : il rallume ce que le mode nuit avait éteint.
  now.advance(6.5 * 3_600_000);
  const third = await setup(t, { store, dir, clock: now });
  for (const id of [SVC_A, SVC_B]) third.rail.services.get(id)[0].status = 'REMOVED';
  await third.panel.start();
  assert.equal((await third.config()).paused, undefined);
  assert.deepEqual([third.rail.state(SVC_A), third.rail.state(SVC_B)], ['on', 'on']);
  assert.equal(store.meta.power.night, null);
});

test('mode nuit : un bot arrêté au début de la nuit éteint à son retour ; plage choisie en pleine nuit sans effet immédiat', async (t) => {
  const late = await setup(t);
  late.store.meta.power = { window: '1-8' };
  late.now.advance(6 * 3_600_000); // le bot démarre à 02:00, la nuit avait commencé à 01:00
  await late.panel.start();
  assert.equal((await late.config()).paused, true);

  const now = await setup(t);
  await now.panel.start();
  now.now.advance(6 * 3_600_000); // 02:00
  await now.panel.handle(now.click(POWER_IDS.night, {}, ['1-8']));
  assert.equal((await now.config()).paused, undefined);
  assert.match(now.store.meta.power.note, /effet la nuit prochaine/);
  now.now.advance(6 * 3_600_000); // 08:00
  await now.panel.tick();
  assert.equal(now.rail.calls.filter((c) => c.query === GQL.redeployService).length, 0);
  // Désactiver le mode nuit en pleine nuit rallume ce qu'il avait éteint.
  now.now.advance(17 * 3_600_000); // 01:00 le lendemain
  await now.panel.tick();
  assert.equal((await now.config()).paused, true);
  await now.panel.handle(now.click(POWER_IDS.night, {}, ['off']));
  assert.equal((await now.config()).paused, undefined);
  assert.deepEqual([now.rail.state(SVC_A), now.rail.state(SVC_B)], ['on', 'on']);
});
