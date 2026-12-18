# Bot Vinted → Discord

Surveille Vinted et envoie sur Discord, en quelques secondes, les **nouvelles annonces de tes marques
vendues nettement sous leur prix moyen** (par défaut : 20 % de moins ou mieux).

Exemple : « tous les t-shirts, sweats et joggings Nike ou Ralph Lauren mis en ligne à l'instant, à −15 %
du prix moyen de leur marque ». Chaque alerte est une carte avec la photo, le prix, la remise, la taille,
l'état, le vendeur et l'heure de mise en ligne.

## Mise en route

Il faut [Node.js](https://nodejs.org) 22 ou plus récent. Rien d'autre à installer.

1. **Brancher Discord.** Copie `.env.example` sous le nom `.env`, puis colle l'adresse du webhook de ton
   salon après `DISCORD_WEBHOOK_URL=` (dans Discord : Paramètres du salon > Intégrations > Webhooks).
2. **Vérifier.** `node . --test-discord` poste un message d'essai dans le salon.
3. **Lancer.** `node .` — le bot tourne tant que la fenêtre reste ouverte (Ctrl+C pour l'arrêter).

Pour essayer sans Discord : `node . --dry-run` (les alertes s'affichent dans le terminal).

## Ajouter un feed

Un feed = une ou plusieurs marques + des catégories + une remise minimale.

```
node . add-feed --brand "Ralph Lauren" --categories "polo,chemise,sweat" --discount 20
node . add-feed --name "Revente" --brand "Nike, Ralph Lauren, Lacoste" --categories "t-shirt,sweat" --discount 15
```

Ajouter ou retirer une marque d'un feed existant :

```
node . add-brand --name "Revente" --brand "Palace, Fred Perry"
node . remove-brand --name "Revente" --brand "Lacoste"
```

Le bot retrouve la marque sur Vinted, traduit les catégories, et écrit le feed dans `config.json`.
S'il tourne déjà, il le prend en compte tout seul en quelques secondes.

Catégories reconnues directement : `t-shirt`, `sweat`, `jogging`, `survetement`, `short`, `veste`, `polo`,
`chemise`, `pull`, `jean`, `pantalon`, `baskets`, `casquette`. Pour le reste, `node . categories <mot>` donne
les identifiants à passer à `--categories` (exemple : `--categories "246"` pour les sacs à dos homme,
`77+584` pour regrouper deux catégories dans la même recherche).

Options utiles :

| Option | Effet |
| --- | --- |
| `--sections hommes` | rayons surveillés (par défaut `hommes,femmes` ; `enfants` existe aussi) |
| `--merge` | une seule recherche par catégorie, tous rayons confondus : deux fois plus rapide, prix moyen moins précis |
| `--statuses 6,1,2` | états acceptés : 6 neuf avec étiquette, 1 neuf sans étiquette, 2 très bon, 3 bon, 4 satisfaisant |
| `--exclude "lot,enfant"` | écarte les titres contenant ces mots |
| `--include "tech,fleece"` | ne garde que les titres contenant l'un de ces mots |
| `--min-price 3` | prix minimum |
| `--max-age 600` | ancienneté maximale pour ce feed, en secondes |
| `--mention "<@&123456>"` | rôle ou personne à mentionner |
| `--webhook URL` | envoie ce feed dans un autre salon |
| `--reference median` | prix moyen = médiane (`trimmed` par défaut : moyenne sans les 10 % les plus chers ni les 10 % les moins chers ; `mean` : moyenne simple) |
| `--max-price 80` | prix maximum, quel que soit le prix moyen |
| `--all` | poste **toutes** les nouvelles annonces, sans condition de prix (beaucoup de messages) |
| `--replace` | remplace le feed du même nom |

Autres commandes : `node . feeds` (liste), `node . remove-feed --name "Ralph Lauren"`,
`node . brands "ralph"` (cherche une marque), `node . --check` (vérifie tout sans rien envoyer).

**Un salon par marque.** Dans `config.json`, un feed peut avoir des salons supplémentaires :

```json
"channels": [
  { "name": "nike", "brands": ["Nike"], "webhookEnv": "DISCORD_WEBHOOK_NIKE" },
  { "name": "ralph-lauren", "brands": ["Ralph Lauren", "Polo Ralph Lauren"], "webhookEnv": "DISCORD_WEBHOOK_RALPH_LAUREN" }
]
```

Chaque annonce part dans le salon principal (`DISCORD_WEBHOOK_URL`) **et** dans le salon de sa marque.
`webhookEnv` est le nom de la ligne du fichier `.env` qui contient l'adresse du webhook de ce salon.

Tu peux aussi modifier `config.json` à la main (voir `config.example.json`) : il est relu automatiquement.

## Régler le bot depuis Discord (salon de réglages)

Si `.env` contient `DISCORD_BOT_TOKEN` et `DISCORD_CONTROL_CHANNEL_ID`, le bot affiche dans ce salon
deux messages avec des menus et des boutons. Chaque changement est écrit dans `config.json` et
appliqué en quelques secondes, sans relancer le bot :

- **Remise minimale** : de −10 % à −70 % sous le prix moyen (ou « tout poster »).
- **Types d'article** : t-shirt, sweat, jogging, baskets… Chaque type ajouté = une recherche de plus,
  donc un cycle un peu plus long.
- **États acceptés** : par exemple seulement « Neuf avec étiquette » et « Très bon état ».
- **Marques** : coche celles à surveiller ; une marque décochée garde son prix moyen en mémoire.
- **Mettre en pause / Reprendre**, **Prix min / max**, **Mots exclus / requis**,
  **Ajouter une marque** (tape son nom, le bot la retrouve sur Vinted), **Actualiser**.

Le salon règle le premier feed actif de `config.json`. Seuls les membres qui ont le droit
« Gérer le serveur » peuvent s'en servir. Il faut un vrai bot Discord (un webhook ne reçoit pas les
clics) : crée une application sur discord.com/developers, copie son jeton dans `.env`, invite-la sur
ton serveur avec les droits « Voir le salon », « Envoyer des messages » et « Intégrer des liens ».
Les alertes continuent de passer par les webhooks.

Pour laisser tourner le bot : double-clique sur `start-bot.cmd` (il se relance tout seul en cas d'arrêt).

## Faire tourner le bot en ligne (sans ton ordinateur)

Le bot est prévu pour un hébergeur comme Railway : un service Node.js toujours allumé, plus un petit
disque persistant.

- Commande de démarrage : `node src/index.js`.
- Variable `DATA_DIR` = dossier du disque persistant (par exemple `/data`). `config.json` et la mémoire
  du bot (annonces déjà vues, prix moyens) y sont gardés d'un déploiement à l'autre. Au premier
  lancement, `config.seed.json` y est copié comme réglages de départ ; ensuite, c'est le salon de
  réglages Discord qui les modifie.
- Les secrets de `.env` (webhooks, jeton du bot, identifiant du salon de réglages) se mettent dans les
  variables du service, jamais dans le dépôt.
- Un seul bot à la fois : s'il tourne en ligne, n'utilise plus `start-bot.cmd` sur ton PC, sinon chaque
  annonce arrive en double.

## Comment ça marche

- **Le prix moyen** n'est pas fourni par Vinted. Pour chaque marque et chaque type d'article (« sweat homme
  Nike », « polo homme Lacoste »…), le bot relève le prix des ~290 annonces les plus récentes et en tire une
  moyenne sans les extrêmes. Il recommence régulièrement (`referenceRefreshHours`). Le seuil d'alerte est ce
  prix moyen moins la remise du feed. Ce sont des prix **demandés**, pas des prix de vente. Au tout premier
  lancement, ces calculs prennent du temps (une marque après l'autre) ; ils sont ensuite gardés en mémoire.
- **Une recherche par type d'article, toutes marques ensemble.** Ajouter une marque ne ralentit donc pas le
  bot ; ajouter une catégorie, si. Chaque annonce est comparée au seuil de sa propre marque.
- **La vitesse.** Vinted garde le résultat de chaque recherche en mémoire pendant environ 2 minutes : poser deux
  fois la même question renvoie deux fois la même réponse. Le bot fait donc varier le plafond de prix de quelques
  centimes à chaque requête, ce qui force une réponse à jour, puis écarte lui-même ce qui dépasse le vrai seuil.
  Avec une requête par seconde et 15 types d'article, chacun est rafraîchi toutes les 15 secondes.
- **Seulement du neuf.** Les réponses de Vinted ne donnent pas la date de publication, et de vieilles annonces
  remontent sans cesse en tête de liste (baisse de prix, modification…). Le bot estime l'ancienneté de chaque
  annonce d'après son numéro (les numéros sont attribués dans l'ordre) et écarte tout ce qui a plus de
  `maxAgeSeconds` (3 minutes par défaut). Au démarrage, les annonces déjà en ligne sont ignorées.
- **Pas de doublon.** Les annonces déjà vues sont mémorisées dans `data/state.json`, y compris après un
  redémarrage.

## Réglages (`config.json`)

| Clé | Défaut | Rôle |
| --- | --- | --- |
| `requestIntervalMs` | 1000 | délai entre deux requêtes à Vinted (minimum 250) |
| `maxAgeSeconds` | 180 | ancienneté maximale d'une annonce pour être notifiée |
| `referenceRefreshHours` | 6 | fréquence de recalcul du prix moyen |
| `referencePages` | 3 | taille de l'échantillon (96 annonces par page) |
| `minSample` | 30 | nombre minimal d'annonces pour calculer un prix moyen |
| `notifyExistingOnStart` | false | notifier aussi les annonces déjà en ligne au premier lancement |
| `cacheTtlSeconds` | 120 | durée du cache de Vinted (0 = une seule variante de requête) |
| `username` | Vinted | nom affiché par le webhook |

## Limites à connaître

- Le bot utilise l'interface que le site vinted.fr utilise lui-même, en simple visiteur : pas de compte, pas de
  connexion. Vinted peut la modifier ou la limiter à tout moment, et ses conditions d'utilisation ne prévoient
  pas ce genre d'usage automatisé : à toi de voir.
- Si Vinted refuse les requêtes (trop nombreuses, vérification anti-robot), le bot **s'arrête de lui-même**
  10 minutes, puis 30, puis 2 heures…, prévient sur Discord et reprend à cadence réduite. Il ne cherche jamais
  à contourner un blocage. Si cela arrive souvent, augmente `requestIntervalMs`.
- Une requête par seconde, jour et nuit, c'est environ 86 000 requêtes par jour : c'est le prix de la vitesse.
- Seul vinted.fr a été testé. L'arbre des catégories (`resources/catalogs.fr.json`) est une photo prise en
  décembre 2026.

## Tests

`node --test` lance les tests automatiques (aucune requête réseau).
