// Outils communs aux tests : horloge simulée et faux client Vinted.

export function fakeClock(start = 1_800_000_000_000) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => {
    t += ms;
    return t;
  };
  return now;
}

export const silentLog = () => {
  const lines = [];
  const push = (level) => (...args) => lines.push(`${level} ${args.join(' ')}`);
  return { lines, debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') };
};

export const makeItem = (id, price, extra = {}) => ({
  id,
  title: `Article ${id}`,
  url: `https://www.vinted.fr/items/${id}`,
  price,
  currency: 'EUR',
  totalPrice: price + 1,
  brand: 'Nike',
  size: 'M',
  condition: 'Très bon état',
  photoUrl: 'https://images1.vinted.net/x.webp',
  seller: 'vendeur',
  business: false,
  promoted: false,
  favourites: 0,
  ...extra,
});

/**
 * Faux client : simule un catalogue où les identifiants avancent de `rate` par seconde.
 * `listings` (par marque) contient les annonces sous surveillance ; les sondes renvoient le front.
 */
export class FakeVinted {
  constructor(now, { rate = 100, baseId = 10_000_000_000 } = {}) {
    this.now = now;
    this.rate = rate;
    this.baseId = baseId;
    this.t0 = now();
    this.calls = [];
    this.listings = new Map(); // brandId → items (les plus récents d'abord)
    this.referencePrices = new Map(); // brandId → prix de l'échantillon
    this.failNext = null;
  }

  frontierId() {
    return Math.floor(this.baseId + (this.rate * (this.now() - this.t0)) / 1000);
  }

  async searchItems(params) {
    this.calls.push({ at: this.now(), ...params });
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    if (!params.brandIds) {
      const top = this.frontierId();
      const items = Array.from({ length: 24 }, (_, i) => makeItem(top - i * 3, 10, { brand: 'Divers' }));
      return { items, rawCount: items.length, totalEntries: 960, ms: 1, upstreamMs: 1 };
    }
    const brandId = params.brandIds[0];
    if (params.priceTo === undefined) {
      const prices = this.referencePrices.get(brandId) ?? [];
      const page = params.page ?? 1;
      const slice = prices.slice((page - 1) * 96, page * 96);
      const items = slice.map((p, i) => makeItem(this.baseId - 1_000_000 - page * 1000 - i, p));
      return { items, rawCount: items.length, totalEntries: prices.length, ms: 1, upstreamMs: 1 };
    }
    // Veille : annonces de toutes les marques demandées, les plus récentes d'abord.
    const all = params.brandIds.flatMap((id) => this.listings.get(id) ?? []).sort((x, y) => y.id - x.id);
    const items = all.filter((i) => i.price <= params.priceTo + 1e-9).slice(0, 96);
    return { items, rawCount: items.length, totalEntries: items.length, ms: 1, upstreamMs: 1 };
  }
}
