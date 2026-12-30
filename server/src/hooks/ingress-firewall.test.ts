import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ingressFirewall } from './ingress-firewall.ts';

const ctx = (sites: { restricted: boolean }[], cert_mode: string) => ({ context: { ingress: { sites }, module: { config: { cert_mode } } } });
const rules = (sites: { restricted: boolean }[], cert_mode: string) => ingressFirewall(ctx(sites, cert_mode)).firewall.rules.map((r) => `${r.port}/${r.proto} ${r.from}`);
const panel = { restricted: false };
const controller = { restricted: true };

describe('хук firewall модулей ingress', () => {
  it('сайты панели -> 80 и 443 для всех', () => {
    expect(rules([panel, controller], 'acme_http01').sort()).toEqual(['443/tcp any', '80/tcp any']);
    expect(rules([panel], 'custom').sort()).toEqual(['443/tcp any', '80/tcp any']);
  });
  it('только контроллер с ACME -> 80 и 443 для всех', () => {
    expect(rules([controller], 'acme_http01').sort()).toEqual(['443/tcp any', '80/tcp any']);
  });
  it('только контроллер со своим сертификатом -> 443 для всех, без 80', () => {
    expect(rules([controller], 'custom')).toEqual(['443/tcp any']);
  });
  it('без сайтов -> пусто', () => {
    expect(rules([], 'acme_http01')).toEqual([]);
  });
  it.each(['ingress-nginx', 'ingress-caddy'])('%s запускается процессом: JSON на stdin и stdout', (id) => {
    const r = spawnSync(process.execPath, [resolve(import.meta.dirname, `../../../modules/${id}/hooks/firewall.ts`)], { input: JSON.stringify(ctx([panel], 'custom')), encoding: 'utf8' });
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'ok', firewall: { rules: [{ port: 443 }, { port: 80 }] } });
  });
});
