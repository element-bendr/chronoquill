/** Run by sendOnce.test.ts as a separate process, so it can be killed for real. */
import { appendFileSync } from 'node:fs';
import { Db } from '../../src/db/database';
import { Repositories } from '../../src/db/repositories';
import { WhatsAppPublisherService } from '../../src/publisher/whatsAppPublisherService';
import { RoutePlannerService } from '../../src/routing/routePlannerService';
import { makeTestConfig, seedRouteWithQuotes } from '../helpers';

const [dbPath, outbox, mode] = process.argv.slice(2);
const config = makeTestConfig(dbPath);
const db = new Db(config);
db.runMigrations();
const repos = new Repositories(db);
if (repos.getEnabledRoutes().length === 0) {
  seedRouteWithQuotes(db, repos);
}
const say = (_data: unknown, event: string): void => console.log(event);
const transport = {
  resolveTarget: async () => 'someone@s.whatsapp.net',
  sendText: async (_to: string, text: string) => {
    appendFileSync(outbox, `${text.replace(/\n/g, ' ')}\n`);
    if (mode === 'hang') {
      await new Promise(() => setInterval(() => undefined, 1000));
    }
  }
};
void new WhatsAppPublisherService(
  transport as any,
  repos,
  new RoutePlannerService(repos, config),
  { info: say, warn: say, error: say } as any,
  config
)
  .sendRoute(repos.getEnabledRoutes()[0], { dryRun: false, catchup: true })
  .then(() => db.close());
