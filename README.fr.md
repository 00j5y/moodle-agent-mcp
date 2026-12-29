<div align="center">

<h1>moodle-agent-mcp</h1>

<h3>Tes échéances, à portée de ton agent.</h3>

<p>Un connecteur non officiel entre Moodle et les agents IA.<br>
Il lit les dates de rendu de ton calendrier. Il n'écrit jamais sur Moodle.</p>

<p>
<img alt="Node.js 22.18 ou plus récent" src="https://img.shields.io/badge/Node.js-22.18%2B-0b0b12?style=flat-square">
<img alt="Serveur MCP" src="https://img.shields.io/badge/MCP-serveur-0b0b12?style=flat-square">
<img alt="Lecture seule" src="https://img.shields.io/badge/Moodle-lecture%20seule-0b0b12?style=flat-square">
<img alt="En développement" src="https://img.shields.io/badge/%C3%89tat-en%20d%C3%A9veloppement-c6b2ff?style=flat-square">
</p>

<p><a href="README.md"><b>English</b></a> · <b>Français</b></p>

<p><a href="#lecture-seule-par-construction">Lecture seule</a> · <a href="#brancher-ton-calendrier">Calendrier</a> · <a href="#ce-qui-reste-sur-ton-ordinateur">Tes données</a> · <a href="#compiler-soi-même">Compiler</a> · <a href="#état">État</a> · <a href="#licence">Licence</a></p>

</div>

> [!IMPORTANT]
> En développement, et pas sur npm : pour l'instant, il faut le compiler soi-même. Il n'a été essayé que sur un faux Moodle, jamais sur un vrai site.

## Lecture seule par construction

Aucun code ici ne rend un devoir, ne répond à un quiz, n'envoie de message ni n'inscrit à un cours. Les tests lancent le connecteur contre un faux Moodle, sur ta machine, qui note chaque requête et refuse tout ce qui sort d'une courte liste.

## Brancher ton calendrier

Ni compte ni mot de passe : le lien d'export du calendrier suffit.

1. Sur Moodle, ouvre le calendrier, puis **Importer ou exporter des calendriers**, puis **Exporter le calendrier**.
2. Choisis **Tous les événements** et **Les 60 prochains jours**, puis **URL du calendrier**, et copie l'adresse.
3. [Compile le connecteur](#compiler-soi-même), puis déclare-le à ton agent. Beaucoup acceptent cette forme :

```json
{
  "mcpServers": {
    "moodle": {
      "command": "node",
      "args": ["/chemin/vers/moodle-agent-mcp/dist/cli.js"],
      "env": {
        "MOODLE_AGENT_CALENDAR_URL": "https://moodle.example.org/calendar/export_execute.php?userid=1&authtoken=TA_CLE&preset_what=all&preset_time=recentupcoming",
        "MOODLE_AGENT_LANG": "fr"
      }
    }
  }
}
```

> [!WARNING]
> Toute personne qui a ce lien peut lire ton calendrier. Traite-le comme un mot de passe : les réglages de ton agent le contiennent maintenant, ne les partage pas.

Ton agent a alors trois outils :

| Outil                | Ce qu'il répond                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------- |
| `upcoming_deadlines` | Les dates à venir, sur 14 jours ou la période demandée                                        |
| `recent_changes`     | Les dates ajoutées, déplacées, renommées ou plus visibles, sur 7 jours ou la période demandée |
| `connection_status`  | Si le calendrier répond, et de quand datent les données                                       |

Une date qui quitte le calendrier n'est jamais dite annulée : Moodle n'explique pas pourquoi elle a disparu. Tant qu'un élément du calendrier est incompréhensible, les dates retirées ne peuvent pas être détectées : les réponses le disent, et une date absente de la dernière lecture est signalée comme non confirmée.

Les dates au-delà de la période exportée sont inconnues du connecteur, et chaque jour en fait apparaître de nouvelles. Avec le lien sur 60 jours de l'étape 2, elles sont distinguées de celles qui viennent d'être ajoutées. Quand rien ne permet de trancher, par exemple avec une autre période, la réponse dit que la date est peut-être nouvelle, ou pas.

| Réglage                     | Usage                                                              |
| --------------------------- | ------------------------------------------------------------------ |
| `MOODLE_AGENT_CALENDAR_URL` | Le lien d'export, en `https`                                       |
| `MOODLE_AGENT_TIMEZONE`     | Un nom comme `Europe/Paris`. Sans lui, le fuseau de ton ordinateur |
| `MOODLE_AGENT_LANG`         | `fr` pour le français, anglais sinon                               |

## Ce qui reste sur ton ordinateur

Les dates et leurs changements sont gardés dans un seul fichier, commun à tous tes agents. Sous Linux et macOS, il est fermé aux autres utilisateurs de l'ordinateur avant toute écriture. Le connecteur n'y écrit jamais le lien, ni dans ses messages. Moodle est interrogé au plus une fois toutes les 15 minutes, ou une minute après un échec, et seulement quand un agent pose une question.

| Système | Dossier                                                     |
| ------- | ----------------------------------------------------------- |
| Linux   | `~/.local/share/moodle-agent-mcp`, ou sous `$XDG_DATA_HOME` |
| macOS   | `~/Library/Application Support/moodle-agent-mcp`            |
| Windows | `%LOCALAPPDATA%\moodle-agent-mcp`                           |

Pour tout oublier, supprime ce dossier.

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

Après compilation, `node dist/cli.js` démarre le serveur MCP. Avec Node.js 22, un avertissement disant que SQLite est expérimental est normal.

</details>

## État

**Fonctionne aujourd'hui :** prochaines échéances et changements, à partir d'un lien d'export de calendrier.

**Pas encore là :** connexion, cours, documents et rappels.

## Licence

[MIT](LICENSE). Projet indépendant, ni affilié à Moodle ni approuvé par Moodle.
