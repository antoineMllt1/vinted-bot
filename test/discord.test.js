import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DiscordSender,
  allowedMentionsFor,
  clamp,
  embedSize,
  escapeMarkdown,
  resolveDestination,
} from '../src/discord.js';

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const WEBHOOK = 'https://discord.com/api/webhooks/123456789012345678/abc-DEF_123';

function response(status, { headers = {}, body = '' } = {}) {
  return new Response(status === 204 ? null : typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers,
  });
}

/** Faux fetch : rejoue une liste de réponses et enregistre les appels. */
function fakeFetch(script) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers, at: Date.now() });
    const step = script.length > 1 ? script.shift() : script[0];
    if (step instanceof Error) throw step;
    return typeof step === 'function' ? step() : step;
  };
  return { impl, calls };
}

const embed = (title) => ({ title, description: 'x' });

test('resolveDestination : webhook valide, variantes et rejets', () => {
  const d = resolveDestination({ webhookUrl: WEBHOOK });
  assert.equal(d.kind, 'webhook');
  assert.equal(d.url, 'https://discord.com/api/v10/webhooks/123456789012345678/abc-DEF_123?wait=true');
  assert.equal(
    resolveDestination({ webhookUrl: 'https://discordapp.com/api/webhooks/1/tok?wait=false', threadId: '99' }).url,
    'https://discord.com/api/v10/webhooks/1/tok?wait=true&thread_id=99',
  );
  assert.throws(() => resolveDestination({ webhookUrl: 'https://example.com/api/webhooks/1/tok' }));
  assert.throws(() => resolveDestination({ webhookUrl: 'https://discord.com.evil.io/api/webhooks/1/tok' }));
  assert.throws(() => resolveDestination({}));
});

test('resolveDestination : mode bot', () => {
  const d = resolveDestination({ botToken: 'Bot abc.def', channelId: '123456789012345678' });
  assert.equal(d.kind, 'bot');
  assert.equal(d.url, 'https://discord.com/api/v10/channels/123456789012345678/messages');
  assert.equal(d.headers.Authorization, 'Bot abc.def');
  assert.throws(() => resolveDestination({ botToken: 'x', channelId: 'general' }));
});

test('escapeMarkdown neutralise mentions et mise en forme', () => {
  assert.equal(escapeMarkdown('**gras** @everyone <@123>'), '\\*\\*gras\\*\\* \\@everyone \\<\\@123\\>');
  assert.equal(escapeMarkdown('[lien](http://x)'), '\\[lien\\]\\(http\\://x\\)');
  assert.equal(escapeMarkdown(null), '');
});

test('clamp et embedSize', () => {
  assert.equal(clamp('abcdef', 4), 'abc…');
  assert.equal(clamp('abc', 4), 'abc');
  assert.equal(
    embedSize({ title: 'ab', description: 'cde', footer: { text: 'f' }, author: { name: 'gh' }, fields: [{ name: 'i', value: 'jk' }] }),
    11,
  );
});

test('allowedMentionsFor ne laisse passer que ce qui est demandé', () => {
  assert.deepEqual(allowedMentionsFor([]), { parse: [], roles: [], users: [] });
  assert.deepEqual(allowedMentionsFor(['<@&42> <@7>', '<@!8>']), { parse: [], roles: ['42'], users: ['7', '8'] });
  assert.deepEqual(allowedMentionsFor(['@here']).parse, ['everyone']);
});

test('envoi immédiat d’une annonce, puis regroupement des suivantes', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { impl, calls } = fakeFetch([() => gate.then(() => response(200, { body: {} })), response(200, { body: {} })]);
  const delivered = [];
  const s = new DiscordSender(resolveDestination({ webhookUrl: WEBHOOK }), {
    log: silent,
    fetchImpl: impl,
    username: 'Vinted',
    onDelivered: (d) => delivered.push(d.entries.length),
  });
  s.enqueue({ embed: embed('a'), mention: '<@&5>' });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1, 'le premier part sans attendre');
  for (const t of ['b', 'c', 'd']) s.enqueue({ embed: embed(t) });
  release();
  assert.equal(await s.flush(2000), true);
  assert.deepEqual(delivered, [1, 3]);
  assert.equal(calls[0].body.content, '<@&5>');
  assert.deepEqual(calls[0].body.allowed_mentions.roles, ['5']);
  assert.equal(calls[0].body.username, 'Vinted');
  assert.equal(calls[1].body.embeds.length, 3);
  assert.equal(calls[1].body.content, undefined);
  assert.deepEqual(calls[1].body.allowed_mentions, { parse: [], roles: [], users: [] });
});

test('pas plus de 10 embeds ni de 6000 caractères par message', async () => {
  const { impl, calls } = fakeFetch([response(200, { body: {} })]);
  const s = new DiscordSender(resolveDestination({ webhookUrl: WEBHOOK }), { log: silent, fetchImpl: impl });
  s.draining = true; // on remplit la file avant de laisser partir
  for (let i = 0; i < 12; i++) s.enqueue({ embed: embed(`t${i}`) });
  s.enqueue({ embed: { title: 'gros', description: 'y'.repeat(3500) } });
  s.enqueue({ embed: { title: 'gros2', description: 'z'.repeat(3500) } });
  s.draining = false;
  s._drain();
  assert.equal(await s.flush(2000), true);
  assert.deepEqual(calls.map((c) => c.body.embeds.length), [10, 3, 1]);
});

