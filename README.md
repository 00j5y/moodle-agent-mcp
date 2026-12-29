<div align="center">

<h1>moodle-agent-mcp</h1>

<h3>Your deadlines, within your agent's reach.</h3>

<p>An unofficial connector between Moodle and AI agents.<br>
It reads the due dates in your calendar. It never writes to Moodle.</p>

<p>
<img alt="Node.js 22.18 or newer" src="https://img.shields.io/badge/Node.js-22.18%2B-0b0b12?style=flat-square">
<img alt="MCP server" src="https://img.shields.io/badge/MCP-server-0b0b12?style=flat-square">
<img alt="Read only" src="https://img.shields.io/badge/Moodle-read%20only-0b0b12?style=flat-square">
<img alt="In development" src="https://img.shields.io/badge/Status-in%20development-c6b2ff?style=flat-square">
</p>

<p><b>English</b> · <a href="README.fr.md"><b>Français</b></a></p>

<p><a href="#read-only-by-design">Read only</a> · <a href="#connect-your-calendar">Calendar</a> · <a href="#what-stays-on-your-computer">Your data</a> · <a href="#build-it-yourself">Build</a> · <a href="#status">Status</a> · <a href="#license">License</a></p>

</div>

> [!IMPORTANT]
> In development, and not on npm: for now you build it yourself. It has only been tried against a fake Moodle, never against a real site.

## Read only by design

No code here submits an assignment, answers a quiz, sends a message or joins a course. The tests run the connector against a fake Moodle, on your machine, that logs every request and refuses anything outside a short list.

## Connect your calendar

No account and no password: the calendar export link is enough.

1. On Moodle, open the calendar, then **Import or export calendars**, then **Export calendar**.
2. Choose **All events** and **Recent and next 60 days**, then **Get calendar URL**, and copy the address.
3. [Build the connector](#build-it-yourself), then declare it to your agent. Many of them take this form:

```json
{
  "mcpServers": {
    "moodle": {
      "command": "node",
      "args": ["/path/to/moodle-agent-mcp/dist/cli.js"],
      "env": {
        "MOODLE_AGENT_CALENDAR_URL": "https://moodle.example.org/calendar/export_execute.php?userid=1&authtoken=YOUR_KEY&preset_what=all&preset_time=recentupcoming"
      }
    }
  }
}
```

> [!WARNING]
> Anyone who has this link can read your calendar. Treat it like a password: your agent's settings now hold it, so do not share them.

Your agent then has three tools:

| Tool                 | What it answers                                                                         |
| -------------------- | --------------------------------------------------------------------------------------- |
| `upcoming_deadlines` | The coming dates, over 14 days or the period you ask for                                |
| `recent_changes`     | Dates added, moved, renamed or no longer visible, over 7 days or the period you ask for |
| `connection_status`  | Whether the calendar answers, and how old the data is                                   |

A date that leaves the calendar is never called cancelled: Moodle does not say why it went away. While an entry of the calendar cannot be understood, removed dates cannot be detected: the answers say so, and a date missing from the last reading is marked as not confirmed.

Dates further than the exported period are unknown to the connector, and every day brings some of them into view. With the 60-day link of step 2, they are told apart from the dates just added. When nothing settles it, for example with another period, the answer says that the date may be new or not.

| Setting                     | Use                                                             |
| --------------------------- | --------------------------------------------------------------- |
| `MOODLE_AGENT_CALENDAR_URL` | The export link, in `https`                                     |
| `MOODLE_AGENT_TIMEZONE`     | A name like `Europe/Paris`. Your computer's time zone if absent |
| `MOODLE_AGENT_LANG`         | `fr` for French, English otherwise                              |

## What stays on your computer

The dates and their changes are kept in one file, shared by all your agents. On Linux and macOS, it is closed to the other users of the computer before anything is written to it. The connector never writes the link there, nor in its messages. Moodle is asked at most once every 15 minutes, or one minute after a failure, and only when an agent asks a question.

| System  | Folder                                                       |
| ------- | ------------------------------------------------------------ |
| Linux   | `~/.local/share/moodle-agent-mcp`, or under `$XDG_DATA_HOME` |
| macOS   | `~/Library/Application Support/moodle-agent-mcp`             |
| Windows | `%LOCALAPPDATA%\moodle-agent-mcp`                            |

To forget everything, delete this folder.

## Build it yourself

You need Node.js 22.18 or newer, and Git.

```sh
git clone https://github.com/00j5y/moodle-agent-mcp.git
cd moodle-agent-mcp
npm ci
npm run build
```

<details>
<summary>All development commands</summary>

| Command                | What it does                                                    |
| ---------------------- | --------------------------------------------------------------- |
| `npm run typecheck`    | Checks the types                                                |
| `npm run lint`         | Checks style and common mistakes                                |
| `npm run format`       | Fixes the style                                                 |
| `npm test`             | Runs the tests, offline                                         |
| `npm run test:package` | Packs the project, then runs it with `npx` from an empty folder |
| `npm run build`        | Compiles to `dist/`                                             |
| `npm run fake-moodle`  | Starts the fake Moodle, with invented courses                   |

After a build, `node dist/cli.js` starts the MCP server. On Node.js 22, a warning about SQLite being experimental is normal.

</details>

## Status

**Works today:** upcoming deadlines and changes, from a calendar export link.

**Not there yet:** signing in, courses, documents and reminders.

## License

[MIT](LICENSE). An independent project, neither affiliated with nor endorsed by Moodle.
