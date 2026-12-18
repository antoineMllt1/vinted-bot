<p align="center">
  <img src="docs/banner.svg" alt="Vinted → Discord : les bonnes affaires de tes marques, sur Discord à peine mises en ligne" width="100%">
</p>

<p align="center">
  <a href="https://github.com/antoineMllt1/vinted-bot/actions/workflows/tests.yml"><img src="https://github.com/antoineMllt1/vinted-bot/actions/workflows/tests.yml/badge.svg" alt="Tests"></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22 ou plus">
  <img src="https://img.shields.io/badge/d%C3%A9pendances-0-2ea44f" alt="Aucune dépendance">
  <img src="https://img.shields.io/badge/tests-159-2ea44f" alt="159 tests">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-blue" alt="Licence MIT"></a>
</p>

# Vinted → Discord

Un bot qui surveille Vinted en continu et envoie sur Discord **les nouvelles annonces de 25 marques
vendues au moins 20 % sous leur prix moyen**, quelques secondes après leur apparition. Chaque alerte
est une carte avec la photo, le prix, la remise, la taille, l'état et l'heure de mise en ligne.

Tout se règle depuis un salon Discord, avec des menus et des boutons. Le bot tourne en ligne 24 h/24.

## En bref

- **Rapide.** Chaque rayon surveillé est relu toutes les 15 secondes environ, malgré un cache de
  2 minutes côté Vinted.
- **Trié.** Seules les annonces vraiment nouvelles et vraiment sous le prix du marché partent sur
  Discord. Le prix moyen est mesuré par le bot, marque par marque et rayon par rayon.
- **Réglable sans toucher au code.** Bonnes affaires seulement ou toutes les annonces, remise minimale, marques, types d'article, états acceptés, prix,
  mots-clés, pause : tout passe par un salon Discord et s'applique en quelques secondes.
- **Léger.** Node.js seul, aucune bibliothèque externe. Le dialogue avec Discord (envoi, boutons,
  connexion temps réel) est écrit à la main.
- **Deux niveaux d'accès.** Les clients ont les alertes en direct, et chaque VIP un salon privé où il
  trie lui-même les bonnes affaires (articles, tailles, marques, prix, remise). Un salon gratuit montre
  un aperçu : quelques cartes par heure, avec 5 minutes de retard, jamais les meilleures.
- **Testé.** 159 tests automatiques, sans aucune requête réseau.
- **Correct avec le site.** Lecture seule, en simple visiteur, une requête par seconde. Si Vinted
  refuse, le bot s'arrête et attend. Il ne contourne aucune protection.

## Le salon de réglages

<p align="center">
  <img src="docs/salon-reglages.png" alt="Le salon de réglages dans Discord : état du bot, marques actives, menus et boutons" width="620">
</p>

Un vrai bot Discord affiche l'état de la veille et réagit aux clics. Chaque changement est vérifié,
enregistré, puis appliqué à chaud, sans redémarrage. Seuls les membres qui ont le droit
« Gérer le serveur » peuvent s'en servir.

