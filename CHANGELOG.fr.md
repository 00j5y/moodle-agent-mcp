# Journal des versions

[English](CHANGELOG.md) · [Français](CHANGELOG.fr.md)

## 1.1.0

- **Une seule connexion :** `watch` et le démarrage automatique entretiennent la session Moodle tant que le site ne la coupe pas. Quand il la coupe, chaque destination reçoit un message avec la commande à lancer.
- **Dates sans lien de calendrier :** lues sur les pages du calendrier de Moodle une fois connecté. Un calendrier qui demande beaucoup de pages est lu moins souvent, pour ménager le site.
- **Serveur sans écran :** `signin --print-session` sur ton ordinateur, envoyé par un tube à `signin --from-stdin` sur le serveur.
- **Fuseau horaire :** `setup` et `watch` préviennent sur une machine réglée en UTC.

Avec `--key-file`, une session entretenue permet à qui lit tes fichiers d'utiliser ton compte plus longtemps : voir [Sécurité](SECURITY.fr.md#une-session-gardée-en-continu).

## 1.0.0

Première version, pour Linux, macOS et Windows, avec Node.js 22.18 ou plus récent.

- **Installation :** un guide qui demande tout dans l'ordre, et peut être arrêté puis relancé.
- **Dates :** les prochaines échéances et ce qui change, à partir du lien d'export d'un calendrier Moodle.
- **Cours :** le contenu d'un cours, ses documents et la consigne de ses devoirs, avec une session ou une clé Moodle. En lecture seule.
- **Rappels :** 7 jours, 2 jours et 3 heures avant chaque échéance, ou quand tu le choisis, dans ton agent et sur Discord, Slack, Telegram, mail, WhatsApp ou OpenBot.
- **Démarrage automatique :** des rappels qui partent sans fenêtre, de l'ouverture à la fermeture de ta session.
- **Agents :** Claude Code et Codex reliés en une commande, OpenBot en recopiant ce qui est montré.
- **Tes données :** des secrets chiffrés sur ton ordinateur, et une commande qui efface tout.

[État](README.fr.md#état) dit ce qui a été essayé, et ce qui ne l'a pas été.
