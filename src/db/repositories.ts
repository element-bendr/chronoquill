import { makeId } from '../utils/id';
import { isoNow } from '../utils/time';
import type { Db } from './database';
import type {
  Quote,
  QuoteState,
  Route,
  SendStatus,
  Source
} from '../types/domain';

export interface SendEventExportRow {
  id: string;
  route_id: string;
  route_name: string | null;
  quote_id: string | null;
  quote_author: string | null;
  quote_text: string | null;
  target_resolved_id: string;
  attempted_at: string;
  local_day: string;
  status: SendStatus;
  retry_count: number;
  error_code: string | null;
  error_message: string | null;
  was_catchup: number;
}

export interface DeferredRouteRun {
  id: string;
  route_id: string;
  local_day: string;
  next_attempt_at: string;
  reason: string | null;
  status: 'pending' | 'done' | 'cancelled';
  created_at: string;
  updated_at: string;
}

export interface InboundMessageRow {
  id: string;
  transport_message_id: string | null;
  chat_id: string;
  sender_id: string;
  push_name: string | null;
  text: string;
  message_type: string;
  is_group: number;
  from_me: number;
  received_at: string;
  created_at: string;
}

export interface SendClaim {
  route_id: string;
  local_day: string;
  quote_id: string;
  target_resolved_id: string;
  message_id: string;
  state: 'sending' | 'unconfirmed' | 'sent';
  claimed_at: string;
  updated_at: string;
}

export class Repositories {
  public constructor(private readonly db: Db) {}

  getEnabledSources(): Source[] {
    return this.db.conn
      .prepare('SELECT * FROM sources WHERE enabled = 1 ORDER BY priority ASC')
      .all() as Source[];
  }

  getEnabledRoutes(): Route[] {
    return this.db.conn
      .prepare('SELECT * FROM routes WHERE enabled = 1 ORDER BY name ASC')
      .all() as Route[];
  }

  insertSourceRun(row: {
    sourceId: string;
    status: 'running' | 'success' | 'failed';
    fetchMode: 'direct' | 'browser';
    rawHash?: string;
    notes?: string;
    runStartedAt?: string;
    runFinishedAt?: string;
  }): string {
    const id = makeId();
    this.db.conn
      .prepare(
        `INSERT INTO source_runs
        (id, source_id, run_started_at, run_finished_at, status, fetch_mode_used, raw_hash, notes)
        VALUES (@id, @source_id, @run_started_at, @run_finished_at, @status, @fetch_mode_used, @raw_hash, @notes)`
      )
      .run({
        id,
        source_id: row.sourceId,
        run_started_at: row.runStartedAt ?? isoNow(),
        run_finished_at: row.runFinishedAt ?? null,
        status: row.status,
        fetch_mode_used: row.fetchMode,
        raw_hash: row.rawHash ?? null,
        notes: row.notes ?? null
      });
    return id;
  }

  completeSourceRun(
    id: string,
    status: 'success' | 'failed',
    notes?: string,
    rawHash?: string
  ): void {
    this.db.conn
      .prepare(
        `UPDATE source_runs
         SET run_finished_at = ?, status = ?, notes = COALESCE(?, notes), raw_hash = COALESCE(?, raw_hash)
         WHERE id = ?`
      )
      .run(isoNow(), status, notes ?? null, rawHash ?? null, id);
  }

  insertQuote(row: {
    sourceId: string;
    author: string;
    text: string;
    normalizedText: string;
    quoteHash: string;
    confidence: number;
    state: QuoteState;
    themes: string[];
    tone: string;
  }): void {
    this.db.conn
      .prepare(
        `INSERT INTO quotes
        (id, source_id, author, text, normalized_text, quote_hash, confidence, state, theme_json, tone, first_seen_at, last_reviewed_at, last_sent_at)
        VALUES (@id, @source_id, @author, @text, @normalized_text, @quote_hash, @confidence, @state, @theme_json, @tone, @first_seen_at, @last_reviewed_at, @last_sent_at)`
      )
      .run({
        id: makeId(),
        source_id: row.sourceId,
        author: row.author,
        text: row.text,
        normalized_text: row.normalizedText,
        quote_hash: row.quoteHash,
        confidence: row.confidence,
        state: row.state,
        theme_json: JSON.stringify(row.themes),
        tone: row.tone,
        first_seen_at: isoNow(),
        last_reviewed_at: isoNow(),
        last_sent_at: null
      });
  }