Dans le même salon, un message **⚡ Marche / arrêt des bots** allume ou éteint le bot Vinted (sa veille
se met en pause) et les autres bots du projet, chacun hébergé dans son service Railway (déploiement
arrêté ou relancé par l'API de Railway). Un **mode nuit** les éteint sur une plage horaire choisie,
en heure de Paris, puis rallume au matin ceux qu'il a éteints, et eux seuls. Détails :
[guide](docs/guide.md#allumer-et-éteindre-les-bots-et-le-mode-nuit).

## Pourquoi ce n'est pas un simple script

Vinted ne propose ni accès officiel aux annonces, ni notification, ni prix moyen. Le projet a donc
commencé par une étude du fonctionnement réel du site : environ 1 000 requêtes de mesure, plus la
lecture du code que le site envoie au navigateur. Voici ce qui en est ressorti.

| Constat | Conséquence |
| --- | --- |
| Les bots open source existants appellent une adresse qui n'existe plus. | Il fallait retrouver l'adresse actuelle et sa façon de filtrer. |
| Vinted garde chaque recherche en mémoire environ 120 secondes. | Reposer la même question renvoie la même réponse pendant 2 minutes. |
| Aucun canal temps réel n'est ouvert à un visiteur. | Il faut interroger le site régulièrement. |
| Les réponses ne donnent pas la date de publication. | Impossible de savoir directement si une annonce est récente. |
| De vieilles annonces remontent sans cesse en tête de liste (baisse de prix, modification). | « La première de la liste » ne veut pas dire « nouvelle ». |
| Un filtre mal écrit est ignoré sans erreur. | Chaque recherche doit être vérifiée, sinon le bot surveille autre chose que prévu. |

## Comment ça marche

<p align="center">
  <img src="docs/fonctionnement.svg" alt="Schéma : le catalogue Vinted est relu par une ronde, les annonces passent un filtre de fraîcheur puis la comparaison au prix moyen, avant de partir en alerte sur Discord" width="100%">
</p>

1. **Une session de visiteur.** Le site donne un jeton anonyme à tout visiteur. Le bot le demande, le
   garde 24 h et le renouvelle. Aucun compte, aucune connexion.
2. **Une ronde.** Une requête par seconde, répartie entre trois tâches : relire chaque rayon surveillé,
   recalculer les prix moyens, et mesurer le rythme de publication du site.
3. **Le tri.** Une annonce passe si elle n'a jamais été vue, si elle a moins de 3 minutes, si sa marque
   et son état sont acceptés, et si son prix est sous le seuil de sa marque.
4. **L'envoi.** La carte part dans le salon général et dans le salon de sa marque. Si plusieurs
   annonces arrivent d'un coup, elles sont regroupées dans un même message.

## Les décisions techniques

### 1. Contourner le cache sans tricher : faire varier le prix maximum

Le cache de Vinted distingue les recherches à leur prix maximum, au centime près. Le bot demande donc
« jusqu'à 24,80 € », puis « jusqu'à 24,81 € », puis « 24,82 € »… Les résultats sont identiques, mais
chaque question est nouvelle pour le cache, donc la réponse est à jour. Le bot écarte ensuite lui-même
ce qui dépasse le vrai seuil.

Résultat : un rayon relu toutes les 15 secondes au lieu de toutes les 2 minutes, avec des requêtes
ordinaires et un rythme fixe.

### 2. Dater les annonces sans date : lire leur numéro

Les numéros d'annonce sont attribués dans l'ordre, à un rythme régulier (environ 80 par seconde la
nuit, plus en journée). Le bot suit en permanence le plus grand numéro visible et en déduit l'âge de
chaque annonce : écart de numéros divisé par le rythme. Tout ce qui a plus de 3 minutes est ignoré.

La méthode a été vérifiée sur le site : les annonces à vieux numéro affichaient « ajouté il y a 3 h »,
celles à numéro récent « ajouté à l'instant ».

### 3. Mesurer soi-même le prix moyen

Pour chaque marque et chaque rayon (« sweat homme Nike », « polo homme Lacoste »…), le bot relève le
prix des 290 annonces les plus récentes environ, retire les 10 % les plus chères et les 10 % les
moins chères, et fait la moyenne du reste. Il recommence toutes les 6 heures. Avec 25 marques et
15 rayons, cela fait 375 prix moyens tenus à jour.

Ce sont des prix demandés, pas des prix de vente : c'est un repère, pas une cote officielle.

### 4. Une recherche par rayon, toutes marques ensemble

Une recherche par marque et par rayon aurait demandé 375 requêtes par tour. Le bot fait une seule
recherche par rayon avec toutes les marques, puis compare chaque annonce au seuil de sa propre marque.
Ajouter une marque ne ralentit donc rien ; seul un rayon en plus allonge le tour.

### 5. Aucune bibliothèque externe

Node.js sait déjà faire des requêtes web et tenir une connexion temps réel. Le dialogue avec Discord
est donc écrit directement, sans intermédiaire : envoi des cartes avec respect des limites de débit, connexion
permanente avec reprise après coupure, menus, boutons et formulaires. Le projet s'installe en copiant
le dossier, démarre vite, et ne dépend de la maintenance de personne.

### 6. Régler le bot là où on lit les alertes

Les réglages vivent dans un fichier. Le salon `#commandes` le modifie, le bot vérifie le nouveau
réglage avant de l'accepter, puis le recharge sans s'arrêter. Une marque décochée garde son prix moyen
en mémoire : la réactiver est immédiat.

### 7. S'arrêter quand le site dit non

Si Vinted refuse une requête ou demande une vérification anti-robot, le bot s'arrête 10 minutes, puis
30, puis 2 heures, puis 6 heures, prévient sur Discord et reprend plus lentement. Il n'utilise ni
faux navigateur, ni relais d'adresses, ni résolution de captcha. C'est un choix : un outil qui force
le passage finit bloqué, et ce n'est pas correct envers le site.

### 8. Hébergé en ligne, avec une mémoire qui survit

Le bot tourne sur Railway, à Amsterdam, et se met à jour à chaque envoi de code sur GitHub. Un petit
disque garde les réglages, les annonces déjà vues et les prix moyens : après un redémarrage, il ne
renvoie rien en double et ne recalcule pas tout.

### 9. Des tests sans réseau

Les 159 tests remplacent Vinted, Discord et l'horloge par des doublures. Ils vérifient le tri des
annonces, le calcul des prix, la rotation des requêtes, les pauses après un refus, l'envoi groupé et
chaque bouton du salon de réglages, en 3 secondes et sans envoyer une seule requête.

## Le code

| Fichier | Rôle |
| --- | --- |
| [`src/engine.js`](src/engine.js) | L'ordonnanceur : la ronde, la rotation des requêtes, le tri, les pauses |
| [`src/vinted.js`](src/vinted.js) | Les requêtes vers Vinted et la lecture des réponses |
| [`src/session.js`](src/session.js) | La session de visiteur anonyme et son renouvellement |
| [`src/frontier.js`](src/frontier.js) | L'estimation de l'âge d'une annonce d'après son numéro |
| [`src/pricing.js`](src/pricing.js) | Le calcul du prix moyen et du seuil d'alerte |
| [`src/discord.js`](src/discord.js) | L'envoi des cartes : files d'attente, regroupement, limites de débit |
| [`src/embed.js`](src/embed.js) | La mise en forme d'une carte d'alerte |
| [`src/gateway.js`](src/gateway.js) | La connexion temps réel à Discord |
| [`src/control.js`](src/control.js) | Le salon de réglages : menus, boutons, formulaires |
| [`src/flux-panel.js`](src/flux-panel.js) | Les salons de réglages des flux perso (un par VIP) |
| [`src/power.js`](src/power.js) | Marche / arrêt des bots et mode nuit (heure de Paris) |
| [`src/railway.js`](src/railway.js) | Les requêtes vers l'API de Railway (état, arrêt, relance d'un service) |
| [`src/vip.js`](src/vip.js) | Les flux perso des VIP : création et tri des cartes |
| [`src/free.js`](src/free.js) | Le salon gratuit : retard, volume limité, bilan périodique |
| [`src/router.js`](src/router.js) | L'aiguillage des cartes vers chaque salon |
| [`src/config.js`](src/config.js) | La lecture et la vérification des réglages |
| [`src/store.js`](src/store.js) | La mémoire sur disque |
| [`src/index.js`](src/index.js) | Le point d'entrée et les commandes |

Environ 5 600 lignes de code et 2 800 lignes de tests.

## Essayer

Il faut [Node.js](https://nodejs.org) 22 ou plus récent. Rien d'autre à installer.

```
git clone https://github.com/antoineMllt1/vinted-bot.git
cd vinted-bot
node --test
node . --dry-run
```

`--dry-run` lance la veille et affiche les alertes dans le terminal, sans Discord. Pour brancher un
salon, ajouter des marques, activer le salon de réglages ou héberger le bot :
**[guide d'utilisation](docs/guide.md)**.

## Limites et usage responsable

- Le bot utilise l'interface que le site vinted.fr utilise lui-même. Vinted peut la modifier ou la
  limiter à tout moment, et ses conditions d'utilisation ne prévoient pas ce genre d'usage automatisé.
  C'est un projet personnel et d'apprentissage : à chacun de voir avant de s'en servir.
- Une requête par seconde, jour et nuit, représente environ 86 000 requêtes par jour.
- Le bot signale des annonces. Il n'achète rien, n'écrit à personne et ne se connecte à aucun compte.
- Seul vinted.fr a été testé. La liste des rayons date de décembre 2026.

## À propos

Projet personnel réalisé en décembre 2026. J'ai défini le besoin, tranché les choix (vitesse,
annonces fraîches uniquement, seuil de remise, réglages depuis Discord, hébergement en ligne) et
testé le bot en conditions réelles.

<details>
<summary>English summary</summary>

A bot that watches Vinted (a second-hand marketplace) and posts to Discord the new listings from
25 brands priced at least 20 % below that brand's average, seconds after they appear.

- Works around the site's 2-minute search cache by varying the price ceiling by one cent per request.
- Estimates listing age from sequential listing ids, since responses carry no timestamp.
- Measures its own reference price per brand and category (trimmed mean over about 290 listings).
- Settings are changed from a Discord channel with menus, buttons and forms, applied without a restart.
- Node.js only, zero dependencies: the Discord REST and real-time gateway clients are hand-written.
- 159 offline tests. Hosted on Railway with a persistent volume.
- Read-only and anonymous. It backs off when the site refuses and never bypasses a protection.

</details>

## Licence

[MIT](LICENSE)
