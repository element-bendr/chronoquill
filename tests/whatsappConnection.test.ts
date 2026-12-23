import { EventEmitter } from 'node:events';
import { Boom } from '@hapi/boom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BaileysWhatsAppTransport,
  NotSentError
} from '../src/adapters/whatsapp';

interface FakeSocket {
  ev: EventEmitter;
  ws: { close(): void };
  sendMessage: ReturnType<typeof vi.fn>;
}
const fake = vi.hoisted(() => ({
  sockets: [] as FakeSocket[],
  onCreate: (_: FakeSocket, _n: number): void => undefined
}));

vi.mock('@whiskeysockets/baileys', async (original) => ({
  ...(await original<object>()),
  default: () => {
    const socket: FakeSocket = {
      ev: new EventEmitter(),
      ws: { close: () => undefined },
      sendMessage: vi.fn()
    };
    fake.sockets.push(socket);
    setTimeout(() => fake.onCreate(socket, fake.sockets.length), 1);
    return socket;
  },
  useMultiFileAuthState: async () => ({
    state: {},
    saveCreds: () => undefined
  }),
  fetchLatestBaileysVersion: async () => ({ version: [1, 1, 1] })
}));

const open = (s: FakeSocket) =>
  s.ev.emit('connection.update', { connection: 'open' });
const close = (s: FakeSocket, statusCode: number) =>
  s.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: new Boom('closed', { statusCode }) }
  });
const make = () =>
  new BaileysWhatsAppTransport({
    authDir: 'unused',
    printQR: false,
    qrImagePath: 'unused',
    browserName: 'test',
    reconnectBaseMs: 5,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any
  });

describe('WhatsApp connection', () => {
  beforeEach(() => {
    fake.sockets.length = 0;
    fake.onCreate = open;
  });

  it('notices a drop long after connecting, and reconnects', async () => {
    const transport = make();
    await transport.connect();
    close(fake.sockets[0], 408);
    expect(await transport.isHealthy()).toBe(false);
    await vi.waitFor(async () =>
      expect(await transport.isHealthy()).toBe(true)
    );
    expect(fake.sockets).toHaveLength(2);
  });

  it('survives the restart WhatsApp asks for after a QR scan', async () => {
    fake.onCreate = (socket, n) =>
      n === 1 ? close(socket, 515) : open(socket);
    await make().connect();
    expect(fake.sockets).toHaveLength(2);
  });

  it('does not reconnect after a logout or a requested disconnect', async () => {
    const loggedOut = make();
    await loggedOut.connect();
    close(fake.sockets[0], 401);
    const stopped = make();
    await stopped.connect();
    await stopped.disconnect();
    close(fake.sockets[1], 428);
    await new Promise((done) => setTimeout(done, 40));
    expect(fake.sockets).toHaveLength(2);
  });

  it('says a message was not sent only when that is certain', async () => {
    const transport = make();
    await expect(transport.sendText('a', 'b', 'id')).rejects.toBeInstanceOf(
      NotSentError
    );
    await transport.connect();
    const { sendMessage } = fake.sockets[0];
    sendMessage.mockRejectedValueOnce(
      new Boom('Connection Closed', { statusCode: 428 })
    );
    await expect(transport.sendText('a', 'b', 'id')).rejects.toBeInstanceOf(
      NotSentError
    );
    sendMessage.mockRejectedValueOnce(
      new Boom('Timed Out', { statusCode: 408 })
    );
    await expect(transport.sendText('a', 'b', 'id')).rejects.not.toBeInstanceOf(
      NotSentError
    );
    sendMessage.mockResolvedValueOnce({});
    await transport.sendText('a', 'b', 'id');
    expect(sendMessage).toHaveBeenLastCalledWith(
      'a',
      { text: 'b' },
      { messageId: 'id' }
    );
  });
});
