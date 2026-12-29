<div align="center">

<h1>moodle-agent-mcp</h1>

<h3>Your deadlines, within your agent's reach.</h3>

<p>An unofficial connector between Moodle and AI agents.<br>
It will read your courses and due dates. It will never write to Moodle.</p>

<p>
<img alt="Node.js 22.18 or newer" src="https://img.shields.io/badge/Node.js-22.18%2B-0b0b12?style=flat-square">
<img alt="MCP server" src="https://img.shields.io/badge/MCP-server-0b0b12?style=flat-square">
<img alt="Read only" src="https://img.shields.io/badge/Moodle-read%20only-0b0b12?style=flat-square">
<img alt="In development" src="https://img.shields.io/badge/Status-in%20development-c6b2ff?style=flat-square">
</p>

<p><b>English</b> · <a href="README.fr.md"><b>Français</b></a></p>

<p><a href="#read-only-by-design">Read only</a> · <a href="#build-it-yourself">Build</a> · <a href="#status">Status</a> · <a href="#license">License</a></p>

</div>

> [!IMPORTANT]
> Nothing to install yet. This is the groundwork: the connector does not talk to a real Moodle site.

## Read only by design

No code here submits an assignment, answers a quiz, sends a message or joins a course. The tests run against a fake Moodle, on your machine, that refuses and logs anything outside a short list of allowed requests.

## Build it yourself

You need Node.js 22.18 or newer, and Git.

```sh
git clone https://github.com/00j5y/moodle-agent-mcp.git
cd moodle-agent-mcp
npm ci
npm test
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

After a build, `node dist/cli.js` starts the MCP server. Set `MOODLE_AGENT_LANG=fr` for French.

</details>

## Status

**Works today:** the MCP server starts and offers one tool, `connection_status`, which answers "not configured".

**Not there yet:** signing in, calendar, courses, documents and reminders.

## License

[MIT](LICENSE). An independent project, neither affiliated with nor endorsed by Moodle.
