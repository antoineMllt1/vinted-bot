// Client de l'API web de Vinted (celle que le site lui-même appelle).
//
//   GET https://api.vinted.fr/svc-catalogue/items            recherche d'annonces
//   GET https://api.vinted.fr/svc-filters/filters/search     recherche d'une marque par son nom
//
// Lecture seule, jeton anonyme, un client HTTP ordinaire. Si Vinted répond par un refus
// (403/429, page de défi), on le signale tel quel : le bot se met en pause, il n'essaie
// jamais de passer outre.

const DEFAULT_TIMEOUT_MS = 8000;
export const MAX_PER_PAGE = 96;

export class VintedError extends Error {
  /**
   * @param {'blocked'|'unauthorized'|'bad_request'|'server'|'network'|'parse'} kind
   */
  constructor(kind, message, { status = 0, retryAfterMs = 0 } = {}) {
    super(message);
    this.name = 'VintedError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const joinIds = (ids) => [...new Set((ids ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].join(',');

/**
 * Construit la chaîne de requête de /svc-catalogue/items.
 * Les filtres par identifiant passent tous par attribute_ids[type]=a,b : les anciens noms
 * (catalog_ids, brand_ids[]…) sont ignorés en silence par Vinted, ce qui élargirait la recherche.
 * L'ordre des paramètres est fixe pour que deux requêtes identiques aient exactement la même URL.
 */
export function buildItemsQuery({
  brandIds,
  catalogIds,
  statusIds,
  sizeIds,
  searchText,
  priceFrom,
  priceTo,
  page = 1,
  perPage = MAX_PER_PAGE,
  order = 'newest_first',
} = {}) {
  const parts = [`page=${Math.max(1, Math.trunc(page))}`, `per_page=${Math.min(MAX_PER_PAGE, Math.max(1, Math.trunc(perPage)))}`];
  parts.push(`order=${encodeURIComponent(order)}`);
  const text = typeof searchText === 'string' ? searchText.trim() : '';
  if (text) parts.push(`search_text=${encodeURIComponent(text)}`);
  if (Number.isFinite(priceFrom) && priceFrom > 0) parts.push(`price_from=${Number(priceFrom).toFixed(2)}`);
  if (Number.isFinite(priceTo) && priceTo > 0) parts.push(`price_to=${Number(priceTo).toFixed(2)}`);
  if (parts.some((p) => p.startsWith('price_'))) parts.push('currency=EUR');
  for (const [type, ids] of [
    ['catalog', catalogIds],
    ['brand', brandIds],
    ['status', statusIds],
    ['size', sizeIds],
  ]) {
    const joined = joinIds(ids);
    if (joined) parts.push(`attribute_ids[${type}]=${joined}`);
  }
  return parts.join('&');
}

const toNumber = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Ramène une annonce brute de l'API aux seuls champs dont le bot a besoin. */
export function normalizeItem(raw, siteOrigin = 'https://www.vinted.fr') {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const box = raw.item_box ?? {};
  const firstLine = typeof box.first_line === 'string' ? box.first_line.trim() : '';
  const secondLine = typeof box.second_line === 'string' ? box.second_line.trim() : '';
  // second_line vaut « 44 · Très bon état » ou simplement « Très bon état ».
  const bits = secondLine.split(' · ').map((s) => s.trim()).filter(Boolean);
  const condition = bits.length ? bits[bits.length - 1] : '';
  const size = bits.length > 1 ? bits.slice(0, -1).join(' · ') : '';
  const path = typeof raw.url === 'string' ? raw.url : `/items/${id}`;
  return {
    id,
    title,
    url: /^https?:\/\//.test(path) ? path : `${siteOrigin}${path.startsWith('/') ? '' : '/'}${path}`,
    price: toNumber(raw.price?.amount),
    currency: raw.price?.currency_code ?? '',
    totalPrice: toNumber(raw.total_item_price?.amount),
    // Sans marque, Vinted répète le titre dans first_line.
    brand: firstLine && firstLine !== title ? firstLine : '',
    size,
    condition,
    photoUrl: typeof raw.photo?.url === 'string' ? raw.photo.url : '',
    seller: typeof raw.user?.login === 'string' ? raw.user.login : '',
    sellerId: Number.isInteger(Number(raw.user?.id)) && Number(raw.user?.id) > 0 ? Number(raw.user.id) : null,
    // Profil du vendeur (ses avis y sont) : les résultats de recherche ne donnent pas la note.
    sellerUrl: Number.isInteger(Number(raw.user?.id)) && Number(raw.user?.id) > 0 ? `${siteOrigin}/member/${Number(raw.user.id)}` : '',
    business: raw.user?.business === true,
    promoted: raw.promoted === true,
    favourites: toNumber(raw.favourite_count) ?? 0,
  };
}

export class VintedClient {
  /**
   * @param {object} opts
   * @param {import('./session.js').Session} opts.session
   */
  constructor({
    session,
    apiOrigin = 'https://api.vinted.fr',
    siteOrigin = 'https://www.vinted.fr',
    userAgent,
    locale = 'fr-FR',
    log,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    now = Date.now,
  }) {
    this.session = session;
    this.apiOrigin = apiOrigin;
    this.siteOrigin = siteOrigin;
    this.userAgent = userAgent;
    this.locale = locale;
    this.log = log;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.requests = 0;
  }

  // Le jeu d'en-têtes doit rester strictement identique d'une requête à l'autre :
  // certains en-têtes (Locale notamment) changent la réponse servie par Vinted.
  _headers(token) {
    const h = {
      Accept: 'application/json',
      'Accept-Language': 'fr-FR,fr;q=0.9',
      Authorization: `Bearer ${token}`,
      Locale: this.locale,
    };
    if (this.userAgent) h['User-Agent'] = this.userAgent;
    return h;
  }

  async _once(url, token) {
    const started = this.now();
    let res;
    try {
      this.requests++;
      res = await this.fetch(url, { headers: this._headers(token), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      throw new VintedError('network', `${err.name}: ${err.message}`);
    }
    const type = res.headers.get('content-type') ?? '';
    const upstreamMs = toNumber(res.headers.get('x-envoy-upstream-service-time'));
    const text = await res.text().catch(() => '');
    const ms = this.now() - started;

    if (res.ok) {
      try {
        return { json: JSON.parse(text), status: res.status, ms, upstreamMs };
      } catch {
        throw new VintedError('parse', `réponse illisible (${type || 'type inconnu'}, ${text.length} octets)`, {
          status: res.status,
        });
      }
    }

    let code = '';
    try {
      code = String(JSON.parse(text)?.code ?? '');
    } catch {
      /* corps non JSON */
    }
    const challenged = Boolean(res.headers.get('cf-mitigated')) || /text\/html/i.test(type);
    if (res.status === 401) throw new VintedError('unauthorized', 'jeton refusé', { status: 401 });
    if (res.status === 403 && !challenged && code === 'FORBIDDEN') {
      throw new VintedError('unauthorized', 'jeton absent ou non reconnu', { status: 403 });
    }
    if (res.status === 429 || res.status === 403 || (challenged && res.status >= 400)) {
      const retryAfter = Number(res.headers.get('retry-after'));
      throw new VintedError('blocked', `Vinted a refusé la requête (HTTP ${res.status}${challenged ? ', page de défi' : ''})`, {
        status: res.status,
        retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0,
      });
    }
    if (res.status >= 500) throw new VintedError('server', `HTTP ${res.status}`, { status: res.status });
    throw new VintedError('bad_request', `HTTP ${res.status} ${code}`.trim(), { status: res.status });
  }

  /** GET authentifié ; sur un jeton refusé, on en redemande un et on réessaie une seule fois. */
  async get(pathAndQuery, origin = this.apiOrigin) {
    const url = `${origin}${pathAndQuery}`;
    let token = await this._token();
    try {
      return await this._once(url, token);
    } catch (err) {
      if (!(err instanceof VintedError) || err.kind !== 'unauthorized') throw err;
      this.session.invalidate(token);
      token = await this._token();
      return this._once(url, token);
    }
  }

  async _token() {
    try {
      return await this.session.getToken();
    } catch (err) {
      if (err?.blocked) throw new VintedError('blocked', err.message, { status: err.status });
      throw new VintedError('network', `session : ${err.message}`);
    }
  }

  /**
   * Profil public d'un vendeur : note (0 à 5), nombre d'avis, pays. Lecture simple, comme le site.
   * @returns {Promise<{rating: number|null, feedbackCount: number, country: string, city: string}>}
   */
  async sellerProfile(userId) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) throw new VintedError('bad_request', 'vendeur inconnu');
    const { json } = await this.get(`/api/v2/users/${id}`, this.siteOrigin);
    const u = json?.user;
    if (!u || typeof u !== 'object') throw new VintedError('parse', 'réponse sans "user"');
    const rep = toNumber(u.feedback_reputation);
    return {
      rating: rep === null ? null : Math.round(rep * 50) / 10,
      feedbackCount: toNumber(u.feedback_count) ?? 0,
      country: typeof u.country_iso_code === 'string' ? u.country_iso_code.toUpperCase() : '',
      city: typeof u.city === 'string' ? u.city : '',
    };
  }

  /**
   * Toutes les photos d'une annonce, lues dans le dressing public du vendeur (l'annonce, toute
   * récente, est en tête). Les résultats de recherche n'en donnent qu'une.
   * @returns {Promise<string[]>} adresses des photos, la principale d'abord ; vide si introuvable
   */
  async itemPhotos(userId, itemId) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) return [];
    const { json } = await this.get(`/api/v2/wardrobe/${id}/items?page=1&per_page=20&order=newest`, this.siteOrigin);
    const found = (Array.isArray(json?.items) ? json.items : []).find((x) => Number(x?.id) === Number(itemId));
    const photos = Array.isArray(found?.photos) ? found.photos : [];
    return photos
      .slice()
      .sort((a, b) => (b?.is_main === true) - (a?.is_main === true) || (Number(a?.image_no) || 0) - (Number(b?.image_no) || 0))
      .map((p) => p?.url)
      .filter((url) => typeof url === 'string' && url.startsWith('https://'));
  }

