import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { BlockList, isIP, Socket, type LookupFunction } from 'node:net';
import { domainToASCII } from 'node:url';
import { applicationErrorCodes } from '@shared/errors/application-error';
import { ApplicationError } from '../main/ipc/application-error';
import type { HttpAgentFactory } from '../main/oauth/http-client';

const specialIPv4 = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.31.196.0', 24],
  ['192.52.193.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['192.175.48.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  specialIPv4.addSubnet(address, bits);
}
specialIPv4.addAddress('168.63.129.16');

const privateIPv4 = new BlockList();
privateIPv4.addSubnet('10.0.0.0', 8);
privateIPv4.addSubnet('172.16.0.0', 12);
privateIPv4.addSubnet('192.168.0.0', 16);
const uniqueLocalIPv6 = new BlockList();
uniqueLocalIPv6.addSubnet('fd00::', 8, 'ipv6');
// IPv6-адрес метаданных EC2 входит в приватный диапазон.
const metadataIPv6 = new BlockList();
metadataIPv6.addAddress('fd00:ec2::254', 'ipv6');

const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
const specialIPv6 = new BlockList();
for (const [address, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['2620:4f:8000::', 48],
  ['3ffe::', 16],
  ['3fff::', 20],
] as const) {
  specialIPv6.addSubnet(address, bits, 'ipv6');
}

const denied = () => new ApplicationError(applicationErrorCodes.providerAccessDenied);

const endpointHost = (hostname: string) => {
  const host =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (isIP(host) === 6) return domainToASCII('[' + host + ']').slice(1, -1);
  return domainToASCII(host).toLowerCase().replace(/\.$/u, '');
};

const isServiceHost = (host: string) =>
  [
    process.env.OPENSCP_AUTH_ISSUER,
    process.env.OPENSCP_PUBLIC_URL,
    process.env.OPENSCP_ADMIN_URL,
  ].some((value) => {
    const endpoint = value ? URL.parse(value) : null;
    return endpoint !== null && endpointHost(endpoint.hostname) === endpointHost(host);
  });

export const isPublicAddress = (address: string): boolean => {
  if (address.includes('%')) return false;
  const family = isIP(address);
  if (family === 4) return !specialIPv4.check(address);
  return family === 6 && globalIPv6.check(address, 'ipv6') && !specialIPv6.check(address, 'ipv6');
};

const allowedCorporateAddress = (address: string): boolean => {
  if (address.includes('%')) return false;
  const family = isIP(address);
  return (
    isPublicAddress(address) ||
    (family === 4 && privateIPv4.check(address)) ||
    (family === 6 && uniqueLocalIPv6.check(address, 'ipv6') && !metadataIPv6.check(address, 'ipv6'))
  );
};

type OutboundScope = 'public' | 'corporate';
const addressAllowed = (address: string, scope: OutboundScope) =>
  (scope === 'public' ? isPublicAddress(address) : allowedCorporateAddress(address)) &&
  !isServiceHost(address);

const outboundHost = (value: string, scope: OutboundScope): string => {
  const host = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  if (!host || /[%\s/\\@?#]/u.test(host)) throw denied();
  if (isIP(host)) {
    if (!addressAllowed(host, scope)) throw denied();
    return host;
  }
  if (host.includes(':')) throw denied();
  const normalized = domainToASCII(host).toLowerCase().replace(/\.$/u, '');
  if (isIP(normalized)) {
    if (!addressAllowed(normalized, scope)) throw denied();
    return normalized;
  }
  const labels = normalized.split('.');
  if (
    normalized.length > 253 ||
    isServiceHost(normalized) ||
    normalized === 'localhost' ||
    (scope === 'public' && labels.length < 2) ||
    labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) ||
    (scope === 'public'
      ? ['.localhost', '.local', '.internal', '.home.arpa', '.onion']
      : ['.localhost', '.onion']
    ).some((suffix) => normalized.endsWith(suffix))
  )
    throw denied();
  return normalized;
};

type Resolve = (hostname: string) => Promise<readonly LookupAddress[]>;
const resolve: Resolve = (hostname) => lookup(hostname, { all: true });

const addressesInScope = async (
  hostname: string,
  scope: OutboundScope,
  resolveHost: Resolve,
): Promise<readonly LookupAddress[]> => {
  const host = outboundHost(hostname, scope);
  const family = isIP(host);
  if (family) return [{ address: host, family }];
  // Корпоративный профиль может ссылаться на сервис по короткому имени в сети развёртывания.
  const addresses = await resolveHost(scope === 'public' || host.includes('.') ? host + '.' : host);
  if (
    !addresses.length ||
    addresses.some(
      ({ address, family }) => isIP(address) !== family || !addressAllowed(address, scope),
    )
  )
    throw denied();
  return addresses;
};

export const publicAddresses = (hostname: string, resolveHost: Resolve = resolve) =>
  addressesInScope(hostname, 'public', resolveHost);

export const corporateAddresses = (hostname: string, resolveHost: Resolve = resolve) =>
  addressesInScope(hostname, 'corporate', resolveHost);

const resolveAddress = async (hostname: string, scope: OutboundScope): Promise<string> => {
  const addresses = await addressesInScope(hostname, scope, resolve);
  const address = addresses.find(({ family }) => family === 4) ?? addresses[0];
  if (!address) throw denied();
  return address.address;
};

export const resolvePublicAddress = (hostname: string) => resolveAddress(hostname, 'public');
export const resolveCorporateAddress = (hostname: string) => resolveAddress(hostname, 'corporate');

const createLookup =
  (scope: OutboundScope): LookupFunction =>
  (hostname, options, callback) => {
    void addressesInScope(hostname, scope, resolve).then(
      (addresses) => {
        const expected =
          options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family;
        const matching = expected
          ? addresses.filter(({ family }) => expected === family)
          : addresses;
        const address = matching[0];
        if (!address) callback(denied(), '');
        else if (options.all) callback(null, [...matching]);
        else callback(null, address.address, address.family);
      },
      (error: unknown) => callback(error instanceof Error ? error : denied(), ''),
    );
  };

const restrictAgent = <Agent extends HttpAgent>(agent: Agent, scope: OutboundScope): Agent => {
  const connect = agent.createConnection.bind(agent);
  const lookup = createLookup(scope);
  agent.createConnection = (options, callback) => {
    let host: string;
    try {
      if (options.socketPath || (scope === 'corporate' && !(agent instanceof HttpsAgent)))
        throw denied();
      host = outboundHost(options.host ?? options.hostname ?? '', scope);
    } catch (error) {
      if (!callback) throw error;
      callback(error instanceof Error ? error : denied(), new Socket());
      return undefined;
    }
    // TLS и HTTP продолжают использовать исходное имя, DNS-ответ возвращается прямо сокету.
    return connect(
      { ...options, host, lookup, ...(scope === 'corporate' && { rejectUnauthorized: true }) },
      callback,
    );
  };
  return agent;
};

export const publicAgents: HttpAgentFactory = {
  http: (options) => restrictAgent(new HttpAgent(options), 'public'),
  https: (options) => restrictAgent(new HttpsAgent(options), 'public'),
};

export const corporateAgents: HttpAgentFactory = {
  http: (options) => restrictAgent(new HttpAgent(options), 'corporate'),
  https: (options) => restrictAgent(new HttpsAgent(options), 'corporate'),
};
