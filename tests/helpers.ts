import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AppConfig } from '../src/config/schema';
import { Db } from '../src/db/database';
import { Repositories } from '../src/db/repositories';

export const makeTestConfig = (databasePath: string): AppConfig => ({
  APP_NAME: 'ChronoQuillTest',
  NODE_ENV: 'test',
  TIMEZONE: 'UTC',
  LOG_LEVEL: 'error',
  DATABASE_PATH: databasePath,
  TRANSPORT_ADAPTER: 'baileys',
  BAILEYS_AUTH_DIR: './tmp/wa-test-auth',
  BAILEYS_PRINT_QR: false,
  BAILEYS_QR_IMAGE_PATH: './tmp/wa-test-qr.png',
  BAILEYS_BROWSER_NAME: 'ChronoQuillTest',
  BROWSER_WORKER_ADAPTER: 'noop',
  BROWSER_HEADLESS: true,
  BROWSER_NAV_TIMEOUT_MS: 45000,
  LLM_CURATION_ENABLED: false,
  LLM_PROVIDER_NAME: 'none',
  SOURCE_SYNC_ENABLED: true,
  SOURCE_SYNC_SCHEDULE: '0 3 * * *',
  CATCHUP_ENABLED: true,
  GLOBAL_SAME_DAY_DUPLICATE_BLOCK: true,
  MAX_RETRY_ATTEMPTS: 3,
  RETRY_BASE_DELAY_MS: 1,
  RETRY_MAX_DELAY_MS: 5,
  DEFAULT_COOLDOWN_DAYS: 45,
  ALLOW_SAME_QUOTE_GLOBAL_SAME_DAY: false
});

export const makeTestDb = (): { db: Db; repos: Repositories } => {
  const dir = mkdtempSync(join(tmpdir(), 'chronoquill-test-'));
  const dbPath = join(dir, 'test.db');
  const db = new Db(makeTestConfig(dbPath));
  db.runMigrations();
  const repos = new Repositories(db);
  return { db, repos };
};

export const nowIso = (): string => new Date().toISOString();

/** One enabled route, r1, that may send at any time, and two approved quotes. */
export const seedRouteWithQuotes = (db: Db, repos: Repositories): void => {
  const t = nowIso();
  db.conn
    .prepare(
      `INSERT INTO sources(id,name,author,source_type,url_or_path,fetch_mode,created_at,updated_at)
       VALUES('s1','s1','Author','manual','x','direct',?,?)`
    )
    .run(t, t);
  for (const n of [1, 2]) {
    repos.insertQuote({
      sourceId: 's1',
      author: 'Author',
      text: `Quote ${n}`,
      normalizedText: `quote ${n}`,
      quoteHash: `hash-${n}`,
      confidence: 1,
      state: 'approved',
      themes: [],
      tone: 'neutral'
    });
  }
  db.conn
    .prepare(
      `INSERT INTO routes(id,name,schedule_cron,timezone,target_type,target_ref,cooldown_days,created_at,updated_at)
       VALUES('r1','r1','0 0 * * *','UTC','user','15550100123',45,?,?)`
    )
    .run(t, t);
};
