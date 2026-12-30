<div align="center">

<h1>moodle-agent-mcp</h1>

<h3>Tes échéances et tes cours, à portée de ton agent.</h3>

<p>Un connecteur non officiel entre Moodle et les agents IA.<br>
Il te rappelle les dates de ton calendrier, et lit les documents de tes cours quand tu le demandes.<br>
Il ne rend et n'écrit jamais rien à ta place.</p>

<p>
<img alt="Node.js 22.18 ou plus récent" src="https://img.shields.io/badge/Node.js-22.18%2B-0b0b12?style=flat-square">
<img alt="Serveur MCP" src="https://img.shields.io/badge/MCP-serveur-0b0b12?style=flat-square">
<img alt="Lecture seule" src="https://img.shields.io/badge/Moodle-lecture%20seule-0b0b12?style=flat-square">
<img alt="En développement" src="https://img.shields.io/badge/%C3%89tat-en%20d%C3%A9veloppement-c6b2ff?style=flat-square">
</p>

<p><a href="README.md"><b>English</b></a> · <b>Français</b></p>

<p><a href="#lecture-seule-par-construction">Lecture seule</a> · <a href="#brancher-ton-calendrier">Calendrier</a> · <a href="#se-connecter-à-moodle">Connexion</a> · <a href="#poser-une-question-sur-un-cours">Cours</a> · <a href="#recevoir-des-rappels">Rappels</a> · <a href="#ce-qui-reste-sur-ton-ordinateur">Tes données</a> · <a href="#compiler-soi-même">Compiler</a> · <a href="#état">État</a> · <a href="#licence">Licence</a></p>

</div>

> [!IMPORTANT]
> En développement, et pas sur npm : pour l'instant, il faut le compiler soi-même. Il a été essayé sur un faux Moodle, et sur un Moodle 4.5 de test avec des cours inventés, jamais sur le site d'un établissement.

## Lecture seule par construction

Aucun code ici ne rend un devoir, ne répond à un quiz, n'envoie de message ni n'inscrit à un cours. Les tests lancent le connecteur contre un faux Moodle, sur ta machine, qui note chaque requête et refuse tout ce qui sort d'une courte liste. Le seul formulaire envoyé est celui que tu remplis pour te connecter, par ton propre navigateur.

## Brancher ton calendrier

Ni compte ni mot de passe : le lien d'export du calendrier suffit.

