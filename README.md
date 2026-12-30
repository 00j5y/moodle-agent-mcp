<div align="center">

<h1>moodle-agent-mcp</h1>

<h3>Your deadlines and courses, within your agent's reach.</h3>

<p>An unofficial connector between Moodle and AI agents.<br>
It reminds you of the dates in your calendar, and reads the documents of your courses when you ask.<br>
It never submits or writes anything for you.</p>

<p>
<img alt="Node.js 22.18 or newer" src="https://img.shields.io/badge/Node.js-22.18%2B-0b0b12?style=flat-square">
<img alt="MCP server" src="https://img.shields.io/badge/MCP-server-0b0b12?style=flat-square">
<img alt="Read only" src="https://img.shields.io/badge/Moodle-read%20only-0b0b12?style=flat-square">
<img alt="In development" src="https://img.shields.io/badge/Status-in%20development-c6b2ff?style=flat-square">
</p>

<p><b>English</b> · <a href="README.fr.md"><b>Français</b></a></p>

<p><a href="#read-only-by-design">Read only</a> · <a href="#connect-your-calendar">Calendar</a> · <a href="#sign-in-to-moodle">Sign-in</a> · <a href="#ask-about-a-course">Courses</a> · <a href="#get-reminders">Reminders</a> · <a href="#what-stays-on-your-computer">Your data</a> · <a href="#build-it-yourself">Build</a> · <a href="#status">Status</a> · <a href="#license">License</a></p>

</div>

> [!IMPORTANT]
> In development, and not on npm: for now you build it yourself. It has been tried against a fake Moodle, and against a test Moodle 4.5 with invented courses, never against the site of an institution.

## Read only by design

No code here submits an assignment, answers a quiz, sends a message or joins a course. The tests run the connector against a fake Moodle, on your machine, that logs every request and refuses anything outside a short list. The only form ever sent is the one you fill in to sign in, by your own browser.

## Connect your calendar

No account and no password: the calendar export link is enough.

