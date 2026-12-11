import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Dialog } from '@renderer/components/Dialog';
import { errorMessage } from './api';
import {
  closeTerminal,
  openTerminal,
  resizeTerminal,
  terminalInput,
  terminalStream,
} from './terminalApi';
import '@xterm/xterm/css/xterm.css';

const inputPacketBytes = 16 * 1024;
const inputQueueBytes = 256 * 1024;

export default function TerminalDialog({
  session,
  name,
  directory,
  onClose,
}: {
  session: string;
  name: string;
  directory: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<'opening' | 'open' | 'ended'>('opening');
  const [failure, setFailure] = useState('');
  const [inputLimited, setInputLimited] = useState(false);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const controller = new AbortController();
    const { signal } = controller;
    const emulator = new Terminal({
      cursorBlink: true,
      scrollback: 2500,
      fontSize: 14,
      disableStdin: true,
      linkHandler: { activate: () => undefined },
      theme: { background: '#101722', foreground: '#e5edf8', cursor: '#e5edf8' },
    });
    const fit = new FitAddon();
    emulator.loadAddon(fit);
    emulator.open(element);
    fit.fit();
    const dims = () => ({
      cols: Math.max(1, Math.min(512, emulator.cols)),
      rows: Math.max(1, Math.min(256, emulator.rows)),
    });
    let shell: string | undefined;
    let inputInFlight = false;
    let sizeInFlight = false;
    let lastSize = dims();
    let queuedBytes = 0;
    const pending: Uint8Array<ArrayBuffer>[] = [];
    const encoder = new TextEncoder();
    const stop = () => {
      controller.abort();
      pending.length = 0;
      if (shell) {
        void closeTerminal(session, shell).catch(() => undefined);
        shell = undefined;
      }
    };
    const finish = (error?: unknown) => {
      if (signal.aborted) return;
      if (error !== undefined) setFailure(errorMessage(error));
      emulator.options.disableStdin = true;
      setPhase('ended');
      stop();
    };

    const syncSize = async () => {
      if (sizeInFlight || !shell || signal.aborted) return;
      sizeInFlight = true;
      try {
        for (;;) {
          const size = dims();
          if (
            !shell ||
            signal.aborted ||
            (size.cols === lastSize.cols && size.rows === lastSize.rows)
          )
            break;
          await resizeTerminal(session, shell, size, signal);
          lastSize = size;
        }
      } catch (error) {
        finish(error);
      } finally {
        sizeInFlight = false;
      }
    };
    const drain = async () => {
      if (inputInFlight || !shell || signal.aborted) return;
      inputInFlight = true;
      try {
        while (pending.length && shell && !signal.aborted) {
          const packet = new Uint8Array(Math.min(queuedBytes, inputPacketBytes));
          let cursor = 0;
          while (cursor < packet.length) {
            const first = pending[0];
            if (!first) break;
            const size = Math.min(first.length, packet.length - cursor);
            packet.set(first.subarray(0, size), cursor);
            cursor += size;
            if (size === first.length) pending.shift();
            else pending[0] = first.subarray(size);
          }
          queuedBytes -= cursor;
          await terminalInput(session, shell, packet.subarray(0, cursor), signal);
        }
      } catch (error) {
        finish(error);
      } finally {
        inputInFlight = false;
      }
    };
    const queue = (bytes: Uint8Array<ArrayBuffer>) => {
      if (!bytes.length || !shell || signal.aborted) return;
      if (queuedBytes + bytes.length > inputQueueBytes) {
        setInputLimited(true);
        return;
      }
      setInputLimited(false);
      pending.push(bytes);
      queuedBytes += bytes.length;
      void drain();
    };
    emulator.onData((data) => queue(encoder.encode(data)));
    emulator.onBinary((data) => queue(Uint8Array.from(data, (byte) => byte.charCodeAt(0))));
    emulator.onResize(() => void syncSize());
    let resizeFrame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        if (!signal.aborted) fit.fit();
      });
    });
    observer.observe(element);

    void (async () => {
      try {
        const terminal = await openTerminal(session, lastSize, directory, signal);
        if (signal.aborted) {
          void closeTerminal(session, terminal).catch(() => undefined);
          return;
        }
        shell = terminal;
        const stream = await terminalStream(session, terminal, signal);
        if (signal.aborted) {
          await stream.cancel().catch(() => undefined);
          return;
        }
        setPhase('open');
        emulator.options.disableStdin = false;
        emulator.focus();
        void syncSize();
        const reader = stream.getReader();
        try {
          while (!signal.aborted) {
            const { done, value } = await reader.read();
            if (done || signal.aborted) break;
            await new Promise<void>((resolve) => {
              const complete = () => {
                signal.removeEventListener('abort', complete);
                resolve();
              };
              signal.addEventListener('abort', complete, { once: true });
              emulator.write(value, complete);
            });
          }
        } finally {
          reader.releaseLock();
        }
        finish();
      } catch (error) {
        finish(error);
      }
    })();
    return () => {
      stop();
      observer.disconnect();
      cancelAnimationFrame(resizeFrame);
      emulator.dispose();
    };
  }, [session, directory]);

  return (
    <Dialog
      title={t('web.terminalTitle', { name })}
      onClose={onClose}
      closeOnEscape={false}
      className="web-terminal-dialog"
      footer={
        <button type="button" onClick={onClose}>
          {t('library.close')}
        </button>
      }
    >
      {failure ? (
        <p role="alert" className="inline-error">
          {failure}
        </p>
      ) : (
        <p role="status" className="web-terminal-status">
          {t(
            phase === 'opening'
              ? 'web.terminalOpening'
              : phase === 'ended'
                ? 'web.terminalEnded'
                : 'web.terminalConnected',
          )}
        </p>
      )}
      {inputLimited && (
        <p role="alert" className="inline-error">
          {t('web.terminalInputLimit')}
        </p>
      )}
      <div className="web-terminal-host" ref={host} data-testid="ssh-terminal" />
    </Dialog>
  );
}
