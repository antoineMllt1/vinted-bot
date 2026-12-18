import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceStats, referenceValue, thresholdFor } from '../src/pricing.js';

test('priceStats : moyenne, médiane et moyenne hors extrêmes', () => {
  const s = priceStats([1, 10, 10, 10, 10, 10, 10, 10, 10, 200]);
  assert.equal(s.n, 10);
  assert.equal(s.mean, 28.1);
  assert.equal(s.median, 10);
  assert.equal(s.trimmed, 10); // le 1 € et le 200 € sont écartés
  assert.equal(s.min, 1);
  assert.equal(s.max, 200);
});

test('priceStats ignore les prix invalides et supporte une liste vide', () => {
  assert.equal(priceStats([]).n, 0);
  assert.equal(priceStats([null, NaN, -5, 0, 12]).n, 1);
  assert.equal(referenceValue(priceStats([]), 'trimmed'), null);
});

test('referenceValue suit la méthode du feed', () => {
  const s = priceStats([2, 4, 6, 8, 100]);
  assert.equal(referenceValue(s, 'median'), 6);
  assert.equal(referenceValue(s, 'mean'), 24);
  assert.equal(referenceValue(s, 'trimmed'), s.trimmed);
});

test('thresholdFor arrondit au centime inférieur', () => {
  assert.equal(thresholdFor(10.49, 0.2), 8.39);
  assert.equal(thresholdFor(25, 0.2), 20);
  assert.equal(thresholdFor(18.03, 0.2), 14.42);
  assert.equal(thresholdFor(0, 0.2), null);
  assert.equal(thresholdFor(null, 0.2), null);
});
