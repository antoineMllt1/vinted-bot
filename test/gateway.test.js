import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Gateway } from '../src/gateway.js';

function harness() {
  const sockets = [];
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      this.listeners = {};
      sockets.push(this);
    }
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    }
    send(text) {
      this.sent.push(JSON.parse(text));
    }
    close(code) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.closedWith = code;
      this.listeners.close?.({ code });
    }
    receive(payload) {
      this.listeners.message({ data: JSON.stringify(payload) });
    }
  }
  const timers = [];
  const events = [];
  const logs = [];
  const gw = new Gateway({
    token: 'Bot secret',
    onDispatch: (t, d) => events.push([t, d]),
    WebSocketImpl: FakeSocket,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.cleared = true;
    },
    random: () => 0.5,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
  });
  const fire = () => {
    const timer = timers.filter((x) => !x.cleared).pop();
    timer.cleared = true;
    timer.fn();
  };
  return { gw, sockets, timers, events, logs, fire };
}

const READY = { op: 0, t: 'READY', s: 1, d: { session_id: 'abc', resume_gateway_url: 'wss://reprise.example', user: { username: 'Vinted Bot' }, application: { id: '7' } } };

test('s’identifie après Hello, bat au rythme demandé et transmet les clics', () => {
  const { gw, sockets, events, fire, timers } = harness();
  gw.start();
  const ws = sockets[0];
  assert.match(ws.url, /^wss:\/\/gateway\.discord\.gg\/\?v=10&encoding=json$/);
  ws.receive({ op: 10, d: { heartbeat_interval: 40_000 } });
  assert.equal(ws.sent[0].op, 2);
  assert.equal(ws.sent[0].d.token, 'secret');
  assert.equal(ws.sent[0].d.intents, 0);
  assert.equal(timers.at(-1).ms, 20_000);
  ws.receive(READY);
  fire();
  assert.deepEqual(ws.sent[1], { op: 1, d: 1 });
  assert.equal(timers.at(-1).ms, 40_000);
  ws.receive({ op: 11 });
  ws.receive({ op: 0, t: 'INTERACTION_CREATE', s: 2, d: { id: '9' } });
  assert.deepEqual(events.at(-1), ['INTERACTION_CREATE', { id: '9' }]);
  assert.equal(gw.applicationId, '7');
});

test('reprend la session après une coupure, sans se ré-identifier', () => {
  const { gw, sockets, fire } = harness();
  gw.start();
  sockets[0].receive({ op: 10, d: { heartbeat_interval: 40_000 } });
  sockets[0].receive(READY);
  sockets[0].close(1006);
  fire(); // délai de reconnexion écoulé
  assert.equal(sockets.length, 2);
  assert.match(sockets[1].url, /^wss:\/\/reprise\.example\/\?v=10/);
  sockets[1].receive({ op: 10, d: { heartbeat_interval: 40_000 } });
  assert.deepEqual(sockets[1].sent[0], { op: 6, d: { token: 'secret', session_id: 'abc', seq: 1 } });
});

test('sans réponse au battement, coupe et se reconnecte ; session invalide = nouvelle identification', () => {
  const { gw, sockets, fire } = harness();
  gw.start();
  const ws = sockets[0];
  ws.receive({ op: 10, d: { heartbeat_interval: 40_000 } });
  ws.receive(READY);
  fire(); // 1er battement, jamais acquitté
  fire(); // 2e : pas de réponse → fermeture
  assert.equal(ws.closedWith, 4000);
  fire();
  sockets[1].receive({ op: 10, d: { heartbeat_interval: 40_000 } });
  sockets[1].receive({ op: 9, d: false });
  fire();
  sockets[2].receive({ op: 10, d: { heartbeat_interval: 40_000 } });
  assert.equal(sockets[2].sent[0].op, 2);
  assert.match(sockets[2].url, /gateway\.discord\.gg/);
});

test('jeton refusé : abandonne avec un message clair, sans boucler', () => {
  const { gw, sockets, logs, timers } = harness();
  gw.start();
  sockets[0].receive({ op: 10, d: { heartbeat_interval: 40_000 } });
  sockets[0].close(4004);
  assert.equal(gw.dead, true);
  assert.equal(sockets.length, 1);
  assert.ok(timers.every((x) => x.cleared));
  assert.match(logs.at(-1), /DISCORD_BOT_TOKEN/);
  assert.ok(!logs.join(' ').includes('secret'));
});

test('stop() ferme sans reconnexion', () => {
  const { gw, sockets, timers } = harness();
  gw.start();
  sockets[0].receive({ op: 10, d: { heartbeat_interval: 40_000 } });
  gw.stop();
  assert.equal(sockets[0].closedWith, 1000);
  assert.equal(sockets.length, 1);
  assert.ok(timers.every((x) => x.cleared));
});
