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

/**
 * Carte d'une annonce : photo, prix, taille, état, vendeur, heure de mise en ligne.
 * @param {object} seg segment (feed + catégories)
 * @param {object} item annonce normalisée
 * @param {{reference: number|null, discount: number|null, sample: number, detectedAt: number, postedAt?: number}} info
 */
export function buildListingEmbed(seg, item, info) {
  const lines = [`## ${euros(item.price)}`];
  if (item.totalPrice && item.totalPrice > item.price) {
    lines.push(`${euros(item.totalPrice)} avec la protection acheteurs`);
  }
  const hasReference = Number.isFinite(info.reference) && info.reference > 0 && Number.isFinite(info.discount);
  if (hasReference) {
    const pct = Math.round(info.discount * 100);
    lines.push(
      pct >= 0
        ? `**${pct} % sous le prix moyen** (${euros(info.reference)})`
        : `${-pct} % au-dessus du prix moyen (${euros(info.reference)})`,
    );
  }

  const fields = [];
  if (item.size) fields.push({ name: 'Taille', value: clamp(escapeMarkdown(item.size), 100), inline: true });
  if (item.condition) fields.push({ name: 'État', value: clamp(escapeMarkdown(item.condition), 100), inline: true });
  // Vinted ne donne pas l'heure de publication dans ses listes : elle est estimée d'après le numéro
  // de l'annonce. Discord l'affiche en temps relatif (« il y a 2 minutes ») et la tient à jour.
  const posted = Math.min(info.postedAt ?? info.detectedAt, info.detectedAt);
  fields.push({ name: 'Mis en ligne', value: `<t:${Math.floor(posted / 1000)}:R>`, inline: true });
  if (item.seller) {
    fields.push({
      name: 'Vendeur',
      value: item.sellerUrl
        ? `[${clamp(escapeMarkdown(item.seller), 60)}](${item.sellerUrl})${item.business ? ' (pro)' : ''} · avis sur son profil`
        : clamp(`${escapeMarkdown(item.seller)}${item.business ? ' (pro)' : ''}`, 100),
      inline: true,
    });
  }

  const footer = hasReference
    ? `${seg.feedName} · ${seg.label} · prix moyen calculé sur ${info.sample} annonces`
    : seg.feedName;
  const embed = {
    title: clamp(item.title || `Annonce ${item.id}`, 256),
    url: item.url,
    description: lines.join('\n'),
    color: hasReference ? discountColor(info.discount) : brandColor(item.brand),
    fields,
    footer: { text: clamp(footer, 300) },
    timestamp: new Date(info.detectedAt).toISOString(),
  };
  if (item.brand) embed.author = { name: clamp(item.brand, 100) };
  if (/^https:\/\//.test(item.photoUrl)) embed.image = { url: item.photoUrl };
  return embed;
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
