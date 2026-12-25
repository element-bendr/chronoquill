# ChronoQuill

Sends one approved quote per day to each WhatsApp chat you choose, and never the same day twice. It runs on your own computer, with no cloud service and no AI in the sending path.

## How it avoids double posts

A schedule is easy. The hard part is a crash, a dropped connection or two copies running at once. So each send works like this:

1. **Claim the day** in the database, before anything goes out. Only one process can hold a claim.
2. **Send** the message.
3. **Record** the result.

| What happened | What ChronoQuill does |
| --- | --- |
| The message went out | Marks the day as sent |
| It certainly did not go out, for example because WhatsApp was offline | Gives the claim back and tries again in 15 minutes |
| Nobody can know, for example because the computer died mid-send | Never repeats it, reports it, and asks you to check the chat |

`tests/sendOnce.test.ts` checks this by killing a real process in the middle of a send.

```mermaid
flowchart LR
  A[Quote sources] --> B[Rules and review queue]
  B --> C[(SQLite)]
  C --> D[Claim the day]
  D --> E[WhatsApp]
  E --> F[Record the result]
  F --> C
```

## Other features

- Catches up after downtime: if the computer was off at the scheduled time, it sends when it starts
- Quiet hours, a cooldown per quote and chat, and no quote used in two chats on the same day
- Reconnects by itself when the connection drops
- Review queue, dry run, database check, backup and restore, CSV export, and a log of replies

## Set up

You need Node.js 22 or newer.

```bash
npm ci
cp .env.example .env
npm run build
npm start -- bootstrap     # creates the database and sample data
npm start -- db-check
```

Quotes come from `seeds/initial-seed.json`. Pages that need JavaScript are read with your installed Google Chrome; set `BROWSER_WORKER_ADAPTER=noop` if you do not want that.

### Connect WhatsApp

1. Set `target_ref` for your route. For a person, use the phone number with country code, digits only. For a group, use its exact name or its `...@g.us` id.
2. Run `npm start -- dry-run` and scan the QR code under WhatsApp, Linked devices. A dry run sends nothing.
3. Run `npm start -- send-now` to send for real.

ChronoQuill uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial WhatsApp library. WhatsApp may restrict accounts that use one, so use a number you can afford to lose.

### Run it as a service (Linux)

Edit `WorkingDirectory` in `systemd/chronoquill.service`, copy it to `~/.config/systemd/user/`, then:

```bash
systemctl --user daemon-reload
systemctl --user enable --now chronoquill.service
```

## Commands

Run each as `npm start -- <command>`.

| Command | What it does |
| --- | --- |
| `run-service` | Runs the scheduler until stopped |
| `send-now`, `dry-run` | Sends today's quotes, or shows what would be sent |
| `sync-sources`, `curate-quotes` | Collects quotes and applies the rules |
| `review-list`, `review-approve <id>`, `review-reject <id>` | Works through the review queue |
| `unconfirmed-list` | Lists sends whose result is unknown |
| `unconfirmed-resolve <route> <day> --sent` or `--not-sent` | Settles one after you check the chat |
| `inbound-list` | Shows recent replies |
| `backup-db`, `restore-db <file> --yes`, `db-check`, `reindex` | Looks after the database; see the [recovery runbook](docs/recovery-runbook.md) |
| `export-send-history`, `export-review-queue` | Writes CSV files |

## Check a change

```bash
npm run typecheck && npm run build && npm run lint && npm test
```

The same checks, plus a scan for known vulnerabilities, run on every pull request.

## Status

Built and tested. The automated tests use a stand-in for WhatsApp. On 25 December 2026, one message was also sent through a real WhatsApp account and arrived exactly once.
