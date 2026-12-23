import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NotSentError } from '../src/adapters/whatsapp';
import { WhatsAppPublisherService } from '../src/publisher/whatsAppPublisherService';
import { RoutePlannerService } from '../src/routing/routePlannerService';
import { localDay } from '../src/utils/time';
import { makeTestConfig, makeTestDb, seedRouteWithQuotes } from './helpers';

const log = { info() {}, warn() {}, error() {} } as any;
const today = (): string => localDay(new Date(), 'UTC');
const now = { dryRun: false, catchup: false };

describe('one message per route and day', () => {
  let ctx: ReturnType<typeof makeTestDb>;
  let sent: string[];
  let sendText: () => Promise<void>;
  const publisher = (): WhatsAppPublisherService => {
    const config = makeTestConfig('unused');
    const transport = {
      resolveTarget: async () => 'someone@s.whatsapp.net',
      sendText: async (_to: string, text: string) => {
        await sendText();
        sent.push(text);
      }
    } as any;
    return new WhatsAppPublisherService(
      transport,
      ctx.repos,
      new RoutePlannerService(ctx.repos, config),
      log,
      config
    );
  };
  const route = () => ctx.repos.getEnabledRoutes()[0];
  const deferred = () =>
    ctx.db.conn.prepare('SELECT status, reason FROM deferred_route_runs').all();

  beforeEach(() => {
    ctx = makeTestDb();
    seedRouteWithQuotes(ctx.db, ctx.repos);
    sent = [];
    sendText = async () => undefined;
  });
  afterEach(() => ctx.db.close());

  it('sends once, however often it is asked', async () => {
    await publisher().sendRoute(route(), now);
    await publisher().sendRoute(route(), { dryRun: false, catchup: true });
    expect(sent).toHaveLength(1);
    expect(ctx.repos.getSendClaim('r1', today())?.state).toBe('sent');
  });

  it('sends once when two processes run at the same moment', async () => {
    sendText = () => new Promise((done) => setTimeout(done, 20));
    await Promise.all([
      publisher().sendRoute(route(), now),
      publisher().sendRoute(route(), now)
    ]);
    expect(sent).toHaveLength(1);
  });

  it('retries when the message certainly was not sent, and tries again later', async () => {
    let calls = 0;
    sendText = async () => {
      calls += 1;
      throw new NotSentError('offline');
    };
    await expect(publisher().sendRoute(route(), now)).rejects.toThrow(
      'offline'
    );
    expect(calls).toBe(3);
    expect(ctx.repos.getSendClaim('r1', today())).toBeUndefined();
    expect(deferred()).toEqual([{ status: 'pending', reason: 'send_failed' }]);

    sendText = async () => undefined;
    await publisher().sendRoute(route(), { ...now, fromDeferred: true });
    expect(sent).toHaveLength(1);
    expect(deferred()).toEqual([{ status: 'done', reason: 'send_failed' }]);
  });

  it('never repeats a send whose result is unknown, until an operator says it was not sent', async () => {
    let calls = 0;
    sendText = async () => {
      calls += 1;
      throw new Error('timed out');
    };
    await expect(publisher().sendRoute(route(), now)).rejects.toThrow(
      'timed out'
    );
    sendText = async () => undefined;
    await publisher().sendRoute(route(), { dryRun: false, catchup: true });
    expect(calls).toBe(1);
    expect(sent).toHaveLength(0);
    expect(ctx.repos.listUnconfirmedSends()).toHaveLength(1);

    expect(ctx.repos.releaseSendClaim('r1', today())).toBe(true);
    await publisher().sendRoute(route(), now);
    expect(sent).toHaveLength(1);
  });

  it('keeps blocking when the message went out but saving the result failed', async () => {
    const confirm = ctx.repos.confirmSend.bind(ctx.repos);
    ctx.repos.confirmSend = () => {
      throw new Error('disk full');
    };
    await expect(publisher().sendRoute(route(), now)).rejects.toThrow(
      'disk full'
    );
    ctx.repos.confirmSend = confirm;
    await publisher().sendRoute(route(), { dryRun: false, catchup: true });
    expect(sent).toHaveLength(1);
  });

  it('a dry run changes nothing', async () => {
    await publisher().sendRoute(route(), { dryRun: true, catchup: false });
    expect(sent).toHaveLength(0);
    expect(
      ctx.db.conn.prepare('SELECT count(*) AS n FROM send_events').get()
    ).toEqual({ n: 0 });
    expect(ctx.repos.getSendClaim('r1', today())).toBeUndefined();
  });
});

describe('a process killed in the middle of a send', () => {
  it('does not send the message again after a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chronoquill-kill-'));
    const outbox = join(dir, 'outbox.txt');
    const args = [
      '--import',
      'tsx',
      'tests/fixtures/sendWorker.ts',
      join(dir, 'test.db'),
      outbox
    ];

    const first = spawn(process.execPath, [...args, 'hang']);
    for (let i = 0; i < 200 && !existsSync(outbox); i += 1) {
      await new Promise((done) => setTimeout(done, 50));
    }
    first.kill('SIGKILL');
    await new Promise((done) => first.once('exit', done));

    const second = spawnSync(process.execPath, [...args, 'normal'], {
      encoding: 'utf8'
    });
    expect(second.stderr).toBe('');
    expect(second.stdout).toContain('earlier_send_unfinished');
    expect(readFileSync(outbox, 'utf8').trim().split('\n')).toHaveLength(1);
  }, 30_000);
});
