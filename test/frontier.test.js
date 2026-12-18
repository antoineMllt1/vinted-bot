import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IdFrontier } from '../src/frontier.js';
import { fakeClock } from './helpers.js';

test("l'âge est inconnu tant qu'aucun front n'a été mesuré", () => {
  const f = new IdFrontier({ now: fakeClock() });
  assert.equal(f.ready, false);
  assert.equal(f.ageSeconds(123), null);
});

test('le rythme est mesuré à partir des sondes', () => {
  const now = fakeClock();
  const f = new IdFrontier({ now, defaultRate: 85 });
  f.observe(1_000_000, { probe: true });
  assert.equal(f.calibrated, false);
  assert.equal(f.rate(), 85);
  now.advance(10_000);
  f.observe(1_002_000, { probe: true }); // 200 identifiants par seconde
  assert.equal(f.calibrated, true);
  assert.equal(Math.round(f.rate()), 200);
  assert.equal(Math.round(f.ageSeconds(1_002_000 - 200 * 30)), 30);
});

test('le front est extrapolé entre deux sondes, puis recalé par la suivante', () => {
  const now = fakeClock();
  const f = new IdFrontier({ now });
  f.observe(1_000_000, { probe: true });
  now.advance(10_000);
  f.observe(1_001_000, { probe: true }); // 100/s
  now.advance(5_000);
  assert.equal(Math.round(f.frontierAt()), 1_001_500);
  assert.equal(Math.round(f.ageSeconds(1_001_500)), 0);
  f.observe(1_001_400, { probe: true }); // le vrai front est un peu en retrait
  assert.equal(Math.round(f.frontierAt()), 1_001_400);
});

test("une réponse de segment ne fait avancer le front que si elle est en avance", () => {
  const now = fakeClock();
  const f = new IdFrontier({ now });
  f.observe(1_000_000, { probe: true });
  f.observe(900_000);
  assert.equal(f.maxId, 1_000_000);
  f.observe(1_000_500);
  assert.equal(f.maxId, 1_000_500);
  assert.equal(f.samples.length, 1); // seules les sondes servent à mesurer le rythme
});

test('un rythme aberrant est borné et seedRate ignore les valeurs absurdes', () => {
  const now = fakeClock();
  const f = new IdFrontier({ now, defaultRate: 85 });
  f.seedRate(5);
  assert.equal(f.rate(), 85);
  f.seedRate(140);
  assert.equal(f.rate(), 140);
  f.observe(1, { probe: true });
  now.advance(10_000);
  f.observe(1_000_000_000, { probe: true });
  assert.equal(f.rate(), 1500);
});
