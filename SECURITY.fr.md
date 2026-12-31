# Sécurité

[English](SECURITY.md) · [Français](SECURITY.fr.md)

Projet non officiel, sans lien avec Moodle. Une faille de Moodle lui-même se signale à [Moodle](https://moodledev.io/general/development/process/security), pas ici.

## Signaler une faille

Passe par l'onglet **Security** de ce dépôt, puis **Report a vulnerability** : seul le responsable du projet la voit. N'ouvre pas de ticket public pour cela.

Dis ce que tu as fait, ce qui s'est passé, et la version, le système et le Node.js utilisés. N'envoie jamais un vrai lien de calendrier, une session, une clé, un jeton ou un document de cours : un exemple inventé suffit. N'essaie rien sur le Moodle d'un établissement ni sur le compte de quelqu'un d'autre.

Seule la dernière version est corrigée.

## Ce qui est gardé, et où

Tout est sur ton ordinateur, dans deux dossiers de ton compte, plus ce qui dit à ton système de démarrer les rappels. [La liste des fichiers](README.fr.md#ce-qui-reste-sur-ton-ordinateur) dit lesquels sont chiffrés, et ce qui reste si tu les supprimes à la main.

- **Chiffrés avec AES-256-GCM :** le lien du calendrier, la session Moodle, la clé Moodle et ce qui donne accès à tes destinations.
- **La clé de chiffrement** est dans le trousseau de ton système. Avec `--key-file`, elle est dans le fichier `vault.key` : cela protège moins, car qui peut lire tes fichiers peut tout lire.
- **Non chiffrés :** ce que dit ton calendrier, tes réglages, et les chemins dont le démarrage automatique a besoin.
- **Lieux exacts :** `vault.key` et `settings.json` sont dans `~/.config/moodle-agent-mcp` sous Linux et macOS, ou sous `$XDG_CONFIG_HOME`, et dans `%APPDATA%\moodle-agent-mcp` sous Windows. Le reste est dans `~/.local/share/moodle-agent-mcp` sous Linux, ou sous `$XDG_DATA_HOME`, dans `~/Library/Application Support/moodle-agent-mcp` sous macOS, et dans `%LOCALAPPDATA%\moodle-agent-mcp` sous Windows.
- **Supprimés à la main :** sans ces deux dossiers, il reste la clé dans le trousseau, le démarrage automatique et les entrées de tes agents. Rien de cela ne donne accès à ton Moodle, sauf si tu as écrit `MOODLE_AGENT_CALENDAR_URL` dans les réglages d'un agent : ils contiennent alors le lien du calendrier. `signout` enlève le démarrage automatique même dans ce cas.
- **Jamais gardés :** ton mot de passe, les documents de cours, et les cookies de tout autre site que ton Moodle.

## Une session gardée en continu

`watch` et le démarrage automatique entretiennent la session Moodle jusqu'à ce que le site la coupe : des jours ou des semaines, au lieu de quelques heures. Avec `--key-file`, qui peut lire tes fichiers, une sauvegarde ou un disque du serveur peut déchiffrer cette session et **agir sur Moodle à ta place**, pas seulement lire : le connecteur n'écrit rien, mais le cookie n'est pas limité à la lecture. Avec un trousseau, un programme qui tourne sous ton compte peut faire de même.

- Pour y mettre fin : déconnecte-toi sur Moodle même, ou change de mot de passe si ton établissement coupe alors les sessions ouvertes. `signout` ne fait que l'effacer sur cette machine.
- N'utilise pas `--key-file` sur une machine que d'autres administrent ou dont tu ne maîtrises pas les sauvegardes.
- `signin --print-session` écrit la session seulement dans un tube, et ne garde rien : l'écran et une redirection vers un fichier sont refusés. Un programme au bout du tube pourrait encore l'écrire, et PowerShell fait passer `>` par son propre tube : envoie-la directement à SSH, nulle part ailleurs.
- Ton mot de passe et le cookie de la page de connexion de ton établissement ne sont jamais gardés.

## Ce qui sort de ton ordinateur

| Vers                            | Quoi                                                                                                      |
| ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Ton Moodle                      | Des requêtes qui ne font que lire, avec ton lien de calendrier, ta session ou ta clé                      |
| Ton agent                       | Ce que tu demandes : dates, cours et documents. Il peut les envoyer à l'entreprise qui fournit son modèle |
| Les destinations que tu ajoutes | Le titre, le cours et les dates d'une échéance                                                            |
| Qui que ce soit d'autre         | Rien. Ni statistiques, ni rapport d'erreur, ni serveur à nous                                             |

## De quoi il te protège

- **D'une page, d'un document ou d'un titre écrit pour piéger un agent.** Le texte est marqué comme une donnée, et aucun outil n'écrit sur Moodle. Cela réduit le risque sans le supprimer : l'agent a d'autres outils que les nôtres.
- **D'un document fait pour bloquer le connecteur.** Il est lu par un processus à part, avec des limites de temps, de mémoire et de taille.
- **D'un secret au mauvais endroit.** Il est tapé masqué, ou lu sur l'entrée standard, jamais pris dans une commande. Les réponses et les erreurs en sont nettoyées.
- **D'un autre utilisateur du même ordinateur.** Sous Linux et macOS, les fichiers lui sont fermés.

## De quoi il ne te protège pas

- **D'un programme lancé sous ton compte.** Il peut lire tes fichiers et demander la clé au trousseau, comme le fait ce connecteur.
- **D'un ordinateur contrôlé par quelqu'un d'autre**, ou d'un administrateur.
- **De ce que ton agent et tes destinations font** de ce qu'ils reçoivent.
- **De ta propre erreur avec le lien :** qui l'a peut lire ton calendrier, et Moodle n'a pas de bouton pour l'annuler.

Le lecteur de documents est un processus à part, avec des limites. Ce n'est pas un bac à sable.
