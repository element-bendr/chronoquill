# Recovery Runbook

## Backup
Create a manual backup before upgrades or operational changes:

```bash
npm start -- backup-db -- --out ./backups/pre-change.db
```

## Restore
Restore from a backup file (requires confirmation):

```bash
npm start -- restore-db ./backups/pre-change.db -- --yes
```

Behavior:
- A safety snapshot of the current DB is created automatically before restore.
- WAL/SHM side files are cleared before replacing the DB file.
- Restore should be run when the long-lived service is stopped.

## Recommended Recovery Sequence
1. Stop service: `systemctl --user stop chronoquill`
2. Restore database from known good backup.
3. Run integrity check: `npm start -- db-check`
4. Optional sanity checks:
   - `npm start -- review-list -- --limit 20`
   - `npm start -- dry-run`
5. Start service: `systemctl --user start chronoquill`

## A send whose result is unknown
The log shows `send_unconfirmed`, and the health check reports `noUnconfirmedSends: false`.

1. Run `npm start -- unconfirmed-list` to see the route, day and quote.
2. Look in the WhatsApp chat.
3. If the message is there: `npm start -- unconfirmed-resolve <route> <day> --sent`
4. If it is not: `npm start -- unconfirmed-resolve <route> <day> --not-sent`, then `npm start -- send-now`.
