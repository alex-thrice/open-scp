import { i18n } from '@renderer/i18n';
import { serverError, sessionHeaders } from './api';
import { sessionFetch } from './browserSession';

export interface TerminalSize {
  cols: number;
  rows: number;
}

const terminalRequest = async (
  session: string,
  action: 'open' | 'stream' | 'input' | 'resize' | 'close',
  terminal?: string,
  body?: string | Uint8Array<ArrayBuffer>,
  signal?: AbortSignal,
) => {
  const response = await sessionFetch('/api/remote/terminal/' + action, {
    method: action === 'stream' ? 'GET' : 'POST',
    headers: {
      ...sessionHeaders(session),
      ...(terminal && { 'X-OpenSCP-Terminal': terminal }),
      ...(body && {
        'Content-Type': typeof body === 'string' ? 'application/json' : 'application/octet-stream',
      }),
    },
    ...(body && { body }),
    ...(signal && { signal }),
    ...(action === 'close' && { keepalive: true }),
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    if (failure?.error === 'unsupported') throw new Error(i18n.t('web.terminalUnsupported'));
    if (failure?.error === 'terminal_closed') throw new Error(i18n.t('web.terminalEnded'));
    if (response.status === 409) throw new Error(i18n.t('web.terminalBusy'));
    throw serverError(failure);
  }
  return response;
};

export const openTerminal = async (
  session: string,
  size: TerminalSize,
  directory: string,
  signal: AbortSignal,
) => {
  const response = await terminalRequest(
    session,
    'open',
    undefined,
    JSON.stringify({ ...size, directory }),
    AbortSignal.any([signal, AbortSignal.timeout(20000)]),
  );
  const result: { terminalId: string } = await response.json();
  return result.terminalId;
};

export const terminalStream = async (session: string, terminal: string, signal: AbortSignal) => {
  const response = await terminalRequest(session, 'stream', terminal, undefined, signal);
  if (!response.body) throw new Error(i18n.t('web.terminalEnded'));
  return response.body;
};

export const terminalInput = (
  session: string,
  terminal: string,
  data: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
) => terminalRequest(session, 'input', terminal, data, signal);

export const resizeTerminal = (
  session: string,
  terminal: string,
  size: TerminalSize,
  signal: AbortSignal,
) => terminalRequest(session, 'resize', terminal, JSON.stringify(size), signal);

export const closeTerminal = (session: string, terminal: string) =>
  terminalRequest(session, 'close', terminal, '{}');