  /**
   * Recherche d'annonces.
   * @returns {Promise<{items: object[], rawCount: number, totalEntries: number|null, ms: number, upstreamMs: number|null}>}
   */
  async searchItems(params) {
    const { json, ms, upstreamMs } = await this.get(`/svc-catalogue/items?${buildItemsQuery(params)}`);
    if (!json || !Array.isArray(json.items)) throw new VintedError('parse', 'réponse sans liste "items"');
    const items = [];
    for (const raw of json.items) {
      const item = normalizeItem(raw, this.siteOrigin);
      if (item) items.push(item);
    }
    return {
      items,
      rawCount: json.items.length,
      totalEntries: toNumber(json.pagination?.total_entries),
      ms,
      upstreamMs,
    };
  }

  /** Cherche une marque par son nom. Renvoie [{id, title}]. */
  async searchBrands(text) {
    const q = `filter_search_code=brand&filter_search_text=${encodeURIComponent(String(text).trim())}`;
    const { json } = await this.get(`/svc-filters/filters/search?${q}`);
    const options = Array.isArray(json?.options) ? json.options : [];
    return options
      .map((o) => ({ id: Number(o.id), title: String(o.title ?? '') }))
      .filter((o) => Number.isInteger(o.id) && o.id > 0 && o.title);
  }
}
