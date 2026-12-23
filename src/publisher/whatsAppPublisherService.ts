import { randomBytes } from 'node:crypto';
import type { AppConfig } from '../config/schema';
import { Repositories } from '../db/repositories';
import type { AppLogger } from '../logging/logger';
import { retryWithBackoff } from '../utils/retry';
import {
  isoNow,
  isInsideQuietHours,
  localDay,
  nextAllowedAttemptAt
} from '../utils/time';
import type { Route } from '../types/domain';
import { NotSentError, type WhatsAppTransport } from '../adapters/whatsapp';
import { RoutePlannerService } from '../routing/routePlannerService';

/** How long another process may hold a claim before its outcome counts as unknown. */
const CLAIM_STALE_MS = 5 * 60_000;
const RETRY_LATER_MS = 15 * 60_000;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const makeMessageId = (): string =>
  `3EB0${randomBytes(9).toString('hex').toUpperCase()}`;

interface SendOptions {
  dryRun: boolean;
  catchup: boolean;
  fromDeferred?: boolean;
}

/**
 * Sends at most one message per route and day.
 *
 * The day is claimed in the database before the message goes out. Afterwards there are three outcomes:
 * delivered to WhatsApp (sent), certainly never sent (claim released, tried again later), or unknown
 * (never retried automatically; an operator settles it with `unconfirmed-resolve`).
 */
export class WhatsAppPublisherService {
  private readonly inFlight = new Set<string>();

  public constructor(
    private readonly transport: WhatsAppTransport,
    private readonly repos: Repositories,
    private readonly planner: RoutePlannerService,
    private readonly logger: AppLogger,
    private readonly config: AppConfig
  ) {}

  async sendRoute(route: Route, options: SendOptions): Promise<void> {
    if (this.inFlight.has(route.id)) {
      this.logger.info({ route: route.name }, 'send_already_in_progress');
      return;
    }
    this.inFlight.add(route.id);
    try {
      await this.sendOnce(route, options);
    } finally {
      this.inFlight.delete(route.id);
    }
  }

  async connect(): Promise<void> {
    await this.transport.connect();
  }

  async disconnect(): Promise<void> {
    await this.transport.disconnect();
  }

  private async sendOnce(route: Route, options: SendOptions): Promise<void> {
    const now = new Date();
    const timezone = route.timezone || this.config.TIMEZONE;
    const local = localDay(now, timezone);

    if (this.repos.hasRouteSuccessForDay(route.id, local)) {
      this.repos.markDeferredRouteRunDone(route.id, local);
      this.logger.info(
        { route: route.name, localDay: local },
        'route_already_sent_today'
      );
      return;
    }

    if (
      !options.dryRun &&
      this.blockedByEarlierAttempt(route, local, now, options)
    ) {
      return;
    }

    let targetId: string;
    try {
      targetId = await this.transport.resolveTarget(
        route.target_type,
        route.target_ref
      );
    } catch (error) {
      // Nothing has been sent yet, so trying again later is always safe.
      if (!options.dryRun) {
        this.recordFailure(route, local, now, options, {
          quoteId: null,
          targetId: route.target_ref,
          retries: 0,
          error
        });
      }
      throw error;
    }

    const quietHours = JSON.parse(route.quiet_hours_json) as {
      start: string;
      end: string;
    }[];
    if (isInsideQuietHours(now, timezone, quietHours)) {
      const nextAttempt = nextAllowedAttemptAt(now, timezone, quietHours);
      if (!options.dryRun) {
        this.repos.upsertDeferredRouteRun(
          route.id,
          local,
          nextAttempt.toISOString(),
          'quiet_hours'
        );
        this.recordSkip(route, local, options, targetId, {
          code: 'quiet_hours_deferred',
          message: `Route execution deferred due to quiet-hours until ${nextAttempt.toISOString()}`
        });
      }
      this.logger.info(
        { route: route.name, nextAttemptAt: nextAttempt.toISOString() },
        'send_deferred_quiet_hours'
      );
      return;
    }

    const quote = this.planner.pickQuote(route, targetId, now);
    if (!quote) {
      if (!options.dryRun) {
        this.recordSkip(route, local, options, targetId, {
          code: 'no_eligible_quote',
          message: 'No approved quote passed route and cooldown filters'
        });
        if (options.fromDeferred) {
          this.repos.markDeferredRouteRunDone(route.id, local);
        }
      }
      this.logger.warn({ route: route.name }, 'no_eligible_quote');
      return;
    }

    if (options.dryRun) {
      this.logger.info(
        { route: route.name, quoteId: quote.id, target: targetId },
        'dry_run_send'
      );
      return;
    }

    const messageId = makeMessageId();
    const claimed = this.repos.claimSend({
      routeId: route.id,
      localDay: local,
      quoteId: quote.id,
      targetResolvedId: targetId,
      messageId
    });
    if (!claimed) {
      this.logger.warn(
        { route: route.name, localDay: local },
        'send_claimed_by_another_process'
      );
      return;
    }

    let retries = 0;
    try {
      await retryWithBackoff(
        async (attempt) => {
          retries = attempt - 1;
          await this.transport.sendText(
            targetId,
            `"${quote.text}"\n\n- ${quote.author}`,
            messageId
          );
        },
        {
          maxAttempts: this.config.MAX_RETRY_ATTEMPTS,
          baseDelayMs: this.config.RETRY_BASE_DELAY_MS,
          maxDelayMs: this.config.RETRY_MAX_DELAY_MS,
          // Only repeat a send that certainly never left this machine.
          shouldRetry: (error) => error instanceof NotSentError
        },
        (attempt, error, delayMs) => {
          this.logger.warn(
            { route: route.name, attempt, delayMs, error: messageOf(error) },
            'send_retry'
          );
        }
      );
    } catch (error) {
      if (error instanceof NotSentError) {
        this.repos.releaseSendClaim(route.id, local);
        this.recordFailure(route, local, now, options, {
          quoteId: quote.id,
          targetId,
          retries,
          error
        });
      } else {
        this.holdUnconfirmed(route, local, messageOf(error));
      }
      throw error;
    }

    // Outside the try: if this write fails the message is still out, and the claim keeps blocking a repeat.
    this.repos.confirmSend({
      routeId: route.id,
      localDay: local,
      retryCount: retries,
      wasCatchup: options.catchup
    });
    this.logger.info({ route: route.name, quoteId: quote.id }, 'send_success');
  }

