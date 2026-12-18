import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { SeenStore } from '../src/store.js';

test('mémoire : ajout, plus haut identifiant, amorçage', () => {
  const s = new SeenStore(null);
  assert.equal(s.has('a', 1), false);
  s.add('a', [5, 3, 9]);
  assert.equal(s.has('a', 3), true);
  assert.equal(s.has('b', 3), false, 'les recherches sont cloisonnées');
  assert.equal(s.get('a').highWater, 9);
  assert.equal(s.get('a').primed, false);
  s.markPrimed('a');
  assert.equal(s.get('a').primed, true);
});

test('la mémoire est bornée et garde les identifiants les plus récents', () => {
  const s = new SeenStore(null);
  s.add('a', Array.from({ length: 7000 }, (_, i) => i + 1));
  const st = s.get('a');
  assert.ok(st.ids.size <= 6000);
  assert.equal(st.ids.has(7000), true);
  assert.equal(st.ids.has(1), false);
  assert.equal(st.highWater, 7000);
});

test('persistance : écriture puis relecture, et purge des recherches retirées', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vinted-store-'));
  const file = join(dir, 'sub', 'state.json');
  try {
    const a = new SeenStore(file, { flushDelayMs: 5 });
    a.add('nike', [10, 20]);
    a.markPrimed('nike');
    a.add('vieux', [1]);
    await a.flush();
    const b = new SeenStore(file);
    await b.load();
    assert.equal(b.has('nike', 20), true);
    assert.equal(b.get('nike').primed, true);
    assert.equal(b.get('nike').highWater, 20);
    b.prune(['nike']);
    await b.flush();
    const onDisk = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(Object.keys(onDisk.searches), ['nike']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fichier absent ou corrompu : on repart de zéro sans planter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vinted-store-'));
  try {
    const missing = new SeenStore(join(dir, 'absent.json'));
    await missing.load();
    assert.equal(missing.searches.size, 0);
    const file = join(dir, 'casse.json');
    await writeFile(file, '{pas du json', 'utf8');
    const warnings = [];
    const broken = new SeenStore(file, { log: { warn: (m) => warnings.push(m) } });
    await broken.load();
    assert.equal(broken.searches.size, 0);
    assert.equal(warnings.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
