# Guide d'utilisation

Tout ce qu'il faut pour installer, régler et héberger le bot. Pour comprendre comment il fonctionne
et pourquoi il est construit ainsi, voir le [README](../README.md).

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
Sans webhook, `"channelEnv": "DISCORD_CHANNEL_..."` désigne l'identifiant d'un salon où le bot Discord
écrit lui-même (il lui faut alors `DISCORD_BOT_TOKEN`). Un salon dont la variable est absente est
simplement ignoré : on peut donc préparer les salons dans `config.json` et les activer un par un.

Les réglages de départ prévoient ainsi Carhartt, The North Face, Stone Island (avec C.P. Company),
Arc'teryx, New Balance, Lacoste et Jordan sur le feed « Revente » (variables `DISCORD_CHANNEL_CARHARTT`,
`DISCORD_CHANNEL_THE_NORTH_FACE`, `DISCORD_CHANNEL_STONE_ISLAND`, `DISCORD_CHANNEL_ARCTERYX`,
`DISCORD_CHANNEL_NEW_BALANCE`, `DISCORD_CHANNEL_LACOSTE`, `DISCORD_CHANNEL_JORDAN`), et un feed
« Under Armour » qui alimente `DISCORD_CHANNEL_UNDER_ARMOUR`. Ces salons sont ajoutés aux réglages
en ligne au démarrage suivant, sans toucher au reste.

**Retirer un salon d'un feed en ligne.** Dans `config.seed.json`, `"dropChannels": ["nike"]` sur un
feed retire de ce feed en ligne le salon nommé `nike` au démarrage suivant, sans toucher à ses autres
réglages. C'est ce qui sépare un flux perso des salons communs : ses cartes, filtrées par ses propres
réglages et cherchées en priorité, ne partent plus que dans ses salons à lui.

**Un flux complet, le plus vite possible.** Un deuxième feed peut poster toutes les nouvelles annonces
d'une ou plusieurs marques, tous rayons confondus, sous un prix maximum :

```json
{ "name": "Flux", "discount": 0, "maxPrice": 30, "fast": true, "mainChannel": false,
  "brands": [{ "name": "Nike", "id": 53 }, { "name": "Under Armour", "id": 52035 }],
  "channels": [{ "name": "nike", "brands": ["Nike"], "webhookEnv": "DISCORD_WEBHOOK_NIKE" }] }
```

- Sans `categories` : toutes les catégories (possible seulement avec `"discount": 0`).
- `"fast": true` : ce feed est relu au moins une requête sur deux (toutes les ~2 s) ; les autres
  recherches se partagent le reste, donc chacune est relue deux fois moins souvent.
- `"mainChannel": false` : rien dans le salon principal, seulement dans les salons des marques.
- Une annonce n'apparaît qu'une fois par salon, même si deux feeds la trouvent.
- `"sizes": ["XS", "S", "M", "L"]` sur un salon : seules ces tailles y arrivent (« M / 38 / 10 » compte
  comme M ; chaussures, tailles enfant et « taille unique » sont écartées).
- `"seedVersion": 2` : augmenter ce numéro dans `config.seed.json` remplace ce feed en ligne au
  prochain démarrage (les autres feeds ne bougent pas).
- Le salon de réglages principal ne règle que le premier feed actif. Pour régler ce flux depuis
  Discord, ajoute `DISCORD_FLUX_CONTROL_CHANNEL_ID` (un salon **privé** : tous ceux qui le voient
  peuvent régler) et, si le feed ne s'appelle pas « Flux », `FLUX_FEED_NAME`. Ce salon propose le
  prix min / max, les tailles (vêtements et pointures) et les articles (chaussures comprises).
