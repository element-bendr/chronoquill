import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  useMultiFileAuthState,
  proto,
  type WASocket
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import { mkdirSync } from 'node:fs';
import { dirname, resolve as pathResolve } from 'node:path';
import type { AppLogger } from '../logging/logger';
import type { TargetType } from '../types/domain';

/** The message certainly was not sent, so sending it again cannot create a duplicate. */
export class NotSentError extends Error {
  public override readonly name = 'NotSentError';
}

export interface WhatsAppTransport {
  connect(): Promise<void>;
  isHealthy(): Promise<boolean>;
  resolveTarget(type: TargetType, ref: string): Promise<string>;
  /** Throws NotSentError only when the message certainly never left this machine. */
  sendText(targetId: string, text: string, messageId: string): Promise<void>;
  disconnect(): Promise<void>;
  setIncomingMessageHandler?(handler: IncomingMessageHandler): void;
}

export interface IncomingMessagePayload {
  transportMessageId: string | null;
  chatId: string;
  senderId: string;
  pushName: string | null;
  text: string;
  messageType: string;
  isGroup: boolean;
  fromMe: boolean;
  receivedAt: string;
}

export type IncomingMessageHandler = (
  message: IncomingMessagePayload
) => void | Promise<void>;

interface ExtractedText {
  text: string;
  messageType: string;
}

export interface BaileysTransportOptions {
  authDir: string;
  printQR: boolean;
  qrImagePath: string;
  browserName: string;
  logger: Pick<AppLogger, 'info' | 'warn' | 'error'>;
  /** First wait before reconnecting. Doubles up to a minute. */
  reconnectBaseMs?: number;
}

const CONNECT_ATTEMPTS = 5;
const RECONNECT_MAX_MS = 60_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

const LOGGED_OUT = 'whatsapp_logged_out_relink_required';

const closeReason = (error: unknown): string => {
  const statusCode = error instanceof Boom ? error.output.statusCode : 500;
  return statusCode === DisconnectReason.loggedOut
    ? LOGGED_OUT
    : `whatsapp_connection_closed:${statusCode}`;
};

export class BaileysWhatsAppTransport implements WhatsAppTransport {
  private socket: WASocket | null = null;
  private connected = false;
  private shouldReconnect = true;
  private connectingPromise: Promise<void> | null = null;
  private incomingMessageHandler: IncomingMessageHandler | null = null;