  /** True when today's message may already be out, or another process is sending it right now. */
  private blockedByEarlierAttempt(
    route: Route,
    local: string,
    now: Date,
    options: SendOptions
  ): boolean {
    const claim = this.repos.getSendClaim(route.id, local);
    if (!claim) {
      return false;
    }

    const age = now.getTime() - new Date(claim.claimed_at).getTime();
    if (claim.state === 'sending' && age < CLAIM_STALE_MS) {
      const lookAgain = new Date(
        new Date(claim.claimed_at).getTime() + CLAIM_STALE_MS
      );
      this.repos.upsertDeferredRouteRun(
        route.id,
        local,
        lookAgain.toISOString(),
        'earlier_send_unfinished'
      );
      this.logger.warn(
        { route: route.name, localDay: local },
        'earlier_send_unfinished'
      );
      return true;
    }

    if (claim.state === 'sending') {
      this.recordSkip(route, local, options, claim.target_resolved_id, {
        code: 'send_unconfirmed',
        message: 'An earlier send stopped before its result was recorded'
      });
      this.holdUnconfirmed(route, local, 'interrupted');
    }
    this.repos.markDeferredRouteRunDone(route.id, local);
    this.logger.error(
      { route: route.name, localDay: local },
      'send_unconfirmed_needs_operator'
    );
    return true;
  }

  private holdUnconfirmed(route: Route, local: string, reason: string): void {
    this.repos.markSendUnconfirmed(route.id, local);
    this.repos.markDeferredRouteRunDone(route.id, local);
    this.repos.appendAppEvent('send_unconfirmed', 'error', {
      routeId: route.id,
      localDay: local,
      reason
    });
    this.logger.error(
      { route: route.name, localDay: local, reason },
      'send_unconfirmed'
    );
  }

  private recordSkip(
    route: Route,
    local: string,
    options: SendOptions,
    targetId: string,
    why: { code: string; message: string }
  ): void {
    this.repos.insertSendEvent({
      routeId: route.id,
      quoteId: null,
      targetResolvedId: targetId,
      attemptedAt: isoNow(),
      localDay: local,
      status: 'skipped',
      retryCount: 0,
      errorCode: why.code,
      errorMessage: why.message,
      wasCatchup: options.catchup
    });
  }

  private recordFailure(
    route: Route,
    local: string,
    now: Date,
    options: SendOptions,
    detail: {
      quoteId: string | null;
      targetId: string;
      retries: number;
      error: unknown;
    }
  ): void {
    const message = messageOf(detail.error);
    this.repos.insertSendEvent({
      routeId: route.id,
      quoteId: detail.quoteId,
      targetResolvedId: detail.targetId,
      attemptedAt: isoNow(),
      localDay: local,
      status: 'failed',
      retryCount: detail.retries,
      errorCode: 'send_failed',
      errorMessage: message,
      wasCatchup: options.catchup
    });
    const nextAttempt = new Date(now.getTime() + RETRY_LATER_MS);
    this.repos.upsertDeferredRouteRun(
      route.id,
      local,
      nextAttempt.toISOString(),
      'send_failed'
    );
    this.logger.error(
      {
        route: route.name,
        error: message,
        nextAttemptAt: nextAttempt.toISOString()
      },
      'send_failed'
    );
  }
}