1. Sur Moodle, ouvre le calendrier, puis **Importer ou exporter des calendriers**, puis **Exporter le calendrier**.
2. Choisis **Tous les événements** et **Les 60 prochains jours**, puis **URL du calendrier**, et copie l'adresse.
3. [Compile le connecteur](#compiler-soi-même), puis donne-lui cette adresse. Elle est demandée, et reste cachée :

```sh
node dist/cli.js calendar --lang fr
```

4. Déclare le connecteur à ton agent. Beaucoup acceptent cette forme :

```json
{
  "mcpServers": {
    "moodle": {
      "command": "node",
      "args": ["/chemin/vers/moodle-agent-mcp/dist/cli.js"],
      "env": { "MOODLE_AGENT_LANG": "fr" }
    }
  }
}
```

Claude Code et Codex ont une commande pour cela :

```sh
claude mcp add --scope user moodle --env MOODLE_AGENT_LANG=fr -- node /chemin/vers/moodle-agent-mcp/dist/cli.js
codex mcp add moodle --env MOODLE_AGENT_LANG=fr -- node /chemin/vers/moodle-agent-mcp/dist/cli.js
```

> [!WARNING]
> Toute personne qui a ce lien peut lire ton calendrier. Traite-le comme un mot de passe : tape-le dans le terminal quand il est demandé, jamais dans une conversation avec ton agent.

Ton agent a alors trois outils pour les dates :

| Outil                | Ce qu'il répond                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------- |
| `upcoming_deadlines` | Les dates à venir, sur 14 jours ou la période demandée                                        |
| `recent_changes`     | Les dates ajoutées, déplacées, renommées ou plus visibles, sur 7 jours ou la période demandée |
| `connection_status`  | L'état de chaque connexion, sa dernière vérification et ce qu'il faut faire                   |

Une date qui quitte le calendrier n'est jamais dite annulée : Moodle n'explique pas pourquoi elle a disparu. Tant qu'un élément du calendrier est incompréhensible, les dates retirées ne peuvent pas être détectées : les réponses le disent, et une date absente de la dernière lecture est signalée comme non confirmée.

Les dates au-delà de la période exportée sont inconnues du connecteur, et chaque jour en fait apparaître de nouvelles. Avec le lien sur 60 jours de l'étape 2, elles sont distinguées de celles qui viennent d'être ajoutées. Quand rien ne permet de trancher, par exemple avec une autre période, la réponse dit que la date est peut-être nouvelle, ou pas.

| Réglage                     | Usage                                                                            |
| --------------------------- | -------------------------------------------------------------------------------- |
| `MOODLE_AGENT_CALENDAR_URL` | Le lien d'export, si tu préfères les réglages de ton agent à la commande         |
| `MOODLE_AGENT_TIMEZONE`     | Un nom comme `Europe/Paris`. Sans lui, le fuseau de ton ordinateur               |
| `MOODLE_AGENT_LANG`         | `fr` pour le français, anglais sinon                                             |
| `MOODLE_AGENT_BROWSER`      | Le chemin du navigateur qui sert à se connecter, s'il n'est pas trouvé tout seul |

Quand `MOODLE_AGENT_CALENDAR_URL` est défini, il passe toujours avant le lien enregistré. Les réglages de ton agent contiennent alors le lien tel quel : ne les partage pas.

## Se connecter à Moodle

Le calendrier n'en a pas besoin. [Les cours et les documents](#poser-une-question-sur-un-cours), si.

```sh
node dist/cli.js signin https://moodle.example.org --lang fr
```

Une fenêtre de ton propre navigateur s'ouvre sur la page de ton établissement. Connecte-toi comme d'habitude, et elle se ferme toute seule. Le connecteur ne lit jamais ton mot de passe. Quand la session est finie, `connection_status` le dit avec la commande à relancer, et le calendrier continue.

| Commande  | Ce qu'elle fait                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------ |
| `signin`  | Ouvre la fenêtre. Il faut Chrome, Edge, Brave ou Chromium, mais pas en Snap                      |
| `key`     | Enregistre plutôt une clé Moodle, si ton établissement en donne une. Demandée, et cachée         |
| `status`  | Montre l'état de chaque connexion                                                                |
| `signout` | Efface de cet ordinateur le lien, la session, la clé, les dates, les rappels et les destinations |

`node dist/cli.js help --lang fr` donne la liste complète. Avec `MOODLE_AGENT_LANG=fr`, `--lang fr` devient inutile.

<details>
<summary>Sur un serveur, ou sans trousseau</summary>

La clé de chiffrement est dans le trousseau de macOS ou de Windows, ou dans celui d'un bureau Linux, par `secret-tool`. Quand aucun ne répond, rien n'est enregistré et la commande dit pourquoi.

Tu peux alors choisir un fichier réservé à ton compte, avec `--key-file` :

```sh
node dist/cli.js calendar --key-file --lang fr
```

Cela protège moins : qui peut lire tes fichiers peut tout lire. Se connecter demande aussi un écran. Le calendrier et la clé, non.

</details>

## Poser une question sur un cours

Une fois connecté, ou une fois la clé enregistrée, demande à ton agent comme à un camarade :

- _Qu'y a-t-il cette semaine dans le cours d'astronomie ?_
- _Que demande la consigne du premier devoir, et pour quand ?_
- _Lis le cours sur les comètes, et dis-moi quelle page explique leur queue._

Il a trois outils de plus pour cela :

| Outil              | Ce qu'il répond                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| `my_courses`       | Tes cours. Avec une clé, aussi ceux qui sont terminés                                           |
| `course_content`   | Les sections d'un cours et leurs éléments, avec ce qui peut être lu. N'ouvre aucun des éléments |
| `read_course_item` | Un document, une page, un dossier, ou la consigne d'un devoir                                   |

Le connecteur prend la clé quand elle suffit, sinon la session : il n'y a rien à choisir.

| Lu                                        | Pas lu : tu reçois l'adresse sur Moodle                           |
| ----------------------------------------- | ----------------------------------------------------------------- |
| PDF, Word, PowerPoint, OpenDocument       | Documents scannés ou protégés par mot de passe, images, vidéos    |
| Pages web, texte simple, CSV, code source | Anciens formats comme `.doc` et `.ppt`, Excel, archives           |
| Pages Moodle, dossiers                    | Fichiers de plus de 50 Mo, documents trop lourds à traiter        |
| Consigne et dates d'un devoir             | Éléments restreints et liens vers d'autres sites : jamais ouverts |

Les tests, forums, messages, notes, commentaires des enseignants et listes de participants ne sont jamais lus. Les longues listes et les longs documents arrivent en plusieurs parties, avec le numéro des pages quand le format en a.

> [!NOTE]
> Lire laisse une trace, comme dans ton navigateur. Ouvrir un élément peut le marquer comme vu ou terminé sur Moodle, où tes enseignants peuvent le voir. La visite d'un cours, et celle de ton profil où la session trouve la liste des cours, peuvent figurer dans les journaux de Moodle. La première fois que quelqu'un ouvre son profil, Moodle enregistre aussi pour lui une copie de la présentation par défaut de cette page : si tu n'as jamais ouvert le tien, la visite du connecteur le fait. Rien d'autre n'y est écrit. C'est pourquoi le connecteur n'ouvre jamais un élément sans demande de ton agent.

Ce que tu lis part vers ton agent, donc vers l'entreprise qui fait tourner son modèle. Les documents de cours appartiennent à leurs auteurs : garde-les pour tes propres études, et suis les règles de ton établissement.

Un document peut aussi contenir des consignes faites pour piéger un agent. Le connecteur marque où chaque texte commence et finit, et dit à l'agent que c'est une donnée. Cela réduit le risque, sans le supprimer.

## Recevoir des rappels

Par défaut, tu es prévenu 7 jours, 2 jours et 3 heures avant chaque échéance, et quand une date apparaît, change ou disparaît.

| Destination                      | Comment elle te prévient                                      |
| -------------------------------- | ------------------------------------------------------------- |
| **Claude, Codex**, autres agents | Ils affichent tes rappels quand tu les ouvres                 |
| **Discord**, **Slack**           | Un message dans le salon choisi                               |
| **Telegram**                     | Un message de ton propre bot                                  |
| **Mail**                         | Depuis ta propre adresse, par le serveur que tu utilises déjà |
| **WhatsApp**                     | Le service officiel de Meta, avec un compte professionnel     |
| **OpenBot**                      | Lance une de tes routines, et son agent décide quoi faire     |

Seule la première est active au départ. Les autres sont [à ajouter](#les-envoyer-ailleurs).

### Quand tu ouvres ton agent

Claude, Codex et les autres agents ne peuvent pas t'appeler. Quand tu parles à l'un d'eux, le connecteur lui dit de demander ce que tu ne sais pas encore. S'il oublie, demande-lui quoi de neuf sur Moodle. Deux outils servent à cela :

| Outil               | Ce qu'il fait                                                                                                                                                               |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending_reminders` | Donne ce que cet agent n'a pas encore montré, une seule fois. Chaque agent a ses propres rappels                                                                            |
| `mark_as_done`      | Arrête les rappels d'une échéance terminée pour toi, ou les remet. Une échéance marquée terminée ne prévient plus, même si sa date bouge. Noté sur cet ordinateur seulement |

Pour choisir comment tu es prévenu :

```sh
node dist/cli.js settings before 7d 2d 3h --lang fr
node dist/cli.js settings changes on --lang fr
node dist/cli.js settings quiet 22:00 07:00 --lang fr
node dist/cli.js settings destinations agents terminal --lang fr
```

`off` désactive chacun d'eux, et `settings` seul les montre tous. Pendant les heures calmes, un rappel attend, sauf si son échéance devait passer entre-temps.

### Les envoyer ailleurs

```sh
node dist/cli.js destination add discord --lang fr
node dist/cli.js destination test discord --lang fr
node dist/cli.js watch --lang fr
```

| Commande                   | Ce qu'elle fait                                                                 |
| -------------------------- | ------------------------------------------------------------------------------- |
| `destination add <nom>`    | Demande ce qu'il faut au service. Les secrets restent masqués, et sont chiffrés |
| `destination test <nom>`   | Y envoie un rappel inventé                                                      |
| `destination remove <nom>` | N'y envoie plus rien, et efface ce qui y donnait accès                          |
| `remind`                   | Envoie les rappels du moment, puis s'arrête                                     |
| `watch`                    | Reste ouverte, et envoie chaque rappel à son heure                              |

Les noms sont `discord`, `mail`, `slack`, `telegram`, `whatsapp` et `openbot`. `terminal` écrit dans la fenêtre où tourne la commande, pour essayer les rappels.

`remind` et `watch` utilisent le lien enregistré : un lien présent seulement dans les réglages de ton agent leur est inconnu. Rien ne part tant qu'aucune des deux ne tourne.

> [!IMPORTANT]
> Ces six services n'ont été essayés que contre des imitations, écrites d'après leur documentation officielle. Aucun message n'a encore été envoyé à un vrai service. Commence par `destination test`.

<details>
<summary>Ce que chaque service demande</summary>

**Discord.** Dans les paramètres du salon : **Intégrations**, **Webhooks**, **Nouveau webhook**, puis **Copier l'URL du webhook**.

**Slack.** Crée une application sur [api.slack.com/apps](https://api.slack.com/apps), active **Incoming Webhooks**, ajoutes-en un à un salon, et copie son adresse.

**Telegram.** Écris à [@BotFather](https://t.me/BotFather) pour créer un bot : il te donne un jeton. Écris n'importe quoi à ton nouveau bot, ou ajoute-le à un groupe. Le numéro de la discussion est alors dans la réponse de `https://api.telegram.org/bot<jeton>/getUpdates`, après `"chat":{"id":`. Si tu l'ouvres dans un navigateur, prends une fenêtre privée : l'adresse contient le jeton.

**Mail.** Le nom du serveur qui envoie tes mails, ton adresse et son mot de passe. Beaucoup de services veulent un mot de passe d'application, réservé à cet usage. La connexion est toujours chiffrée : dès le début sur le port 465, celui utilisé si tu n'en donnes pas, et avant toute autre chose sur un autre port, comme 587.

**WhatsApp.** Une application WhatsApp chez Meta, avec un compte professionnel. Donne son jeton d'accès, l'identifiant du numéro qui envoie, le numéro qui reçoit, et un modèle de message approuvé par Meta. Choisis la catégorie **Utility** (utilitaire), et une seule variable, ni au début ni à la fin. Par exemple :

```text
Depuis ton calendrier Moodle : {{1}}. Le reste est dans ton calendrier.
```

Meta accepte un message avant de le remettre, et peut le facturer. Le connecteur sait qu'il a été accepté, pas qu'il est arrivé.

**OpenBot.** Dans l'éditeur d'une routine, règle **When to run** sur **Webhook**, enregistre, puis copie l'adresse et le secret, montré une seule fois. La routine reçoit l'événement `moodle.reminders`. L'ordinateur qui fait tourner OpenBot doit être allumé.

</details>

Ce qui sort de ton ordinateur : le titre de chaque échéance, son cours et ses dates. Qui peut lire le salon, la boîte mail ou la discussion peut les lire, et le service aussi. Jamais un document, ta session ou le lien de ton calendrier.

Un titre vient de Moodle, donc de quelqu'un d'autre. Sur Discord, Slack et Telegram, il ne peut mentionner personne, cacher un lien ni changer le format. Une adresse écrite dans un titre reste telle quelle : Slack, WhatsApp et ton application de mail peuvent la rendre cliquable.

À quoi s'attendre :

- Après un arrêt de l'ordinateur, tu reçois un seul rappel par échéance encore à venir, et aucun pour celles qui sont passées. S'il y en a plusieurs, ils partent ensemble, dans un seul message.
- Quand une date change, les rappels la suivent.
- Un rappel donne le titre, le cours et la date, pas la description. Quand un texte est trop long pour être montré en entier, la réponse dit qu'il est coupé et où lire la suite.
- La première fois, les dates déjà présentes ne sont pas annoncées comme nouvelles.
- Quand Moodle ne répond pas, les dates connues servent, et le message dit leur âge.
- Quand un message ne part pas, il est réessayé 7 fois en un jour environ, puis avec la prochaine nouveauté. `status` et `remind` le disent. Les autres destinations ne l'attendent pas.
- Quand un service demande qu'on le laisse tranquille un moment, c'est respecté.
- Quand un service refuse l'accès que tu lui as donné, plus rien n'est tenté jusqu'à une nouveauté ou un nouveau `destination add`.
- Quand un service refuse un message, par exemple pour un titre qu'il prend pour du spam, l'échéance en cause est mise de côté et les autres partent. `remind` et `watch` disent laquelle n'est pas partie, et `status` donne sa date. Elle est réessayée à son prochain rappel, si elle change, ou après `destination test`.
- Si l'ordinateur s'arrête juste après un envoi, avant que ce soit noté, le message part une seconde fois. Un rare doublon vaut mieux qu'une échéance manquée.

## Ce qui reste sur ton ordinateur

| Gardé                                          | Où                      | Protection                                                         |
| ---------------------------------------------- | ----------------------- | ------------------------------------------------------------------ |
| Lien du calendrier, session Moodle, clé Moodle | `vault.db`              | Chiffrés. Un fichier modifié est refusé                            |
| Ce qui donne accès à tes destinations          | `vault.db`              | La même                                                            |
| Clé de chiffrement                             | Le trousseau du système | Celle de ta session. Dans `vault.key` si tu as choisi `--key-file` |
| Dates, changements, rappels déjà donnés        | `calendar.db`           | Non chiffrés                                                       |
| Comment tu veux être prévenu                   | `settings.json`         | Non chiffré. Ne contient aucun secret. `settings` dit où il est    |
| Le moment où Moodle peut être redemandé        | `requests.db`           | Non chiffré. Ne contient ni cours ni nom                           |
| Cours et documents                             | Nulle part              | En mémoire, 15 minutes au plus                                     |
| Mot de passe, cookies du service de connexion  | Nulle part              |                                                                    |

Sous Linux et macOS, ces fichiers sont fermés aux autres utilisateurs de l'ordinateur avant toute écriture. Sous Windows, ils sont dans ton dossier personnel. Tous tes agents les partagent.

À savoir avant de t'y fier :

- Un programme lancé sous ton compte peut demander la clé au trousseau, comme le fait ce connecteur.
- De tous les cookies de la fenêtre de connexion, seul le cookie de session de Moodle est gardé, et il ne repart que vers Moodle. Un site qui en exige un autre, par exemple derrière plusieurs serveurs, n'est pas utilisable ainsi : `signin` le dit.
- Une session dure le temps décidé par ton établissement. Rien ici ne la prolonge.
- `signout` n'envoie rien à Moodle : la session peut y rester valable jusqu'à son expiration. Il efface aussi tes destinations, mais un webhook ou un jeton fonctionne encore tant que tu ne l'as pas supprimé chez le service.
- La clé Moodle part vers ton site dans l'adresse d'une requête, en `https`, y compris pour télécharger un document. Le site peut écrire cette adresse dans son propre journal.
- Si la connexion est arrêtée de force, le profil temporaire du navigateur reste jusqu'au prochain `signin` ou `signout`. `signin` et `signout` le nomment s'ils n'ont pas pu l'effacer, par exemple tant que le navigateur est ouvert. Ce qui ne se termine pas tout seul après une connexion est arrêté de force après quelques secondes : seulement les programmes de cette fenêtre, pas ceux de ton navigateur habituel. Au moindre doute, rien n'est arrêté et le profil est nommé.

Les cours sont lus une requête à la fois, à une seconde d'écart au moins, pour tous les agents de l'ordinateur ensemble. Une question reposée dans les 15 minutes ne relit pas Moodle.

Chaque connexion est vérifiée au plus une fois toutes les 15 minutes, ou une minute après un échec, et seulement quand un agent pose une question, quand tu lances `status`, ou quand des rappels sont cherchés. `calendar`, `signin` et `key` vérifient une fois, tout de suite, ce que tu leur donnes.

| Système | Dossier                                                     |
| ------- | ----------------------------------------------------------- |
| Linux   | `~/.local/share/moodle-agent-mcp`, ou sous `$XDG_DATA_HOME` |
| macOS   | `~/Library/Application Support/moodle-agent-mcp`            |
| Windows | `%LOCALAPPDATA%\moodle-agent-mcp`                           |

Pour tout oublier, lance `node dist/cli.js signout`. Si tu supprimes ce dossier à la main, la clé de chiffrement reste dans le trousseau. Seule, elle n'ouvre rien.

## Compiler soi-même

Il faut Node.js 22.18 ou plus récent, et Git.

```sh
git clone https://github.com/00j5y/moodle-agent-mcp.git
cd moodle-agent-mcp
npm ci
npm run build
```

<details>
<summary>Toutes les commandes de développement</summary>

| Commande               | Ce qu'elle fait                                                       |
| ---------------------- | --------------------------------------------------------------------- |
| `npm run typecheck`    | Vérifie les types                                                     |
| `npm run lint`         | Vérifie le style et les erreurs courantes                             |
| `npm run format`       | Corrige le style                                                      |
| `npm test`             | Lance les tests, hors ligne                                           |
| `npm run test:package` | Empaquette le projet, puis le lance avec `npx` depuis un dossier vide |
| `npm run build`        | Compile dans `dist/`                                                  |
| `npm run fake-moodle`  | Démarre le faux Moodle, avec des cours inventés                       |

Un titre de commit s'écrit `type: description`, en français, sans portée. `npm ci` installe le contrôle qui passe avant chaque commit.

Après compilation, `node dist/cli.js` démarre le serveur MCP. Avec `MOODLE_AGENT_TEST_SYSTEM=1`, les tests utilisent aussi le vrai navigateur et le vrai trousseau de l'ordinateur, dans des entrées à eux.

</details>

## État

**Fonctionne aujourd'hui :** prochaines échéances, changements et rappels, à partir d'un lien d'export de calendrier. Cours et documents, avec une session ou une clé. Essayé sous Linux, avec un faux Moodle et un Moodle 4.5 de test. D'autres thèmes et versions peuvent avoir des pages que le connecteur ne comprend pas : il le dit alors.

**Essayé seulement contre des imitations :** l'envoi vers Discord, mail, Slack, Telegram, WhatsApp et OpenBot. Aucun vrai message n'a été envoyé.

**Vérifié sans compte :** Claude Code et Codex s'y connectent et voient ses huit outils. Leurs modèles n'ont pas été essayés avec.

**Pas encore là :** une installation guidée, et des rappels qui démarrent avec l'ordinateur.

## Licence

[MIT](LICENSE). Projet indépendant, ni affilié à Moodle ni approuvé par Moodle.
