import type { Client, ClientChannel } from 'ssh2';

// В строку запуска SSH попадают только восьмеричные байты, даже если имя папки
// содержит кавычки, подстановки команд или специфичные для другой оболочки символы.
const octal = (value: string) =>
  Array.from(Buffer.from(value, 'utf8'), (byte) => '\\0' + byte.toString(8).padStart(3, '0')).join(
    '',
  );

const marker = 'OpenSCP';
const probeCommand = `/bin/sh -c 'printf "%b" "$1"' openscp '${octal(marker)}'`;

// Проверяем именно используемый способ запуска, без PTY, пути и ввода в интерактивный канал.
const supportsStartup = (client: Client, signal: AbortSignal) =>
  new Promise<boolean>((resolve) => {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    let probe: ClientChannel | undefined;
    let result = '';
    let finished = false;
    const finish = (success: boolean) => {
      if (finished) return;
      finished = true;
      timeout.removeEventListener('abort', cancel);
      probe?.destroy();
      resolve(success);
    };
    const cancel = () => finish(false);
    timeout.addEventListener('abort', cancel, { once: true });
    client.exec(probeCommand, (error, channel) => {
      if (error) return cancel();
      if (finished) {
        channel.destroy();
        return;
      }
      probe = channel;
      channel.on('error', cancel);
      channel.stderr.on('error', cancel);
      channel.stderr.on('data', cancel);
      channel.on('data', (chunk: Buffer) => {
        result += chunk.toString();
        if (!marker.startsWith(result)) cancel();
      });
      channel.once('end', () => finish(result === marker));
      channel.once('close', cancel);
      channel.end();
    });
  });

export const terminalStartup = async (
  client: Client,
  directory: string | undefined,
  signal: AbortSignal,
) => {
  if (!directory || Buffer.byteLength(directory) > 4096 || !(await supportsStartup(client, signal)))
    return undefined;
  // Если каталог исчез или недоступен оболочке, остаёмся в исходном каталоге SSH.
  const start = 'path=$(printf "%b" "$1") && cd "$path"; exec "${SHELL:-/bin/sh}" -l';
  return `/bin/sh -c '${start}' openscp '${octal(directory)}'`;
};
