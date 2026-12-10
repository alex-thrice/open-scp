import type { Client, ClientChannel } from 'ssh2';
import {
  ProviderError,
  providerErrorCodes,
  type ProviderErrorCode,
  type ProviderOperation,
} from '@shared/providers/provider-error';

export const scpFailure = (code: ProviderErrorCode, operation: ProviderOperation) =>
  new ProviderError(code, { provider: 'scp', operation });

export const scpExit = {
  notFound: 40,
  accessDenied: 41,
  conflict: 42,
  unsupported: 43,
};

const exitErrors = new Map<number, ProviderErrorCode>([
  [scpExit.notFound, providerErrorCodes.notFound],
  [scpExit.accessDenied, providerErrorCodes.accessDenied],
  [scpExit.conflict, providerErrorCodes.conflict],
  [scpExit.unsupported, providerErrorCodes.unsupported],
]);

export class ScpChannel {
  private readonly reader: AsyncIterator<Buffer>;
  private readonly closed: Promise<number | undefined>;
  private readonly stopped = new AbortController();
  private pending: Buffer = Buffer.alloc(0);

  public static open(
    client: Client,
    command: string,
    timeout: number,
    operation: ProviderOperation,
    signal?: AbortSignal,
  ): Promise<ScpChannel> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(scpFailure(providerErrorCodes.cancelled, operation));
        return;
      }
      let settled = false;
      const finish = () => {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      };
      const abort = () => {
        finish();
        reject(scpFailure(providerErrorCodes.cancelled, operation));
      };
      const timer = setTimeout(() => {
        finish();
        reject(scpFailure(providerErrorCodes.ioError, operation));
      }, timeout);
      signal?.addEventListener('abort', abort, { once: true });
      try {
        client.exec(command, (error, channel) => {
          if (settled) {
            channel?.destroy();
            return;
          }
          finish();
          if (error) reject(scpFailure(providerErrorCodes.ioError, operation));
          else resolve(new ScpChannel(channel, timeout, operation, signal));
        });
      } catch {
        finish();
        reject(scpFailure(providerErrorCodes.ioError, operation));
      }
    });
  }

  private constructor(
    private readonly channel: ClientChannel,
    private readonly timeout: number,
    private readonly operation: ProviderOperation,
    private readonly signal?: AbortSignal,
  ) {
    this.reader = channel[Symbol.asyncIterator]();
    this.closed = new Promise((resolve) => {
      channel.once('close', (code: number | undefined) => {
        signal?.removeEventListener('abort', this.cancel);
        resolve(code);
      });
    });
    channel.on('error', () => this.stop(providerErrorCodes.ioError));
    channel.stderr.on('error', () => this.stop(providerErrorCodes.ioError));
    channel.stderr.resume();
    signal?.addEventListener('abort', this.cancel, { once: true });
  }

  public readonly cancel = (): void => this.stop(providerErrorCodes.cancelled);

  private stop(code: ProviderErrorCode): void {
    if (this.stopped.signal.aborted) return;
    this.signal?.removeEventListener('abort', this.cancel);
    this.stopped.abort(scpFailure(code, this.operation));
    this.channel.destroy();
  }

  private async wait<T>(action: () => Promise<T>): Promise<T> {
    const signal = this.stopped.signal;
    signal.throwIfAborted();
    let abort: (() => void) | undefined;
    const timer = setTimeout(() => this.stop(providerErrorCodes.ioError), this.timeout);
    try {
      return await Promise.race([
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        }),
        action(),
      ]);
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      this.stop(providerErrorCodes.ioError);
      throw scpFailure(providerErrorCodes.ioError, this.operation);
    } finally {
      clearTimeout(timer);
      if (abort) signal.removeEventListener('abort', abort);
    }
  }

  public async write(chunk: Uint8Array | string): Promise<void> {
    await this.wait(
      () =>
        new Promise<void>((resolve, reject) => {
          this.channel.write(chunk, (error) => (error ? reject(error) : resolve()));
        }),
    );
  }

  private async fill(): Promise<boolean> {
    if (this.pending.length === 0) {
      const next = await this.wait(() => this.reader.next());
      if (next.done) {
        await this.checkExit();
        return false;
      }
      this.pending = next.value;
    }
    return true;
  }

  public async data(maxLength: number): Promise<Buffer> {
    if (!(await this.fill())) throw scpFailure(providerErrorCodes.ioError, this.operation);
    const chunk = this.pending.subarray(0, maxLength);
    this.pending = this.pending.subarray(chunk.length);
    return chunk;
  }

  public async header(): Promise<string> {
    const chunks: Buffer[] = [];
    let length = 0;
    while (await this.fill()) {
      const newline = this.pending.indexOf(10);
      const chunk = this.pending.subarray(0, newline < 0 ? undefined : newline);
      length += chunk.length;
      if (length > 4096) break;
      chunks.push(chunk);
      this.pending = this.pending.subarray(chunk.length + (newline < 0 ? 0 : 1));
      if (newline >= 0) {
        const header = Buffer.concat(chunks, length).toString('utf8');
        if (header.startsWith('\x01') || header.startsWith('\x02')) break;
        return header;
      }
    }
    throw scpFailure(providerErrorCodes.ioError, this.operation);
  }

  public async acknowledge(): Promise<void> {
    if ((await this.data(1))[0] !== 0) throw scpFailure(providerErrorCodes.ioError, this.operation);
  }

  private async checkExit(): Promise<void> {
    const code = await this.wait(() => this.closed);
    if (code !== 0)
      throw scpFailure(exitErrors.get(code ?? -1) ?? providerErrorCodes.ioError, this.operation);
  }

  public async output(): Promise<Buffer> {
    this.channel.end();
    const chunks: Buffer[] = [];
    while (await this.fill()) {
      chunks.push(this.pending);
      this.pending = Buffer.alloc(0);
    }
    return Buffer.concat(chunks);
  }

  public async finish(): Promise<void> {
    this.channel.end();
    if (await this.fill()) throw scpFailure(providerErrorCodes.ioError, this.operation);
  }
}
