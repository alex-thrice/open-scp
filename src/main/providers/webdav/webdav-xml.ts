import { DOMParser } from '@xmldom/xmldom';
import { createRemoteProviderPath } from '@shared/models/provider-path';
import { absoluteRemotePathSchema } from '@shared/models/absolute-remote-path';
import type { FileSystemEntry } from '@shared/models/file-system-entry';
import {
  ProviderError,
  providerErrorCodes,
  type ProviderOperation,
} from '@shared/providers/provider-error';
import { webDavStatusError, type DavKind } from './webdav-transport';

const malformed = (operation: ProviderOperation, provider: DavKind) =>
  new ProviderError(providerErrorCodes.ioError, { provider, operation });
const children = (element: Element, name: string): Element[] =>
  Array.from(element.childNodes).filter(
    (node): node is Element =>
      node.nodeType === 1 &&
      (node as Element).namespaceURI === 'DAV:' &&
      (node as Element).localName === name,
  );
const child = (element: Element, name: string): Element | undefined => children(element, name)[0];
const text = (element: Element, name: string): string | undefined =>
  child(element, name)?.textContent ?? undefined;
const statusCode = (
  status: string | undefined,
  operation: ProviderOperation,
  provider: DavKind,
): number => {
  const match = /^HTTP\/\d(?:\.\d)? ([1-5]\d\d)(?:\s.*)?$/u.exec(status?.trim() ?? '');
  if (!match) throw malformed(operation, provider);
  return Number(match[1]);
};

const documentResponses = (
  xml: string,
  operation: ProviderOperation,
  provider: DavKind,
): Element[] => {
  if (/<!\s*(?:DOCTYPE|ENTITY)/iu.test(xml)) throw malformed(operation, provider);
  let invalid = false;
  const document = new DOMParser({
    errorHandler: {
      warning: () => {
        invalid = true;
      },
      error: () => {
        invalid = true;
      },
      fatalError: () => {
        invalid = true;
      },
    },
  }).parseFromString(xml, 'text/xml');
  const root = document.documentElement;
  if (invalid || !root || root.namespaceURI !== 'DAV:' || root.localName !== 'multistatus')
    throw malformed(operation, provider);
  const responses = children(root, 'response');
  if (!responses.length) throw malformed(operation, provider);
  return responses;
};

export const checkWebDavMultiStatus = (
  xml: string,
  operation: ProviderOperation,
  provider: DavKind,
): void => {
  for (const response of documentResponses(xml, operation, provider)) {
    const status = statusCode(text(response, 'status'), operation, provider);
    if (status < 200 || status >= 300) throw webDavStatusError(status, operation, provider);
  }
};

const hrefPath = (
  href: string | undefined,
  requestUrl: URL,
  rootUrl: URL,
  operation: ProviderOperation,
  provider: DavKind,
): string => {
  try {
    if (!href) throw malformed(operation, provider);
    const url = new URL(href, requestUrl);
    if (url.origin !== requestUrl.origin || url.username || url.password || url.search || url.hash)
      throw malformed(operation, provider);
    const decodePath = (pathname: string) =>
      pathname
        .split('/')
        .map((segment) => {
          const value = decodeURIComponent(segment);
          if (value.includes('/') || value.includes('\\')) throw malformed(operation, provider);
          return value;
        })
        .join('/');
    const root = decodePath(rootUrl.pathname).replace(/\/$/u, '');
    const absolute = decodePath(url.pathname);
    if (absolute !== root && !absolute.startsWith(root + '/')) throw malformed(operation, provider);
    const path = absolute.slice(root.length) || '/';
    if (!absoluteRemotePathSchema.safeParse(path).success) throw malformed(operation, provider);
    return path === '/' ? '/' : path.replace(/\/$/u, '');
  } catch {
    throw malformed(operation, provider);
  }
};

export const parseWebDavEntries = (
  xml: string,
  requestUrl: URL,
  rootUrl: URL,
  operation: ProviderOperation,
  provider: DavKind,
): FileSystemEntry[] => {
  const paths = new Set<string>();
  return documentResponses(xml, operation, provider).map((response) => {
    const path = hrefPath(text(response, 'href'), requestUrl, rootUrl, operation, provider);
    if (paths.has(path)) throw malformed(operation, provider);
    paths.add(path);
    const responseStatus = text(response, 'status');
    if (responseStatus !== undefined) {
      const status = statusCode(responseStatus, operation, provider);
      if (status < 200 || status >= 300) throw webDavStatusError(status, operation, provider);
    }
    const properties = new Map<string, Element>();
    for (const propstat of children(response, 'propstat')) {
      const status = statusCode(text(propstat, 'status'), operation, provider);
      if (status < 200 || status >= 300) {
        if (status !== 404) throw webDavStatusError(status, operation, provider);
        continue;
      }
      const prop = child(propstat, 'prop');
      if (!prop) throw malformed(operation, provider);
      for (const node of Array.from(prop.childNodes))
        if (node.nodeType === 1 && (node as Element).namespaceURI === 'DAV:')
          properties.set((node as Element).localName, node as Element);
    }
    const resourceType = properties.get('resourcetype');
    if (!resourceType) throw malformed(operation, provider);
    const directory = !!child(resourceType, 'collection');
    const length = properties.get('getcontentlength')?.textContent?.trim() ?? '';
    if (!directory && !/^\d+$/u.test(length)) throw malformed(operation, provider);
    const modified = properties.get('getlastmodified')?.textContent;
    const date = modified ? Date.parse(modified) : NaN;
    const etag = properties.get('getetag')?.textContent?.trim();
    return {
      path: createRemoteProviderPath(provider, path),
      name: path.split('/').at(-1) || '/',
      kind: directory ? 'directory' : 'file',
      size: directory ? 0n : BigInt(length),
      ...(Number.isNaN(date) ? {} : { modifiedAt: new Date(date).toISOString() }),
      ...(etag && /^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(etag) ? { versionTag: etag } : {}),
    };
  });
};