  public constructor(private readonly options: BaileysTransportOptions) {}

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }
    this.shouldReconnect = true;
    this.connectingPromise ??= this.connectWithRetries(
      CONNECT_ATTEMPTS
    ).finally(() => {
      this.connectingPromise = null;
    });
    return this.connectingPromise;
  }

  async isHealthy(): Promise<boolean> {
    return this.connected;
  }

  async resolveTarget(type: TargetType, ref: string): Promise<string> {
    const socket = this.requireSocket();

    if (type === 'user') {
      if (ref.endsWith('@s.whatsapp.net')) {
        return jidNormalizedUser(ref);
      }
      const digits = ref.replace(/[^0-9]/g, '');
      if (!digits) {
        throw new Error(`invalid_user_target_ref:${ref}`);
      }
      return jidNormalizedUser(`${digits}@s.whatsapp.net`);
    }

    if (ref.endsWith('@g.us')) {
      return ref;
    }

    const groups = await socket.groupFetchAllParticipating();
    const byId = groups[ref];
    if (byId) {
      return byId.id;
    }

    const lowered = ref.trim().toLowerCase();
    for (const group of Object.values(groups)) {
      if (group.subject?.trim().toLowerCase() === lowered) {
        return group.id;
      }
    }

    throw new Error(`group_target_not_found:${ref}`);
  }

  async sendText(
    targetId: string,
    text: string,
    messageId: string
  ): Promise<void> {
    const socket = this.requireSocket();
    try {
      await socket.sendMessage(targetId, { text }, { messageId });
    } catch (error) {
      // Baileys raises this before it writes to the connection. Any other error may come after.
      if (
        error instanceof Boom &&
        error.output.statusCode === DisconnectReason.connectionClosed
      ) {
        throw new NotSentError(error.message);
      }
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    this.shouldReconnect = false;
    this.connected = false;

    const socket = this.socket;
    this.socket = null;

    if (socket?.ws) {
      try {
        socket.ws.close();
      } catch {
        // no-op
      }
    }
  }

  setIncomingMessageHandler(handler: IncomingMessageHandler): void {
    this.incomingMessageHandler = handler;
  }

  /** WhatsApp closes the first connection right after a QR scan, so one failed attempt is normal. */
  private async connectWithRetries(maxAttempts: number): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.openSocket();
        this.options.logger.info({ attempt }, 'whatsapp_connected');
        return;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (
          reason === LOGGED_OUT ||
          !this.shouldReconnect ||
          attempt >= maxAttempts
        ) {
          throw error;
        }
        const delayMs = Math.min(
          RECONNECT_MAX_MS,
          (this.options.reconnectBaseMs ?? 2000) * 2 ** (attempt - 1)
        );
        this.options.logger.warn(
          { attempt, delayMs, reason },
          'whatsapp_connect_retry'
        );
        await sleep(delayMs);
        if (!this.shouldReconnect) {
          throw error;
        }
      }
    }
  }

  private async openSocket(): Promise<void> {
    const { state, saveCreds } = await useMultiFileAuthState(
      this.options.authDir
    );
    const { version } = await fetchLatestBaileysVersion();

    const socket = makeWASocket({
      auth: state,
      version,
      browser: [this.options.browserName, 'Chrome', '1.0.0']
    });
    this.socket = socket;

    socket.ev.on('creds.update', saveCreds);
    socket.ev.on('messages.upsert', (update) => {
      void this.handleMessagesUpsert(update.messages ?? []);
    });

    await new Promise<void>((opened, failed) => {
      let wasOpen = false;
      // Stays attached for the life of the socket: a drop hours later must be noticed too.
      socket.ev.on('connection.update', (update) => {
        if (this.socket !== socket) {
          return;
        }
        if (update.qr) {
          this.showQr(update.qr);
        }
        if (update.connection === 'open') {
          wasOpen = true;
          this.connected = true;
          opened();
        }
        if (update.connection === 'close') {
          this.connected = false;
          this.socket = null;
          const reason = closeReason(update.lastDisconnect?.error);
          failed(new Error(reason));
          if (wasOpen) {
            this.handleDrop(reason);
          }
        }
      });
    });
  }

  private handleDrop(reason: string): void {
    if (reason === LOGGED_OUT) {
      this.options.logger.error({ reason }, 'whatsapp_logged_out');
      return;
    }
    if (!this.shouldReconnect) {
      return;
    }
    this.options.logger.warn({ reason }, 'whatsapp_connection_dropped');
    this.connectingPromise ??= this.connectWithRetries(
      Number.POSITIVE_INFINITY
    ).finally(() => {
      this.connectingPromise = null;
    });
    this.connectingPromise.catch((error: unknown) => {
      this.options.logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        'whatsapp_reconnect_stopped'
      );
    });
  }

  private showQr(qr: string): void {
    if (this.options.printQR) {
      qrcode.generate(qr, { small: true });
    }
    const out = pathResolve(process.cwd(), this.options.qrImagePath);
    mkdirSync(dirname(out), { recursive: true });
    QRCode.toFile(out, qr, { margin: 1, width: 512 }).then(
      () => console.log(`WHATSAPP_QR_IMAGE ${out}`),
      (error: unknown) =>
        this.options.logger.warn(
          { error: String(error) },
          'whatsapp_qr_image_failed'
        )
    );
  }

  private requireSocket(): WASocket {
    if (!this.socket || !this.connected) {
      throw new NotSentError('whatsapp_transport_not_connected');
    }
    return this.socket;
  }

  private async handleMessagesUpsert(
    messages: proto.IWebMessageInfo[]
  ): Promise<void> {
    if (!this.incomingMessageHandler) {
      return;
    }

    for (const entry of messages) {
      const key = entry.key;
      const chatId = key?.remoteJid ?? '';
      if (!chatId || chatId === 'status@broadcast') {
        continue;
      }

      const extracted = this.extractText(entry.message ?? undefined);
      if (!extracted) {
        continue;
      }

      const senderId = key?.participant || key?.remoteJid || '';
      if (!senderId) {
        continue;
      }

      const timestampSeconds = Number(entry.messageTimestamp ?? 0);
      const receivedAt =
        Number.isFinite(timestampSeconds) && timestampSeconds > 0
          ? new Date(timestampSeconds * 1000).toISOString()
          : new Date().toISOString();

      await this.incomingMessageHandler({
        transportMessageId: key?.id ?? null,
        chatId,
        senderId,
        pushName: entry.pushName ?? null,
        text: extracted.text,
        messageType: extracted.messageType,
        isGroup: chatId.endsWith('@g.us'),
        fromMe: key?.fromMe === true,
        receivedAt
      });
    }
  }

  private extractText(
    message: proto.IMessage | undefined
  ): ExtractedText | null {
    if (!message) {
      return null;
    }

    if (message.conversation) {
      return { text: message.conversation, messageType: 'conversation' };
    }
    if (message.extendedTextMessage?.text) {
      return {
        text: message.extendedTextMessage.text,
        messageType: 'extendedTextMessage'
      };
    }
    if (message.imageMessage?.caption) {
      return {
        text: message.imageMessage.caption,
        messageType: 'imageMessage'
      };
    }
    if (message.videoMessage?.caption) {
      return {
        text: message.videoMessage.caption,
        messageType: 'videoMessage'
      };
    }
    if (message.documentMessage?.caption) {
      return {
        text: message.documentMessage.caption,
        messageType: 'documentMessage'
      };
    }
    if (message.ephemeralMessage?.message) {
      const nested = this.extractText(message.ephemeralMessage.message);
      if (nested) {
        return nested;
      }
    }
    if (message.viewOnceMessage?.message) {
      const nested = this.extractText(message.viewOnceMessage.message);
      if (nested) {
        return nested;
      }
    }
    if (message.viewOnceMessageV2?.message) {
      const nested = this.extractText(message.viewOnceMessageV2.message);
      if (nested) {
        return nested;
      }
    }

    return null;
  }
}