test('429 : attend retry_after puis renvoie sans rien perdre', async () => {
  const { impl, calls } = fakeFetch([
    response(429, { body: { retry_after: 0.12, global: false }, headers: { 'content-type': 'application/json' } }),
    response(200, { body: {} }),
  ]);
  const s = new DiscordSender(resolveDestination({ webhookUrl: WEBHOOK }), { log: silent, fetchImpl: impl });
  s.enqueue({ embed: embed('a') });
  assert.equal(await s.flush(3000), true);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].at - calls[0].at >= 120, `attente respectée (${calls[1].at - calls[0].at} ms)`);
  assert.equal(s.stats.sent, 1);
  assert.equal(s.stats.rateLimited, 1);
});

test('en-têtes de débit : remaining=0 retarde l’envoi suivant', async () => {
  const { impl, calls } = fakeFetch([
    response(200, { body: {}, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '0.15' } }),
    response(200, { body: {} }),
  ]);
  const s = new DiscordSender(resolveDestination({ webhookUrl: WEBHOOK }), { log: silent, fetchImpl: impl });
  s.enqueue({ embed: embed('a') });
  await new Promise((r) => setTimeout(r, 20));
  s.enqueue({ embed: embed('b') });
  assert.equal(await s.flush(3000), true);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].at - calls[0].at >= 150, `fenêtre respectée (${calls[1].at - calls[0].at} ms)`);
});

test('erreur réseau puis 5xx : nouveaux essais avec recul', async () => {
  const { impl, calls } = fakeFetch([new TypeError('fetch failed'), response(502, { body: 'bad gateway' }), response(200, { body: {} })]);
  const s = new DiscordSender(resolveDestination({ webhookUrl: WEBHOOK }), { log: silent, fetchImpl: impl });
  s.enqueue({ embed: embed('a') });
  assert.equal(await s.flush(8000), true);
  assert.equal(calls.length, 3);
  assert.equal(s.stats.sent, 1);
  assert.equal(s.stats.dropped, 0);
});

test('400 sur un message groupé : renvoi un par un, seul le fautif est abandonné', async () => {
  const { impl, calls } = fakeFetch([response(200, { body: {} })]);
  const bad = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ body });
    return body.embeds.some((e) => e.title === 'mauvais')
      ? response(400, { body: { code: 50035, message: 'Invalid Form Body' } })
      : response(200, { body: {} });
  };
  void impl;
  const s = new DiscordSender(resolveDestination({ webhookUrl: WEBHOOK }), { log: silent, fetchImpl: bad });
  s.draining = true;
  for (const t of ['ok1', 'mauvais', 'ok2']) s.enqueue({ embed: embed(t) });
  s.draining = false;
  s._drain();
  assert.equal(await s.flush(3000), true);
  assert.deepEqual(calls.map((c) => c.body.embeds.map((e) => e.title).join(',')), ['ok1,mauvais,ok2', 'ok1', 'mauvais', 'ok2']);
  assert.equal(s.stats.sent, 2);
  assert.equal(s.stats.dropped, 1);
});

test('404 (webhook supprimé) : pas de boucle de nouveaux essais', async () => {
  const { impl, calls } = fakeFetch([response(404, { body: { code: 10015, message: 'Unknown Webhook' } })]);
  const errors = [];
  const s = new DiscordSender(resolveDestination({ webhookUrl: WEBHOOK }), {
    log: { ...silent, error: (m) => errors.push(m) },
    fetchImpl: impl,
  });
  s.draining = true;
  s.enqueue({ embed: embed('a') });
  s.enqueue({ embed: { title: 'b', description: 'q'.repeat(5990) } });
  s.draining = false;
  s._drain();
  assert.equal(await s.flush(2000), true);
  assert.equal(calls.length, 1);
  assert.equal(s.stats.dropped, 2);
  assert.match(errors[0], /10015/);
  assert.ok(!errors[0].includes('abc-DEF_123'), 'le jeton du webhook ne doit pas apparaître dans les journaux');
});

test('DiscordSender : une annonce déjà passée par ce salon n\'est pas renvoyée', async () => {
  const { impl, calls } = fakeFetch([response(200, { body: { id: '1' } })]);
  const sender = new DiscordSender(resolveDestination({ webhookUrl: WEBHOOK }), { log: silent, fetchImpl: impl });
  sender.enqueue({ embed: embed('a'), meta: { id: 1 } });
  sender.enqueue({ embed: embed('a bis'), meta: { id: 1 } });
  sender.enqueue({ embed: embed('b'), meta: { id: 2 } });
  await sender.flush(2000);
  const titles = calls.flatMap((c) => c.body.embeds.map((e) => e.title));
  assert.deepEqual(titles, ['a', 'b']);
  assert.equal(sender.stats.duplicates, 1);
});