- `"sizes"` sur le feed : seules ces tailles passent, dans tous ses salons.
- Les cartes d'un feed `"fast"` portent la note du vendeur (étoiles, nombre d'avis, pays) et jusqu'à
  3 photos. Le bot lit pour cela le dressing du vendeur (photos, en premier) puis son profil public (note,
  gardée 1 h par vendeur) : une lecture toutes les 1,5 s au plus, car Vinted refuse un rythme plus
  rapide (429). Quand des cartes attendent, la note d'un nouveau vendeur est sautée pour garder les
  photos ; au-delà de 8 cartes en attente, les suivantes partent sans détails. Au premier refus :
  pause de 30 min, puis reprise un tiers plus lentement. Chaque carte attend 8 s au plus. `ENRICH=0` désactive ces lectures.

Tu peux aussi modifier `config.json` à la main (voir [`config.example.json`](../config.example.json)) : il est relu automatiquement.

## Régler le bot depuis Discord (salon de réglages)

Si `.env` contient `DISCORD_BOT_TOKEN` et `DISCORD_CONTROL_CHANNEL_ID`, le bot affiche dans ce salon
deux messages avec des menus et des boutons. Chaque changement est écrit dans `config.json` et
appliqué en quelques secondes, sans relancer le bot :

- **Annonces à poster** : seulement celles à −10 % à −70 % sous le prix moyen, ou **toutes les
  annonces**, sans condition de prix. Les prix moyens restent en mémoire quand on passe d'un mode à
  l'autre. Attention au volume : toutes les annonces de 25 marques, c'est environ 2 par seconde ; le
  bouton **Prix min / max** permet de ne garder que celles sous ton propre prix d'achat.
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

## Allumer et éteindre les bots (et le mode nuit)

Dans le même salon de réglages, un troisième message, **⚡ Marche / arrêt des bots**, allume ou éteint
le bot Vinted et les autres bots du projet Railway (un service Railway par bot) :

- **un bouton par bot** : vert « Allumé », rouge « Éteint » ; un clic bascule. Jaune « démarrage… »
  pendant que Railway relance un bot (une à deux minutes : le message se met à jour tout seul) ;
