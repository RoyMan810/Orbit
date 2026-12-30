// Адрес сервера из его таблицы маршрутов: наружу ничего не уходит.
import { BlockList, isIP } from 'node:net';

const PRIVATE = new BlockList();
for (const net of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '::1/128', 'fc00::/7', 'fe80::/10']) {
  const [address, prefix] = net.split('/');
  PRIVATE.addSubnet(address, Number(prefix), isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

export const ADDRESS_SCRIPT = 'ip route get 1.1.1.1 || ip -6 route get 2606:4700:4700::1111';

export function parseRouteAddress(output: string): { address: string; public: boolean } | null {
  const address = /\bsrc (\S+)/.exec(output)?.[1];
  const version = address ? isIP(address) : 0;
  if (!address || !version) return null;
  return { address, public: !PRIVATE.check(address, version === 6 ? 'ipv6' : 'ipv4') };
}