  upsertQuoteAlias(
    quoteId: string,
    aliasText: string,
    aliasHash: string
  ): void {
    this.db.conn
      .prepare(
        `INSERT INTO quote_aliases (id, quote_id, alias_text, alias_hash, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(alias_hash) DO NOTHING`
      )
      .run(makeId(), quoteId, aliasText, aliasHash, isoNow());
  }

  updateQuoteState(quoteId: string, state: QuoteState): void {
    this.db.conn
      .prepare('UPDATE quotes SET state = ?, last_reviewed_at = ? WHERE id = ?')
      .run(state, isoNow(), quoteId);
  }

  updateQuoteCurationMetadata(
    quoteId: string,
    row: { confidence: number; themes: string[]; tone: string }
  ): void {
    this.db.conn
      .prepare(
        'UPDATE quotes SET confidence = ?, theme_json = ?, tone = ?, last_reviewed_at = ? WHERE id = ?'
      )
      .run(
        row.confidence,
        JSON.stringify(row.themes),
        row.tone,
        isoNow(),
        quoteId
      );
  }

  findQuoteByHash(hash: string): Quote | undefined {
    return this.db.conn
      .prepare('SELECT * FROM quotes WHERE quote_hash = ? LIMIT 1')
      .get(hash) as Quote | undefined;
  }

  findApprovedQuotes(): Quote[] {
    return this.db.conn
      .prepare("SELECT * FROM quotes WHERE state = 'approved'")
      .all() as Quote[];
  }

  findQuoteById(id: string): Quote | undefined {
    return this.db.conn
      .prepare('SELECT * FROM quotes WHERE id = ? LIMIT 1')
      .get(id) as Quote | undefined;
  }

  hasRouteSuccessForDay(routeId: string, localDay: string): boolean {
    const row = this.db.conn
      .prepare(
        "SELECT 1 AS found FROM send_events WHERE route_id = ? AND local_day = ? AND status = 'success' LIMIT 1"
      )
      .get(routeId, localDay) as { found?: number } | undefined;

    return row?.found === 1;
  }

  quoteSentGloballyToday(quoteId: string, localDay: string): boolean {
    const row = this.db.conn
      .prepare(
        "SELECT 1 AS found FROM send_events WHERE quote_id = ? AND local_day = ? AND status = 'success' LIMIT 1"
      )
      .get(quoteId, localDay) as { found?: number } | undefined;
    return row?.found === 1;
  }

  quoteSentToTargetWithinCooldown(
    quoteId: string,
    targetResolvedId: string,
    sinceIso: string
  ): boolean {
    const row = this.db.conn
      .prepare(
        "SELECT 1 AS found FROM send_events WHERE quote_id = ? AND target_resolved_id = ? AND status = 'success' AND attempted_at >= ? LIMIT 1"
      )
      .get(quoteId, targetResolvedId, sinceIso) as
      { found?: number } | undefined;
    return row?.found === 1;
  }

  markQuoteSent(quoteId: string): void {
    this.db.conn
      .prepare('UPDATE quotes SET last_sent_at = ? WHERE id = ?')
      .run(isoNow(), quoteId);
  }

  insertSendEvent(row: {
    routeId: string;
    quoteId: string | null;
    targetResolvedId: string;
    attemptedAt: string;
    localDay: string;
    status: SendStatus;
    retryCount: number;
    errorCode?: string;
    errorMessage?: string;
    wasCatchup: boolean;
  }): void {
    this.db.conn
      .prepare(
        `INSERT INTO send_events
        (id, route_id, quote_id, target_resolved_id, attempted_at, local_day, status, retry_count, error_code, error_message, was_catchup)
        VALUES (@id, @route_id, @quote_id, @target_resolved_id, @attempted_at, @local_day, @status, @retry_count, @error_code, @error_message, @was_catchup)`
      )
      .run({
        id: makeId(),
        route_id: row.routeId,
        quote_id: row.quoteId,
        target_resolved_id: row.targetResolvedId,
        attempted_at: row.attemptedAt,
        local_day: row.localDay,
        status: row.status,
        retry_count: row.retryCount,
        error_code: row.errorCode ?? null,
        error_message: row.errorMessage ?? null,
        was_catchup: row.wasCatchup ? 1 : 0
      });
  }

  /** Reserves the day for one send. Returns false when it is already taken, also by another process. */
  claimSend(row: {
    routeId: string;
    localDay: string;
    quoteId: string;
    targetResolvedId: string;
    messageId: string;
  }): boolean {
    const now = isoNow();
    const result = this.db.conn
      .prepare(
        `INSERT INTO send_claims
        (route_id, local_day, quote_id, target_resolved_id, message_id, state, claimed_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'sending', ?, ?)
        ON CONFLICT(route_id, local_day) DO NOTHING`
      )
      .run(
        row.routeId,
        row.localDay,
        row.quoteId,
        row.targetResolvedId,
        row.messageId,
        now,
        now
      );
    return result.changes === 1;
  }