- **🌙 Tout éteindre**, **☀️ Tout rallumer**, **🔄 Actualiser** (relit l'état réel sur Railway) ;
- **Mode nuit** : une plage horaire, en heure de Paris (23 h–7 h, 0 h–7 h, 0 h–8 h, 1 h–8 h, 1 h–9 h,
  2 h–8 h, 2 h–9 h, 3 h–9 h), et les bots concernés (par défaut : tous). À l'heure de début, le bot
  éteint ceux qui tournent ; à l'heure de fin, il rallume **ceux qu'il a éteints**, et eux seuls : un
  bot éteint à la main (avant ou pendant la nuit) reste éteint. Un redémarrage pendant la nuit ne
  change rien ; si le bot était arrêté à l'heure de fin, il rallume ce qu'il faut dès son retour.
  Choisir une plage en pleine nuit ne coupe rien d'un coup (« Tout éteindre » sert à ça) : elle
  s'applique la nuit suivante. Désactiver le mode nuit en pleine nuit rallume ce qu'il avait éteint.
- Le bot Vinted ne s'éteint pas vraiment (il ne pourrait plus se rallumer) : « éteint » met **toute
  la veille Vinted en pause**, flux perso et VIP compris (c'est le même réglage que le bouton
  « Mettre en pause » du premier message). La connexion à Discord reste ouverte.
- Réservé aux membres qui ont le droit « Administrateur » ou « Gérer le serveur ».
- Messages du mode nuit (« 🌙 Mode nuit : … éteint(s) », « ☀️ … rallumé(s) ») : dans le salon de la
  variable `DISCORD_LOG_CHANNEL_ID` si elle existe, sinon dans les logs du bot.

Variables à ajouter au service du bot Vinted sur Railway :

| Variable | Valeur |
| --- | --- |
| `RAILWAY_TOKEN` | jeton de **projet** Railway (voir ci-dessous) |
| `POWER_SERVICES` | les autres bots, `Nom=numéro-du-service` séparés par des virgules, par exemple `Retours en stock=<numéro>,Calendrier des sorties=<numéro>` (9 au plus) |
| `DISCORD_LOG_CHANNEL_ID` | facultatif : salon où le mode nuit écrit ce qu'il fait |

- **Créer le jeton** : sur Railway, ouvre le projet > **Settings** > **Tokens**, crée un jeton pour
  l'environnement **production** et copie-le dans `RAILWAY_TOKEN`. Ce jeton ne donne accès qu'à ce
  projet et cet environnement ; ne le mets jamais dans un fichier du dépôt.
- **Trouver le numéro d'un service** : ouvre le service sur Railway ; son numéro est dans l'adresse
  de la page, après `/service/` (de la forme `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`). On peut aussi le
  lire dans **Settings** du service, ou dans la variable `RAILWAY_SERVICE_ID` de ce service.
- Ne mets pas le bot Vinted lui-même dans `POWER_SERVICES` : il est déjà dans le panneau (et serait
  ignoré).
- Sans `RAILWAY_TOKEN`, le panneau marche pour le bot Vinted et affiche « clé Railway manquante » pour
  les autres. Un jeton refusé ou un service introuvable s'affichent dans le message, et en privé à
  la personne qui a cliqué.
- Éteindre un bot = arrêter son déploiement en cours sur Railway (il ne coûte plus rien) ; le
  rallumer = relancer son dernier déploiement, avec le même code (une nouvelle construction, donc une
  à deux minutes). Un envoi de code sur GitHub rallume aussi un bot éteint.

## Ajouter un VIP (un salon privé où il règle son propre flux)

Un VIP reçoit **en direct** les bonnes affaires du flux principal (le premier feed actif, celui du salon
général), mais seulement celles qui passent ses propres réglages. Il les choisit lui-même dans son
salon de réglages : types d'article (parmi ceux du flux principal), tailles, marques, prix min / max
et remise minimale (−25 % à −60 %).

1. Dans Discord, crée deux salons **privés**, visibles seulement par ce VIP (et toi) : un salon de
   réglages et un salon de flux. Donne au bot le droit d'y voir les messages, d'écrire et d'intégrer
   des liens. Copie leurs numéros (clic droit sur le salon > Copier l'identifiant du salon ; il faut le
   mode développeur de Discord).
2. Sur Railway (onglet Variables du service), ajoute deux variables. `NOM` est libre, en majuscules,
   chiffres et `_` permis (par exemple `CLIENT_1`) :

   | Variable | Valeur |
   | --- | --- |
   | `DISCORD_VIP_NOM_CONTROL_CHANNEL_ID` | numéro du salon de réglages |
   | `DISCORD_VIP_NOM_CHANNEL_ID` | numéro du salon de flux (plusieurs : séparés par des virgules) |

3. Railway redémarre le bot. Au démarrage, il crée dans `config.json` le feed « VIP Nom », qui reprend
   le flux principal, et affiche les menus dans le salon de réglages. Au départ, le VIP reçoit tout ce
   que reçoit le salon général ; il affine ensuite lui-même.

- Les numéros de salons restent dans les variables de Railway, jamais dans les fichiers du dépôt.
- Tous ceux qui voient le salon de réglages peuvent régler ce flux, et seulement celui-là : un clic
  ailleurs est refusé.
- **Aucune requête Vinted en plus** : un flux VIP trie les annonces déjà trouvées. Ajouter 1, 5 ou 10
  VIP ne ralentit ni le salon général ni le flux complet (vérifié par les tests).
- Retirer un VIP : supprime ses deux variables. Son feed reste dans `config.json` mais ne poste plus
  nulle part ; s'il revient, il retrouve ses réglages.
- Pour un autre flux de départ que le premier feed actif : `"vipTemplate": "Nom du feed"` dans
  `config.json`.
- Si le salon général passe en « toutes les annonces », les cartes n'ont plus de remise : un VIP qui a
  choisi une remise minimale ne reçoit plus rien, et le filtre « Articles » ne trie plus (la recherche
  couvre alors tous les articles d'un coup).

## Activer le flux gratuit

Un salon ouvert à tous, qui donne un aperçu sans concurrencer les clients :

- **5 min de retard** : chaque carte porte « ⏳ Flux gratuit : 5 min de retard — les clients l'ont reçue
  en direct. » ;
- **20 cartes par heure au plus**, une toutes les 3 minutes ;
- **jamais les meilleures affaires** : une carte à −40 % ou plus reste réservée aux clients. Parmi les
  autres cartes dont le retard est écoulé, la plus forte remise passe en premier (des affaires
  correctes). Une carte non choisie dans les 10 minutes est oubliée ;
- **un bilan toutes les heures**, avec les vrais chiffres : « Cette dernière heure, les clients ont reçu
  87 annonce(s) en direct, dont 12 à −40 % ou plus. Ici, tu en as vu 20, avec 5 min de retard. »,
  suivi de ton texte d'appel s'il y en a un. Pas de bilan pour une heure sans annonce.

Pour l'activer : crée le salon, donne au bot le droit d'y écrire, et ajoute sur Railway la variable
`DISCORD_CHANNEL_FREE` = numéro du salon (il faut aussi `DISCORD_BOT_TOKEN`). Sans cette variable, rien
ne change. Le salon de réglages principal propose alors un menu « Retard du flux gratuit ».

Réglages facultatifs dans `config.json` (valeurs par défaut entre parenthèses) :

```json
"free": {
  "feed": "Revente",
  "delayMinutes": 5,
  "perHour": 20,
  "reserveDiscount": 40,
  "teaserEveryMinutes": 60,
  "teaserText": "Texte d'appel affiché sous le bilan"
}
```

`feed` : le feed recopié (le premier feed actif) ; `reserveDiscount` : remise à partir de laquelle une
carte reste aux clients (40 ; 0 = aucune réservée) ; `teaserEveryMinutes` : 0 coupe le bilan ;
`perHour` : 0 coupe les cartes.

Le flux gratuit passe toujours après les salons payants : il a sa propre file, et il ne lâche une
carte que quand aucun salon payant n'a de carte en attente d'envoi. Le salon général reçoit au plus
2 cartes par seconde environ (le chiffre du mode « toutes les annonces » ; bien moins avec une
remise), alors que Discord accepte environ 5 messages de 10 cartes toutes les 5 secondes par salon :
la marge est large. Les cartes en attente ne survivent pas à un redémarrage (au pire, quelques
minutes d'aperçu perdues).

## Faire tourner le bot en ligne (sans ton ordinateur)

Le bot est prévu pour un hébergeur comme Railway : un service Node.js toujours allumé, plus un petit
disque persistant.

- Commande de démarrage : `node src/index.js`.
- Variable `DATA_DIR` = dossier du disque persistant (par exemple `/data`). `config.json` et la mémoire
  du bot (annonces déjà vues, prix moyens) y sont gardés d'un déploiement à l'autre. Au premier
  lancement, `config.seed.json` y est copié comme réglages de départ ; ensuite, c'est le salon de
  réglages Discord qui les modifie. Un feed ajouté plus tard à `config.seed.json` (nom encore jamais
  vu) est ajouté une fois aux réglages en ligne au démarrage suivant, sans toucher aux autres.
- Les secrets de `.env` (webhooks, jeton du bot, identifiant du salon de réglages) se mettent dans les
  variables du service, jamais dans le dépôt.
- Un seul bot à la fois : s'il tourne en ligne, n'utilise plus `start-bot.cmd` sur ton PC, sinon chaque
  annonce arrive en double.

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
| `free` | voir plus haut | réglages du flux gratuit |
| `vipTemplate` | premier feed actif | feed repris par les flux des nouveaux VIP |

## Tests

`node --test` lance les 159 tests automatiques (aucune requête réseau).
