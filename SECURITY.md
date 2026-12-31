# Security

[English](SECURITY.md) · [Français](SECURITY.fr.md)

An unofficial project, not affiliated with Moodle. A flaw of Moodle itself goes to [Moodle](https://moodledev.io/general/development/process/security), not here.

## Report a flaw

Use the **Security** tab of this repository, then **Report a vulnerability**: only the maintainer sees it. Please do not open a public issue for it.

Say what you did, what happened, and the version, system and Node.js you use. Never send a real calendar link, session, key, token or course document: an invented example is enough. Do not try anything on the Moodle of an institution or on the account of someone else.

Only the latest version gets fixes.

## What is kept, and where

Everything is on your computer, in two folders of your account, plus what tells your system to start the reminders. [The list of files](README.md#what-stays-on-your-computer) says which are encrypted, and what stays if you delete them by hand.

- **Encrypted with AES-256-GCM:** the calendar link, the Moodle session, the Moodle key and what gives access to your destinations.
- **The encryption key** is in the keychain of your system. With `--key-file`, it is in the file `vault.key`: this protects less, since whoever can read your files can read everything.
- **Not encrypted:** what your calendar says, your settings, and the paths that the automatic start needs.
- **Exact places:** `vault.key` and `settings.json` are in `~/.config/moodle-agent-mcp` on Linux and macOS, or under `$XDG_CONFIG_HOME`, and in `%APPDATA%\moodle-agent-mcp` on Windows. The rest is in `~/.local/share/moodle-agent-mcp` on Linux, or under `$XDG_DATA_HOME`, in `~/Library/Application Support/moodle-agent-mcp` on macOS, and in `%LOCALAPPDATA%\moodle-agent-mcp` on Windows.
- **Deleted by hand:** without these two folders, the key in the keychain, the automatic start and the entries of your agents stay. None of them gives access to your Moodle, unless you wrote `MOODLE_AGENT_CALENDAR_URL` in the settings of an agent: they hold the calendar link then. `signout` removes the automatic start even then.
- **Never kept:** your password, course documents, and the cookies of any site other than your Moodle.

## A session kept alive

`watch` and the automatic start keep the Moodle session alive until the site ends it: days or weeks, instead of hours. With `--key-file`, whoever can read your files, a backup or a disk of the server can decrypt that session and **act on Moodle as you**, not only read: the connector writes nothing, but the cookie itself is not limited to reading. With a keychain, a program that runs under your account can do the same.

- To end it: sign out on Moodle itself, or change your password if your institution then ends the open sessions. `signout` only erases it on this machine.
- Do not use `--key-file` on a machine that others administer or whose backups you do not control.
- `signin --print-session` writes the session to a pipe only, and keeps nothing: the screen and a file redirect are refused. A program at the other end of the pipe could still write it down, and PowerShell passes `>` through a pipe of its own: send it straight to SSH, nowhere else.
- Your password and the cookie of your institution's sign-on page are never kept.

## What leaves your computer

| To                            | What                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------ |
| Your Moodle                   | Requests that only read, with your calendar link, your session or your key                       |
| Your agent                    | What you ask for: dates, courses and documents. It can send them to the company behind its model |
| The destinations that you add | The title, the course and the dates of a deadline                                                |
| Anyone else                   | Nothing. No statistics, no crash report, no server of ours                                       |

## What it protects you from

- **A page, a document or a title written to trick an agent.** The text is marked as data, and no tool can write on Moodle. This lowers the risk without removing it: the agent has other tools than ours.
- **A document made to block the connector.** It is read by a separate process, with limits of time, memory and size.
- **A secret in the wrong place.** It is typed hidden, or read from standard input, never taken from a command. Answers and errors are cleaned of it.
- **Another user of the same computer.** On Linux and macOS, the files are closed to them.

## What it does not protect you from

- **A program that runs under your account.** It can read your files and ask the keychain for the key, as this connector does.
- **A computer that someone else controls**, or an administrator.
- **What your agent and your destinations do** with what they receive.
- **Your own mistake with the link:** whoever has it can read your calendar, and Moodle has no button to cancel it.

The reader of documents is a separate process with limits. It is not a sandbox.