  getSendClaim(routeId: string, localDay: string): SendClaim | undefined {
    return this.db.conn
      .prepare('SELECT * FROM send_claims WHERE route_id = ? AND local_day = ?')
      .get(routeId, localDay) as SendClaim | undefined;
  }

  /** Gives the day back. Only for a message that certainly was not sent. */
  releaseSendClaim(routeId: string, localDay: string): boolean {
    return (
      this.db.conn
        .prepare(
          "DELETE FROM send_claims WHERE route_id = ? AND local_day = ? AND state <> 'sent'"
        )
        .run(routeId, localDay).changes === 1
    );
  }

  markSendUnconfirmed(routeId: string, localDay: string): void {
    this.db.conn
      .prepare(
        "UPDATE send_claims SET state = 'unconfirmed', updated_at = ? WHERE route_id = ? AND local_day = ? AND state = 'sending'"
      )
      .run(isoNow(), routeId, localDay);
  }

  listUnconfirmedSends(): (SendClaim & {
    route_name: string;
    quote_text: string;
  })[] {
    return this.db.conn
      .prepare(
        `SELECT c.*, r.name AS route_name, q.text AS quote_text
         FROM send_claims c
         JOIN routes r ON r.id = c.route_id
         JOIN quotes q ON q.id = c.quote_id
         WHERE c.state <> 'sent'
         ORDER BY c.claimed_at ASC`
      )
      .all() as (SendClaim & { route_name: string; quote_text: string })[];
  }

  /** Records a claimed message as sent: claim, history, quote and deferred run change together or not at all. */
  confirmSend(row: {
    routeId: string;
    localDay: string;
    retryCount: number;
    wasCatchup: boolean;
  }): void {
    this.db.conn.transaction(() => {
      const claim = this.getSendClaim(row.routeId, row.localDay);
      if (!claim || claim.state === 'sent') {
        throw new Error(`no_open_send_claim:${row.routeId}:${row.localDay}`);
      }
      this.insertSendEvent({
        routeId: row.routeId,
        quoteId: claim.quote_id,
        targetResolvedId: claim.target_resolved_id,
        attemptedAt: claim.claimed_at,
        localDay: row.localDay,
        status: 'success',
        retryCount: row.retryCount,
        wasCatchup: row.wasCatchup
      });
      this.db.conn
        .prepare(
          "UPDATE send_claims SET state = 'sent', updated_at = ? WHERE route_id = ? AND local_day = ?"
        )
        .run(isoNow(), row.routeId, row.localDay);
      this.markQuoteSent(claim.quote_id);
      this.markDeferredRouteRunDone(row.routeId, row.localDay);
    })();
  }

  upsertDeferredRouteRun(
    routeId: string,
    localDay: string,
    nextAttemptAt: string,
    reason: string
  ): void {
    const now = isoNow();
    this.db.conn
      .prepare(
        `INSERT INTO deferred_route_runs
        (id, route_id, local_day, next_attempt_at, reason, status, created_at, updated_at)
        VALUES (@id, @route_id, @local_day, @next_attempt_at, @reason, 'pending', @created_at, @updated_at)
        ON CONFLICT(route_id, local_day) DO UPDATE SET
          next_attempt_at = excluded.next_attempt_at,
          reason = excluded.reason,
          status = 'pending',
          updated_at = excluded.updated_at`
      )
      .run({
        id: makeId(),
        route_id: routeId,
        local_day: localDay,
        next_attempt_at: nextAttemptAt,
        reason,
        created_at: now,
        updated_at: now
      });
  }

  listDueDeferredRouteRuns(nowIso: string): DeferredRouteRun[] {
    return this.db.conn
      .prepare(
        `SELECT * FROM deferred_route_runs
         WHERE status = 'pending' AND next_attempt_at <= ?
         ORDER BY next_attempt_at ASC`
      )
      .all(nowIso) as DeferredRouteRun[];
  }

  /** Closes earlier days too, so a leftover row cannot trigger a send at the next midnight. */
  markDeferredRouteRunDone(routeId: string, localDay: string): void {
    this.db.conn
      .prepare(
        `UPDATE deferred_route_runs
         SET status = 'done', updated_at = ?
         WHERE route_id = ? AND local_day <= ? AND status = 'pending'`
      )
      .run(isoNow(), routeId, localDay);
  }