1. On Moodle, open the calendar, then **Import or export calendars**, then **Export calendar**.
2. Choose **All events** and **Recent and next 60 days**, then **Get calendar URL**, and copy the address.
3. [Build the connector](#build-it-yourself), then give it this address. It is asked for, and stays hidden:

```sh
node dist/cli.js calendar
```

4. Declare the connector to your agent. Many of them take this form:

```json
{
  "mcpServers": {
    "moodle": {
      "command": "node",
      "args": ["/path/to/moodle-agent-mcp/dist/cli.js"]
    }
  }
}
```

Claude Code and Codex have a command for it:

```sh
claude mcp add --scope user moodle -- node /path/to/moodle-agent-mcp/dist/cli.js
codex mcp add moodle -- node /path/to/moodle-agent-mcp/dist/cli.js
```

> [!WARNING]
> Anyone who has this link can read your calendar. Treat it like a password: type it in the terminal when asked, never in a chat with your agent.

Your agent then has three tools for dates:

| Tool                 | What it answers                                                                         |
| -------------------- | --------------------------------------------------------------------------------------- |
| `upcoming_deadlines` | The coming dates, over 14 days or the period you ask for                                |
| `recent_changes`     | Dates added, moved, renamed or no longer visible, over 7 days or the period you ask for |
| `connection_status`  | The state of each connection, when it was last checked and what to do                   |

A date that leaves the calendar is never called cancelled: Moodle does not say why it went away. While an entry of the calendar cannot be understood, removed dates cannot be detected: the answers say so, and a date missing from the last reading is marked as not confirmed.

Dates further than the exported period are unknown to the connector, and every day brings some of them into view. With the 60-day link of step 2, they are told apart from the dates just added. When nothing settles it, for example with another period, the answer says that the date may be new or not.

| Setting                     | Use                                                                        |
| --------------------------- | -------------------------------------------------------------------------- |
| `MOODLE_AGENT_CALENDAR_URL` | The export link, when you prefer the settings of your agent to the command |
| `MOODLE_AGENT_TIMEZONE`     | A name like `Europe/Paris`. Your computer's time zone if absent            |
| `MOODLE_AGENT_LANG`         | `fr` for French, English otherwise                                         |
| `MOODLE_AGENT_BROWSER`      | The path of the browser to sign in with, when it is not found by itself    |

When `MOODLE_AGENT_CALENDAR_URL` is set, it always comes before the saved link. Your agent's settings then hold the link as it is: do not share them.

## Sign in to Moodle

The calendar does not need it. [Courses and documents](#ask-about-a-course) do.

```sh
node dist/cli.js signin https://moodle.example.org
```

A window of your own browser opens on your institution's page. Sign in there as usual, and it closes by itself. The connector never reads your password. When the session is over, `connection_status` says so with the command to run again, and the calendar goes on.

| Command   | What it does                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `signin`  | Opens the window. Needs Chrome, Edge, Brave or Chromium, but not from a Snap                            |
| `key`     | Sets a Moodle key instead, if your institution gives one. Asked for, and hidden                         |
| `status`  | Shows the state of each connection                                                                      |
| `signout` | Erases the link, the session, the key, the dates, the reminders and the destinations from this computer |

`node dist/cli.js help` lists everything, and `--lang fr` answers in French.

<details>
<summary>On a server, or without a keychain</summary>

The encryption key lives in the keychain of macOS or Windows, or in the keyring of a Linux desktop, reached with `secret-tool`. When none answers, nothing is saved and the command says why.

You can then choose a file reserved to your account, with `--key-file`:

```sh
node dist/cli.js calendar --key-file
```

It protects less: whoever can read your files can read everything. Signing in also needs a screen. The calendar and the key do not.

</details>

## Ask about a course

Once you are signed in, or once a key is set, ask your agent as you would ask a classmate:

- _What is in the astronomy course this week?_
- _What do the instructions of the first assignment ask for, and by when?_
- _Read the lecture on comets, and tell me which page explains their tail._

It has three more tools for that:

| Tool               | What it answers                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------ |
| `my_courses`       | Your courses. With a key, also which ones are over                                         |
| `course_content`   | The sections of one course and their items, with what can be read. Opens none of the items |
| `read_course_item` | One document, page or folder, or the instructions of an assignment                         |

The connector uses the key when it is enough, otherwise the session: there is nothing to choose.

| Read                                    | Not read: you get the address on Moodle                  |
| --------------------------------------- | -------------------------------------------------------- |
| PDF, Word, PowerPoint, OpenDocument     | Scanned or password-protected documents, images, videos  |
| Web pages, plain text, CSV, source code | Older formats such as `.doc` and `.ppt`, Excel, archives |
| Moodle pages, folders                   | Files over 50 MB, documents too heavy to process         |
| Assignment instructions and dates       | Restricted items, and links to other sites: never opened |

Quizzes, forums, messages, grades, comments of teachers and lists of participants are never read. Long lists and documents come in parts, with page numbers when the format has them.

> [!NOTE]
> Reading leaves a trace, as in your browser. Opening an item can mark it as seen or completed on Moodle, where your teachers can see it. The visit of a course, and of your profile where the session finds the list of courses, can be in Moodle's logs. The first time anyone opens their profile, Moodle also saves a copy of the default layout of that page for them: if you have never opened yours, the connector's visit does it. Nothing else is written there. This is why the connector never opens an item unless your agent asks for it.

What you read goes to your agent, so to the company that runs its model. Course documents belong to those who wrote them: keep them for your own studies, and follow the rules of your institution.

A document can also hold instructions meant to trick an agent. The connector marks where each text starts and ends, and tells the agent that it is data. This reduces the risk without removing it.

## Get reminders

By default, you are told 7 days, 2 days and 3 hours before each deadline, and when a date appears, moves or goes away.

| Destination                     | How it reaches you                                          |
| ------------------------------- | ----------------------------------------------------------- |
| **Claude, Codex**, other agents | They show your reminders when you open them                 |
| **Discord**, **Slack**          | A message in the channel you chose                          |
| **Telegram**                    | A message from your own bot                                 |
| **Mail**                        | From your own address, by the server you already use        |
| **WhatsApp**                    | The official service of Meta, with a business account       |
| **OpenBot**                     | Starts a routine of yours, and its agent decides what to do |

Only the first is on from the start. The others are [yours to add](#send-them-somewhere-else).

### When you open your agent

Claude, Codex and other agents cannot call you. When you talk to one, the connector tells it to ask for what you have not been told yet. If it forgets, ask it what is new on Moodle. Two tools do it:

| Tool                | What it does                                                                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending_reminders` | Gives what this agent has not shown yet, once. Each agent has its own reminders                                                                                              |
| `mark_as_done`      | Stops the reminders of a deadline you are done with, or brings them back. A deadline marked as done gives no more alert, even if its date moves. Noted on this computer only |

To choose how you are reminded:

```sh
node dist/cli.js settings before 7d 2d 3h
node dist/cli.js settings changes on
node dist/cli.js settings quiet 22:00 07:00
node dist/cli.js settings destinations agents terminal
```

`off` turns any of them off, and `settings` alone shows them all. During quiet hours, a reminder waits, unless its deadline would be over by then.

### Send them somewhere else

```sh
node dist/cli.js destination add discord
node dist/cli.js destination test discord
node dist/cli.js watch
```

| Command                     | What it does                                                           |
| --------------------------- | ---------------------------------------------------------------------- |
| `destination add <name>`    | Asks for what the service needs. Secrets stay hidden, and go encrypted |
| `destination test <name>`   | Sends an invented reminder there                                       |
| `destination remove <name>` | Sends nothing there any more, and erases what gave access to it        |
| `remind`                    | Sends the reminders that are due, then stops                           |
| `watch`                     | Stays open, and sends each reminder when it is due                     |

The names are `discord`, `mail`, `slack`, `telegram`, `whatsapp` and `openbot`. `terminal` writes in the window the command runs in, to try reminders out.

`remind` and `watch` use the saved link: one that is only in the settings of your agent is unknown to them. Nothing leaves while neither is running.

> [!IMPORTANT]
> These six services have only been tried against imitations of them, written from their official documentation. No message has been sent to a real one yet. Start with `destination test`.

<details>
<summary>What each service asks for</summary>

**Discord.** In the settings of the channel: **Integrations**, **Webhooks**, **New Webhook**, then **Copy Webhook URL**.

**Slack.** Create an app at [api.slack.com/apps](https://api.slack.com/apps), turn on **Incoming Webhooks**, add one to a channel, and copy its address.

**Telegram.** Write to [@BotFather](https://t.me/BotFather) to create a bot: it gives you a token. Write anything to your new bot, or add it to a group. The number of the chat is then in the answer of `https://api.telegram.org/bot<token>/getUpdates`, after `"chat":{"id":`. If you open it in a browser, use a private window: the address holds the token.

**Mail.** The name of the server that sends your mail, your address and its password. Many services want an app password, made for this use only. The connection is always encrypted: from the start on port 465, the one used if you give none, and before anything else is said on another port, such as 587.

**WhatsApp.** A WhatsApp app at Meta, with a business account. Give its access token, the phone number ID of the sender, the number that receives, and a template that Meta has approved. Choose the **Utility** category, and one single variable, which is neither at the start nor at the end. For example:

```text
From your Moodle calendar: {{1}}. See your calendar for the rest.
```

Meta accepts a message before it is delivered, and can bill it. The connector knows that it was accepted, not that it arrived.

**OpenBot.** In the editor of a routine, set **When to run** to **Webhook**, save, and copy the address and the secret, shown only once. The routine receives the event `moodle.reminders`. The computer that runs OpenBot must be on.

</details>

What leaves your computer is the title of each deadline, its course and its dates. Whoever can read the channel, the mailbox or the chat can read them, and so can the service. Never a document, your session or your calendar link.

A title comes from Moodle, so from someone else. On Discord, Slack and Telegram, it cannot mention anyone, hide a link or change the format. An address written in a title stays as it is: Slack, WhatsApp and your mail app can make it clickable.

What to expect:

- After a computer was off, you get one reminder for each deadline still to come, and none for those that are over. Several leave together, in one message.
- When a date moves, the reminders follow it.
- A reminder gives the title, the course and the date, not the description. When a text is too long to be shown whole, the answer says that it is cut and where to read the rest.
- The first time, the dates already there are not announced as new.
- When Moodle does not answer, the known dates are used, and the message says how old they are.
- When a message does not leave, it is tried again 7 times over about a day, then with the next piece of news. `status` and `remind` say so. The other destinations do not wait for it.
- When a service asks to be left alone for a while, it is.
- When a service refuses the access you gave it, nothing more is tried until there is something new or you run `destination add` again.
- When a service refuses one message, for instance because of a title it takes for spam, the deadline concerned is set aside and the others leave. `remind` and `watch` say which one did not leave, and `status` gives its date. It is tried again with its next reminder, if it changes, or after `destination test`.
- If the computer stops right after a message left, before it was noted, the message leaves a second time. A rare double is better than a missed deadline.

## What stays on your computer

| Kept                                      | Where                | Protection                                                     |
| ----------------------------------------- | -------------------- | -------------------------------------------------------------- |
| Calendar link, Moodle session, Moodle key | `vault.db`           | Encrypted. A changed file is refused                           |
| What gives access to your destinations    | `vault.db`           | The same                                                       |
| Encryption key                            | Your system keychain | That of your session. In `vault.key` if you chose `--key-file` |
| Dates, changes, reminders already given   | `calendar.db`        | Not encrypted                                                  |
| How you want to be reminded               | `settings.json`      | Not encrypted. Holds no secret. `settings` says where it is    |
| When Moodle can be asked again            | `requests.db`        | Not encrypted. Holds no course and no name                     |
| Courses and documents                     | Nowhere              | In memory, 15 minutes at most                                  |
| Password, cookies of the sign-on service  | Nowhere              |                                                                |

On Linux and macOS, these files are closed to the other users of the computer before anything is written to them. On Windows, they are in your own user folder. All your agents share them.

What to know before you rely on it:

- A program that runs under your account can ask the keychain for the key, as this connector does.
- Of all the cookies in the sign-in window, only the session cookie of Moodle is kept, and it goes back to Moodle alone. A site that wants another one, for example behind several servers, cannot be used this way: `signin` says so.
- A session lasts as long as your institution decides. Nothing here makes it last longer.
- `signout` sends nothing to Moodle: the session can stay valid there until it expires. It also erases your destinations, but a webhook or a token still works until you delete it at the service.
- The Moodle key goes to your site in the address of a request, over `https`, also to download a document. The site can write that address in its own log.
- If the sign-in is stopped by force, the temporary profile of the browser stays until the next `signin` or `signout`. `signin` and `signout` name it when they could not erase it, for example while the browser is still open. What does not end by itself after a sign-in is stopped by force after a few seconds: only the programs of that window, not those of your usual browser. At the least doubt, nothing is stopped and the profile is named.

Courses are read one request at a time, at least one second apart, for all the agents of the computer together. A question asked again within 15 minutes does not read Moodle again.

Each connection is checked at most once every 15 minutes, or one minute after a failure, and only when an agent asks a question, when you run `status`, or when reminders are looked for. `calendar`, `signin` and `key` check what you give them once, right away.

| System  | Folder                                                       |
| ------- | ------------------------------------------------------------ |
| Linux   | `~/.local/share/moodle-agent-mcp`, or under `$XDG_DATA_HOME` |
| macOS   | `~/Library/Application Support/moodle-agent-mcp`             |
| Windows | `%LOCALAPPDATA%\moodle-agent-mcp`                            |

To forget everything, run `node dist/cli.js signout`. If you delete this folder by hand, the encryption key stays in the keychain. Alone, it opens nothing.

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

A commit title reads `type: description`, in French, without a scope. `npm ci` sets up the check that runs before each commit.

After a build, `node dist/cli.js` starts the MCP server. With `MOODLE_AGENT_TEST_SYSTEM=1`, the tests also use the real browser and keychain of the computer, in entries of their own.

</details>

## Status

**Works today:** upcoming deadlines, changes and reminders, from a calendar export link. Courses and their documents, with a session or a key. Tried on Linux, with a fake Moodle and a test Moodle 4.5. Other themes and versions can have pages that the connector does not understand: it then says so.

**Tried only against imitations:** sending to Discord, mail, Slack, Telegram, WhatsApp and OpenBot. No real message has been sent.

**Checked without an account:** Claude Code and Codex connect to it and see its eight tools. Their models have not been tried with it.

**Not there yet:** a guided installation, and reminders that start with the computer.

## License

[MIT](LICENSE). An independent project, neither affiliated with nor endorsed by Moodle.
