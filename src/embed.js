// Mise en forme des messages Discord.

import { clamp, escapeMarkdown } from './discord.js';

export const euros = (n) => `${Number(n).toFixed(2).replace('.', ',')} €`;

const PALETTE = [0x007782, 0x3b5bdb, 0x9c36b5, 0xc2255c, 0xe8590c, 0x2f9e44, 0x1098ad, 0xf08c00, 0x5f3dc4, 0x0b7285];

/** Une couleur stable par marque, pour repérer les cartes d'un coup d'œil. */
function brandColor(brand) {
  let h = 0;
  for (const c of String(brand || '').toLowerCase()) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

const discountColor = (discount) => {
  if (discount >= 0.5) return 0xd4380d; // −50 % et plus
  if (discount >= 0.35) return 0xfa8c16;
  return 0x2f9e44;
};

/** Drapeau du pays (code ISO à deux lettres), ou rien. */
export function flagOf(code) {
  const cc = String(code ?? '').toUpperCase();
  return /^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)) : '';
}

/** « ★★★★☆ » d'après une note sur 5. */
export function starsOf(rating) {
  const n = Math.max(0, Math.min(5, Math.round(Number(rating) || 0)));
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

/** Ligne du vendeur en haut de la carte : drapeau, pseudo, note et nombre d'avis quand on les a. */
function sellerLine(item, seller) {
  const parts = [[flagOf(seller?.country), item.seller].filter(Boolean).join(' ')];
  if (item.business) parts.push('pro');
  if (seller) {
    if (seller.feedbackCount > 0 && Number.isFinite(seller.rating)) {
      const note = seller.rating.toFixed(1).replace('.', ',');
      parts.push(`${starsOf(seller.rating)} ${note}/5 (${seller.feedbackCount} avis)`);
    } else parts.push('aucun avis');
  }
  return clamp(parts.join(' · '), 256);
}

/**
 * Carte d'une annonce : vendeur (note, pays), titre, photo, heure de mise en ligne, marque, taille,
 * état et prix. Le nom du vendeur est du texte brut pour Discord (aucune mise en forme possible).
 * @param {object} seg segment (feed + catégories)
 * @param {object} item annonce normalisée
 * @param {{reference: number|null, discount: number|null, sample: number, detectedAt: number, postedAt?: number}} info
 * @param {{photos?: string[], seller?: {rating: number|null, feedbackCount: number, country: string}|null}|null} [extra]
 *   détails lus en plus (flux) : note du vendeur et toutes les photos
 */
export function buildListingEmbed(seg, item, info, extra = null) {
  const lines = [];
  const hasReference = Number.isFinite(info.reference) && info.reference > 0 && Number.isFinite(info.discount);
  if (hasReference) {
    const pct = Math.round(info.discount * 100);
    lines.push(
      pct >= 0
        ? `**${pct} % sous le prix moyen** (${euros(info.reference)})`
        : `${-pct} % au-dessus du prix moyen (${euros(info.reference)})`,
    );
  }

  // Vinted ne donne pas l'heure de publication dans ses listes : elle est estimée d'après le numéro
  // de l'annonce. Discord l'affiche en temps relatif (« il y a 2 minutes ») et la tient à jour.
  const posted = Math.min(info.postedAt ?? info.detectedAt, info.detectedAt);
  const fields = [{ name: '⏳ Publié', value: `<t:${Math.floor(posted / 1000)}:R>`, inline: true }];
  if (item.brand) fields.push({ name: '🏷️ Marque', value: clamp(escapeMarkdown(item.brand), 100), inline: true });
  if (item.size) fields.push({ name: '📏 Taille', value: clamp(escapeMarkdown(item.size), 100), inline: true });
  if (item.condition) fields.push({ name: '💎 État', value: clamp(escapeMarkdown(item.condition), 100), inline: true });
  const total = item.totalPrice && item.totalPrice > item.price ? ` | ≈ ${euros(item.totalPrice)} (TTC)` : '';
  fields.push({ name: '💰 Prix', value: `**${euros(item.price)}**${total}`, inline: true });

  const footer = hasReference
    ? `${seg.feedName} · ${seg.label} · prix moyen calculé sur ${info.sample} annonces`
    : seg.feedName;
  const embed = {
    title: clamp(item.title || `Annonce ${item.id}`, 256),
    url: item.url,
    color: hasReference ? discountColor(info.discount) : brandColor(item.brand),
    fields,
    footer: { text: clamp(footer, 300) },
    timestamp: new Date(info.detectedAt).toISOString(),
  };
  if (lines.length) embed.description = lines.join('\n');
  if (item.seller) {
    embed.author = { name: sellerLine(item, extra?.seller ?? null) };
    if (/^https:\/\//.test(item.sellerUrl ?? '')) embed.author.url = item.sellerUrl;
  }
  const photos = [...(extra?.photos ?? []), item.photoUrl].filter((u) => /^https:\/\//.test(u ?? ''));
  if (photos.length) embed.image = { url: photos[0] };
  return embed;
}

/**
 * Photos en plus (2 au plus, soit 3 photos par carte) : des cartes qui ne portent qu'une image et le même lien que la carte
 * principale. Discord les réunit avec elle en une seule galerie.
 */
export function buildPhotoEmbeds(item, extra) {
  const main = /^https:\/\//.test(extra?.photos?.[0] ?? '') ? extra.photos[0] : item.photoUrl;
  return (extra?.photos ?? [])
    .filter((u) => /^https:\/\//.test(u ?? '') && u !== main)
    .slice(0, 2)
    .map((url) => ({ url: item.url, image: { url } }));
}

/** Message d'information du bot lui-même (démarrage, pause, reprise). */
export function buildSystemEmbed(kind, text, at = Date.now()) {
  const styles = {
    started: { title: 'Veille Vinted démarrée', color: 0x2f9e44 },
    resumed: { title: 'Veille Vinted reprise', color: 0x2f9e44 },
    blocked: { title: 'Veille Vinted en pause', color: 0xe03131 },
    test: { title: 'Test de connexion', color: 0x007782 },
  };
  const style = styles[kind] ?? styles.test;
  return {
    title: style.title,
    description: clamp(text, 2000),
    color: style.color,
    timestamp: new Date(at).toISOString(),
  };
}

/** Annonce fictive pour --test-discord. */
export function sampleListing(at = Date.now()) {
  return {
    seg: { feedName: 'Exemple', label: 'T-shirts (Hommes)' },
    item: {
      id: 1,
      title: 'Exemple — T-shirt Nike noir',
      url: 'https://www.vinted.fr/',
      price: 6,
      totalPrice: 7,
      brand: 'Nike',
      size: 'M',
      condition: 'Très bon état',
      seller: 'exemple',
      business: false,
      photoUrl: '',
    },
    info: { reference: null, discount: null, sample: 0, detectedAt: at, postedAt: at - 20_000 },
  };
}