  appendAppEvent(
    eventType: string,
    severity: 'debug' | 'info' | 'warn' | 'error',
    payload: unknown
  ): void {
    this.db.conn
      .prepare(
        'INSERT INTO app_events (id, event_type, event_time, severity, payload_json) VALUES (?, ?, ?, ?, ?)'
      )
      .run(makeId(), eventType, isoNow(), severity, JSON.stringify(payload));
  }

  insertInboundMessage(row: {
    transportMessageId: string | null;
    chatId: string;
    senderId: string;
    pushName: string | null;
    text: string;
    messageType: string;
    isGroup: boolean;
    fromMe: boolean;
    receivedAt: string;
  }): boolean {
    const result = this.db.conn
      .prepare(
        `INSERT OR IGNORE INTO inbound_messages
        (id, transport_message_id, chat_id, sender_id, push_name, text, message_type, is_group, from_me, received_at, created_at)
        VALUES (@id, @transport_message_id, @chat_id, @sender_id, @push_name, @text, @message_type, @is_group, @from_me, @received_at, @created_at)`
      )
      .run({
        id: makeId(),
        transport_message_id: row.transportMessageId,
        chat_id: row.chatId,
        sender_id: row.senderId,
        push_name: row.pushName,
        text: row.text,
        message_type: row.messageType,
        is_group: row.isGroup ? 1 : 0,
        from_me: row.fromMe ? 1 : 0,
        received_at: row.receivedAt,
        created_at: isoNow()
      });
    return result.changes > 0;
  }

  listRecentInboundMessages(limit = 100, chatId?: string): InboundMessageRow[] {
    const safeLimit =
      Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100;
    if (chatId) {
      return this.db.conn
        .prepare(
          `SELECT * FROM inbound_messages
           WHERE chat_id = ?
           ORDER BY received_at DESC
           LIMIT ?`
        )
        .all(chatId, safeLimit) as InboundMessageRow[];
    }

    return this.db.conn
      .prepare(
        `SELECT * FROM inbound_messages
         ORDER BY received_at DESC
         LIMIT ?`
      )
      .all(safeLimit) as InboundMessageRow[];
  }

  pendingCurationQuotes(): Quote[] {
    return this.db.conn
      .prepare(
        "SELECT * FROM quotes WHERE state IN ('candidate', 'review') ORDER BY first_seen_at ASC"
      )
      .all() as Quote[];
  }

  listReviewQueue(limit = 100): Quote[] {
    return this.db.conn
      .prepare(
        "SELECT * FROM quotes WHERE state = 'review' ORDER BY first_seen_at ASC LIMIT ?"
      )
      .all(limit) as Quote[];
  }

  exportSendEventsCsvRows(limit = 1000): SendEventExportRow[] {
    return this.db.conn
      .prepare(
        `SELECT
          se.id,
          se.route_id,
          r.name AS route_name,
          se.quote_id,
          q.author AS quote_author,
          q.text AS quote_text,
          se.target_resolved_id,
          se.attempted_at,
          se.local_day,
          se.status,
          se.retry_count,
          se.error_code,
          se.error_message,
          se.was_catchup
         FROM send_events se
         LEFT JOIN routes r ON r.id = se.route_id
         LEFT JOIN quotes q ON q.id = se.quote_id
         ORDER BY se.attempted_at DESC
         LIMIT ?`
      )
      .all(limit) as SendEventExportRow[];
  }

  updateQuoteIndexed(
    quoteId: string,
    normalizedText: string,
    quoteHash: string
  ): void {
    this.db.conn
      .prepare(
        'UPDATE quotes SET normalized_text = ?, quote_hash = ?, last_reviewed_at = ? WHERE id = ?'
      )
      .run(normalizedText, quoteHash, isoNow(), quoteId);
  }

  dbIntegrityOk(): boolean {
    const row = this.db.conn.prepare('PRAGMA integrity_check').get() as {
      integrity_check: string;
    };
    return row.integrity_check === 'ok';
  }

  latestSourceRunAt(): string | null {
    const row = this.db.conn
      .prepare(
        "SELECT run_finished_at FROM source_runs WHERE status = 'success' ORDER BY run_finished_at DESC LIMIT 1"
      )
      .get() as { run_finished_at: string | null } | undefined;
    return row?.run_finished_at ?? null;
  }

  failedSendsSince(sinceIso: string): number {
    const row = this.db.conn
      .prepare(
        "SELECT COUNT(*) AS c FROM send_events WHERE status = 'failed' AND attempted_at >= ?"
      )
      .get(sinceIso) as { c: number };
    return row.c;
  }
}
