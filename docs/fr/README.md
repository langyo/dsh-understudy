<p align="center"><img src="https://raw.githubusercontent.com/celestia-island/celestia-island.github.io/main/res/logos/celestia.webp" alt="dsh-understudy" width="180"/></p>
<h1 align="center">dsh-understudy</h1>
<div align="center"><strong>Une politique d’épuisement d’offre pour les conversations DeepSeek Harness : passer à un autre modèle, ou attendre que la fenêtre de l’offre revienne.</strong></div>
<p align="center">
  <a href="../../LICENSE"><img alt="License: SySL-1.0" src="https://img.shields.io/badge/License-SySL--1.0-4c1"></a>
  <a href="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/dsh-understudy"><img alt="npm" src="https://img.shields.io/npm/v/dsh-understudy"></a>
</p>
<p align="center"><a href="../../README.md">English</a> · [简体中文](../zh-Hans/README.md) · [繁體中文](../zh-Hant/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · <strong>Français</strong> · [Español](../es/README.md) · [Русский](../ru/README.md) · [العربية](../ar/README.md)</p>

`dsh-understudy` est un plugin pour le profil web de [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`). Il surveille la fenêtre de quota d’une offre de codage (coding plan) et décide, pour chaque conversation, de ce qui se passe quand cette fenêtre s’épuise : descendre le couloir de repli — réordonnable — vers un modèle facturé à l’usage, ou garer la conversation jusqu’à ce que l’offre se réinitialise. Dans les deux cas, une conversation qui a quitté son modèle d’offre y retourne d’elle-même dès que l’offre se rétablit.

C’est la nouvelle maison de la politique d’épuisement d’offre livrée aujourd’hui dans `dsh-mobile-upgrade` ; une fois la séparation achevée, ce plugin ne portera plus que des correctifs d’interface mobile. La politique a été portée ici en TypeScript sans changement de comportement, et le travail nouveau commence par-dessus.

## Ce qui est livré

- **Politique d’épuisement d’offre** — un seul réglage décide de ce que devient chaque conversation (session principale comme sous-agent) quand l’offre s’épuise. Le traitement est déduit du couloir en vigueur, pas d’un second réglage : un couloir avec des routes **dégrade** le long de celui-ci (réordonnable par glisser-déposer), un couloir vide **garde** la conversation jusqu’à la réinitialisation de l’offre surveillée — un couloir vide toute la journée attend toute la journée. L’état de l’offre est lu dans les fenêtres coding-plan du cost-meter ; ses autres surfaces de quota (solde, quota go, solde personnalisé, quota de passerelle) ne sont pas consultées.
- **Retour automatique** — une conversation rétrogradée vers un modèle facturé à l’usage retourne au modèle sur lequel elle a démarré en une ronde au plus tard après le rétablissement de l’offre. Le choix est enregistré sur la session et survit à un redémarrage. Le retour est graduel : chaque ronde libère au plus `wakeBatch` conversations, pour qu’une offre rétablie ne soit pas frappée d’un seul coup.
- **Profils planifiés** — des profils nommés, avec fenêtres horaires (`21:00-07:00`, à cheval sur minuit ; une fenêtre dont le début égale la fin est **toute la journée**, et une fin de `24:00` est la dernière minute du jour), se relaient pour piloter le couloir ; le dernier ajouté l’emporte, et le couloir d’un profil est suivi de la partie du couloir toute-la-journée qu’il ne couvre pas. Un profil peut aussi porter deux conditions facultatives : `modelClasses` (il ne s’applique que si le modèle courant de la conversation correspond à l’une d’elles — le fournisseur égal, ou le nom du modèle ou de `provider/model` commençant par la classe, sans distinction de casse ; vide = tous les modèles) et `buckets` (la liste de fenêtres `provider:window` surveillées pendant que le profil est en vigueur, à la place de la liste globale ; vide = la liste globale `conversationModeBuckets`). Franchir une frontière entre périodes recalcule les conversations inactives une fois : une conversation qui attend l’offre est libérée quand la nouvelle période a un couloir, une conversation rétrogradée revient à son modèle d’offre et se gare quand le couloir se vide, et une conversation avec un tour en vol est laissée à son prochain tour.
- **Page Couloir de repli** (Plugins → Fallback lane → Settings) — le réglage de la politique, le mode de traitement déduit (état en lecture seule : un couloir vide attend, un couloir avec des routes dégrade), le couloir, les onglets et l’éditeur des profils, et l’état courant : chaque conversation encore sur un modèle facturé à l’usage (titre, route d’origine → route actuelle, depuis combien de temps), la file d’attente, une restauration manuelle du nombre choisi ou de tout, et un wake des conversations anormales.
- **Récupération au redémarrage** — un couloir rapide matérialise les conversations les plus récentes après un redémarrage et les remet à la politique, tandis qu’un balayage borné des journaux persistés adopte les épisodes de rétrogradation que le redémarrage a rendus orphelins.
- **Entrées de modèle de repli** (le menu de modèles à côté du composeur) — trois entrées sous l’entrée d’équipe d’agents : un réglage « utiliser le modèle de repli » qui rétrograde cette session dès maintenant ou la remet dès maintenant, à tout moment, et une ligne de modèle dont le libellé bascule avec ce réglage — elle nomme le modèle de repli tant que rien n’est rétrogradé et le modèle d’origine dès qu’un épisode est ouvert — ouvrant la même liste de modèles que le menu « plus de modèles » de l’hôte. La ligne que vous modifiez est toujours le côté qui n’est PAS en cours, donc choisir un modèle ne dérange jamais celui qui tourne, et un changement survit à un redémarrage grâce aux enregistrements de la session. Une troisième ligne à leurs côtés — la touche lecture d’auto-continuation — met en file une demande de « continuer » quand la session est inactive et se masque pendant qu’elle tourne ; elle reprend les mots du plugin d’auto-continuation, par le même chemin de message en file.
- **Bras DS Bot** (une barre de modèle sous le compositeur DS Bot) — DS Bot masque le menu de modèle de l'hôte ; sur ses pages, le même interrupteur, la même ligne de valeur et la même touche de lecture prennent place dans une barre compacte sous la carte de saisie : le modèle en cours avec son état (forfait / repli / attente de réinitialisation), l'interrupteur「utiliser le modèle de repli」, la ligne repli／original qui ouvre la liste de modèles de l'hôte, et la touche continuer. Les mêmes deux écritures que les lignes du menu, rien de plus ; le modèle propre à un Bot se change toujours dans son panneau de détails. Aucune autre page n'est touchée (la barre n'y dessine rien).
- **Limites de débit ordinaires** ont leur propre recul — des échecs consécutifs doublent le délai jusqu’à une minute, et un tour sain l’efface — pour qu’une tempête soutenue ralentisse d’elle-même au lieu de frapper à rythme fixe.
- La page est dessinée avec le kit UI propre à l’hôte (`@deepseek-ai/dsh-client-ui-primitives`), pour s’accorder à la page de greffon qui l’héberge ; sans ce kit, elle retombe sur des contrôles natifs équivalents.

## Démarrage rapide

Installez le plugin depuis npm (cela récupère aussi le bundle client et le manifest de patch que l’hôte charge) :

```sh

dsh plugin --profile web add dsh-understudy

```

Redémarrez `dsh web`, puis ouvrez Plugins → Fallback lane → Settings.

## État

- **Fait.** La politique, ses outils d’exploitation (wake, revive, archive, unarchive, rename, brief) et sa page de réglages, portés depuis `dsh-mobile-upgrade` à `01926ec`. Au premier démarrage, les réglages que vous y aviez faits sont importés et la politique de ce plugin est désactivée. La détection du mode depuis le couloir en vigueur et le recalcul au changement d’horaire sont faits.
- **Pas fait.** Rien pour l’instant.

## Documentation

- [English](../../README.md)
- [简体中文](../zh-Hans/README.md)
- [繁體中文](../zh-Hant/README.md)
- [日本語](../ja/README.md)
- [한국어](../ko/README.md)
- [Español](../es/README.md)
- [Русский](../ru/README.md)
- [العربية](../ar/README.md)

## Développement

```sh
npm ci
npm run check
```

`npm run check` enchaîne quatre portes : les vérifications du manifeste (`scripts/check_manifest.py`), les vérifications des sources (`scripts/check_sources.ts`, qui lit l’AST TypeScript au lieu de chercher du texte), la porte de reconstruction-comparaison (`scripts/check_build.py`, qui type aussi : le `dist/` commité doit égaler ce que les sources compilent, octet pour octet) et les suites de tests (`tests/smoke.ts` exécute les deux moitiés comme l’hôte les charge ; `tests/engine.ts` pilote le moteur avec une horloge et un hôte simulés ; `tests/client-pins.ts` exécute les vraies fonctions de la page de réglages découpées hors des sources ; `tests/legacy-takeover.ts` pilote la reprise des réglages contre une face settings simulée). Rien dans `check` ne réécrit `dist/` : après avoir changé une source, lancez `npm run build` et commitez sa sortie. Node 24 ou plus récent est requis : les tests sont en TypeScript et tournent sur le décapage de types propre à Node. Les scripts de ce dépôt sont en Python 3 ou TypeScript ; les fichiers `.js` n’apparaissent que sous `dist/`, comme artefacts de build.

## Configuration

| Clé | Défaut | Sens |
|---|---|---|
| `conversationModeEnabled` | `true` | Le réglage de la politique |
| `conversationModeLane` | deux routes GLM et DeepSeek | Le couloir toute-la-journée, une `provider/model[/effort]` par ligne ; peut être vide — un couloir vide (ou vide dans la fenêtre d’un profil) signifie attendre l’offre |
| `conversationModeProfiles` | vide | JSON `[{ name, windows[], lane, modelClasses[], buckets[] }]` ; le dernier profil ajouté dont la fenêtre correspond (et dont les `modelClasses`, quand ils sont posés, admettent le modèle courant de la conversation) l’emporte. Une fenêtre avec début et fin égaux est toute la journée ; une fin de `24:00` est la dernière minute du jour. Les `modelClasses` correspondent par fournisseur égal ou par nom de modèle / `provider/model` commençant par la classe (sans distinction de casse) ; vide = tous les modèles. Les `buckets` sont les fenêtres `provider:window` surveillées pendant que le profil est en vigueur ; vide = la liste globale `conversationModeBuckets` |
| `conversationModeBuckets` | `zai:fiveHour` | Les fenêtres d’offre surveillées, une `provider:window` par ligne |
| `conversationModeWakeBatch` | `1` | Conversations libérées par ronde (1–20) |
| `conversationModeWakeIntervalMs` | `4000` | Pause entre les rondes (250–600000 ms) |
| `conversationModeResumeText` | vide | Le texte envoyé pour reprendre une conversation garée ; vide = la formulation intégrée |
| `conversationModeBootFastLane` | `true` | Matérialiser d’abord les conversations récentes après un redémarrage |
| `conversationModeReviveWindowMin` | `720` | Minutes après un redémarrage pendant lesquelles une conversation compte comme active avant lui |

Un profil qui a encore `dsh-mobile-upgrade` installé : au démarrage qui ne trouve aucune clé de politique sur la ligne de ce plugin (son premier dans ce profil), ce plugin importe les clés de politique que vous y avez posées, et à chaque démarrage il désactive la politique de ce plugin — deux moteurs sur un profil rétrograderaient et libéreraient les mêmes conversations deux fois. L’import n’arrive qu’une fois : ensuite, une clé effacée ici reste effacée. Un import manqué laisse l’ancien plugin tourner et est signalé. Faites-le avant de monter `dsh-mobile-upgrade` vers une version sans la politique — une fois que ce plugin a retiré les clés de son schéma, l’hôte ne les affiche plus et il n’y a plus rien à importer. `GET /plugins/dsh-understudy/conversation-mode/state` rapporte sous `legacyTakeover` ce que le dernier démarrage a fait.

## Licence

Publié sous [Synthetic Source License 1.0](../../LICENSE) (SySL-1.0).

> NOTICE: This software includes code generated by artificial intelligence. See the LICENSE file for the Synthetic Source License terms, including model disclosure requirements.

## Le nom

Une understudy est la doublure du théâtre : quand la tête d’affiche ne peut plus continuer, la doublure monte sur scène, et rend le rôle dès que la titulaire revient. C’est toute la politique en un mot — un modèle de repli porte la conversation pendant que le modèle d’offre est indisponible, et la lui rend quand l’offre se rétablit.