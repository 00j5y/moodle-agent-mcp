# Changelog

[English](CHANGELOG.md) · [Français](CHANGELOG.fr.md)

## 1.1.0

- **Sign in once:** `watch` and the automatic start keep the Moodle session alive as long as the site does not cut it. When it does, each destination gets one message with the command to run.
- **Dates without a calendar link:** read from the calendar pages of Moodle once signed in. A calendar that takes many pages is read less often, to spare the site.
- **Server without a screen:** `signin --print-session` on your computer, piped to `signin --from-stdin` on the server.
- **Time zone:** `setup` and `watch` warn on a machine set to UTC.

With `--key-file`, a session kept alive lets whoever reads your files use your account for longer: see [Security](SECURITY.md#a-session-kept-alive).

## 1.0.0

First version, for Linux, macOS and Windows, with Node.js 22.18 or newer.

- **Installation:** a guide that asks for everything in order, and can be stopped and run again.
- **Dates:** the coming deadlines and what changes, from the export link of a Moodle calendar.
- **Courses:** the content of a course, its documents and the instructions of its assignments, with a session or a Moodle key. Read only.
- **Reminders:** 7 days, 2 days and 3 hours before each deadline, or when you choose, in your agent and on Discord, Slack, Telegram, mail, WhatsApp or OpenBot.
- **Automatic start:** reminders that leave without a window, from login to logout.
- **Agents:** Claude Code and Codex connected in one command, OpenBot by copying what is shown.
- **Your data:** secrets encrypted on your computer, and one command that erases everything.

[Status](README.md#status) says what has been tried, and what has not.
