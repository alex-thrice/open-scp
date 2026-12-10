import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { ClientChannel } from 'ssh2';
import { z } from 'zod';
import { applicationErrorCodes as codes } from '@shared/errors/application-error';
import { absoluteRemotePathSchema } from '@shared/models/absolute-remote-path';
import { ApplicationError } from '../main/ipc/application-error';

export const terminalSize = z.strictObject({
  cols: z.number().int().min(1).max(512),
  rows: z.number().int().min(1).max(256),
});
type TerminalSize = z.infer<typeof terminalSize>;
export const terminalOptions = terminalSize.extend({
  directory: absoluteRemotePathSchema.optional(),
});
type TerminalOptions = z.infer<typeof terminalOptions>;
type TerminalChannel = Duplex & Pick<ClientChannel, 'stderr' | 'setWindow'>;
interface TerminalConnection {
  openTerminal(options: TerminalOptions, signal: AbortSignal): Promise<TerminalChannel>;
}

export class TerminalClosed extends Error {}

export class WebTerminal {
  public readonly id = randomUUID();
  private readonly lifetime = new AbortController();
  private channel: TerminalChannel | undefined;
  private streaming = false;
  private writing = false;
  private intervalStart = 0;
  private requests = 0;
  private bytes = 0;
  private timer: NodeJS.Timeout | undefined;

  public get closed(): boolean {
    return this.lifetime.signal.aborted;
  }

  public get isOpen(): boolean {
    return this.channel !== undefined && !this.closed;
  }

  public readonly close = () => {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.lifetime.abort();
    this.channel?.destroy();
    this.channel = undefined;
  };

  public async open(connection: TerminalConnection, options: TerminalOptions, signal: AbortSignal) {
    signal.throwIfAborted();
    signal.addEventListener('abort', this.close, { once: true });
    this.timer = setTimeout(this.close, 30000).unref();
    try {
      const channel = await connection.openTerminal(options, this.lifetime.signal);
      if (this.closed) {
        channel.destroy();
        throw new TerminalClosed();
      }
      this.channel = channel;
      channel.once('close', this.close);
      channel.once('end', this.close);
      channel.on('error', this.close);
      channel.stderr.on('error', this.close);
      // Браузер мог закрыть вкладку между получением идентификатора и подключением потока.
      this.timer.refresh();
    } catch (error) {
      if (this.closed) throw new TerminalClosed();
      this.close();
      throw error;
    } finally {
      signal.removeEventListener('abort', this.close);
    }
  }

  private readonly activity = () => this.timer?.refresh();

  public async stream(response: ServerResponse, signal: AbortSignal) {
    const channel = this.channel;
    if (!channel) throw new TerminalClosed();
    if (this.streaming) throw new ApplicationError(codes.providerConflict);
    signal.throwIfAborted();
    this.streaming = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(this.close, 15 * 60 * 1000).unref();
    signal.addEventListener('abort', this.close, { once: true });
    try {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      response.flushHeaders();
      const finished = new Promise<void>((resolve) => {
        this.lifetime.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      for (const output of [channel, channel.stderr]) {
        output.pipe(response, { end: false });
        output.on('data', this.activity);
      }
      await finished;
    } finally {
      signal.removeEventListener('abort', this.close);
      for (const output of [channel, channel.stderr]) {
        output.unpipe(response);
        output.off('data', this.activity);
      }
      this.close();
      if (!response.destroyed) response.end();
    }
  }

  private activeChannel() {
    if (!this.channel || !this.streaming) throw new TerminalClosed();
    if (Date.now() - this.intervalStart >= 1000) {
      this.intervalStart = Date.now();
      this.requests = this.bytes = 0;
    }
    if (++this.requests > 200) throw new ApplicationError(codes.providerRateLimited);
    return this.channel;
  }

  public resize({ cols, rows }: TerminalSize) {
    this.activeChannel().setWindow(rows, cols, 0, 0);
    this.activity();
  }

  public async input(read: () => Promise<Buffer>, signal: AbortSignal) {
    const channel = this.activeChannel();
    if (this.writing) throw new ApplicationError(codes.providerRateLimited);
    this.writing = true;
    try {
      const data = await read();
      signal.throwIfAborted();
      if (this.closed) throw new TerminalClosed();
      if (!data.length) throw new ApplicationError(codes.invalidIpcPayload);
      this.bytes += data.length;
      if (this.bytes > 1024 * 1024) throw new ApplicationError(codes.providerRateLimited);
      this.activity();
      // Следующая порция ввода разрешена только после того, как SSH принял предыдущую.
      await new Promise<void>((resolve, reject) => {
        const cancelled = () => reject(new TerminalClosed());
        this.lifetime.signal.addEventListener('abort', cancelled, { once: true });
        channel.write(data, (error) => {
          this.lifetime.signal.removeEventListener('abort', cancelled);
          if (error) reject(new TerminalClosed());
          else resolve();
        });
      });
    } finally {
      this.writing = false;
    }
  }
}
