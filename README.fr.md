<div align="center">

<h1>moodle-agent-mcp</h1>

<h3>Tes échéances, à portée de ton agent.</h3>

<p>Un connecteur non officiel entre Moodle et les agents IA.<br>
Il lira tes cours et tes dates de rendu. Il n'écrira jamais sur Moodle.</p>

<p>
<img alt="Node.js 22.18 ou plus récent" src="https://img.shields.io/badge/Node.js-22.18%2B-0b0b12?style=flat-square">
<img alt="Serveur MCP" src="https://img.shields.io/badge/MCP-serveur-0b0b12?style=flat-square">
<img alt="Lecture seule" src="https://img.shields.io/badge/Moodle-lecture%20seule-0b0b12?style=flat-square">
<img alt="En développement" src="https://img.shields.io/badge/%C3%89tat-en%20d%C3%A9veloppement-c6b2ff?style=flat-square">
</p>

<p><a href="README.md"><b>English</b></a> · <b>Français</b></p>

<p><a href="#lecture-seule-par-construction">Lecture seule</a> · <a href="#compiler-soi-même">Compiler</a> · <a href="#état">État</a> · <a href="#licence">Licence</a></p>

</div>

> [!IMPORTANT]
> Rien à installer pour l'instant. Ce sont les fondations : le connecteur ne parle pas encore à un vrai site Moodle.

## Lecture seule par construction

Aucun code ici ne rend un devoir, ne répond à un quiz, n'envoie de message ni n'inscrit à un cours. Les tests tournent contre un faux Moodle, sur ta machine, qui refuse et consigne tout ce qui sort d'une courte liste de requêtes autorisées.

## Compiler soi-même

Il faut Node.js 22.18 ou plus récent, et Git.

```sh
git clone https://github.com/00j5y/moodle-agent-mcp.git
cd moodle-agent-mcp
npm ci
npm test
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

Après compilation, `node dist/cli.js` démarre le serveur MCP. `MOODLE_AGENT_LANG=fr` le passe en français.

</details>

## État

**Fonctionne aujourd'hui :** le serveur MCP démarre et propose un outil, `connection_status`, qui répond « non configuré ».

**Pas encore là :** connexion, calendrier, cours, documents et rappels.

## Licence

[MIT](LICENSE). Projet indépendant, ni affilié à Moodle ni approuvé par Moodle.
