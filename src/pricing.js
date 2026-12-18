// Prix de référence d'un segment (marque + catégories), calculé sur un échantillon
// d'annonces actuellement en vente. Vinted n'expose aucun « prix moyen » public :
// on le mesure nous-mêmes.

const round2 = (n) => Math.round(n * 100) / 100;

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * @param {number[]} prices
 * @param {number} [trim] part écartée à chaque extrémité pour la moyenne « sans extrêmes »
 */
export function priceStats(prices, trim = 0.1) {
  const sorted = prices.filter((p) => Number.isFinite(p) && p > 0).sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return { n: 0, mean: null, median: null, trimmed: null, p10: null, p90: null, min: null, max: null };
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);
  const cut = Math.floor(n * trim);
  const core = n - 2 * cut >= 1 ? sorted.slice(cut, n - cut) : sorted;
  return {
    n,
    mean: round2(sum(sorted) / n),
    median: round2(quantile(sorted, 0.5)),
    trimmed: round2(sum(core) / core.length),
    p10: round2(quantile(sorted, 0.1)),
    p90: round2(quantile(sorted, 0.9)),
    min: sorted[0],
    max: sorted[n - 1],
  };
}

/** Valeur retenue comme « prix moyen » selon la méthode choisie pour le feed. */
export function referenceValue(stats, method = 'trimmed') {
  if (!stats || !stats.n) return null;
  if (method === 'median') return stats.median;
  if (method === 'mean') return stats.mean;
  return stats.trimmed;
}

/** Prix maximum pour qu'une annonce soit « à −X % du prix moyen », arrondi au centime inférieur. */
export function thresholdFor(reference, discount) {
  if (!Number.isFinite(reference) || reference <= 0) return null;
  return Math.floor(reference * (1 - discount) * 100 + 1e-9) / 100;
}

export const METHOD_LABELS = {
  trimmed: 'moyenne hors extrêmes',
  median: 'médiane',
  mean: 'moyenne',
};
