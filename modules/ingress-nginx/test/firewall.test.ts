import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { firewall } from '../hooks/firewall.ts';

const ctx = (sites: { restricted: boolean }[], cert_mode: string) => ({ context: { ingress: { sites }, module: { config: { cert_mode } } } });
const rules = (sites: { restricted: boolean }[], cert_mode: string) => firewall(ctx(sites, cert_mode)).firewall.rules.map((r) => `${r.port}/${r.proto} ${r.from}`);
const panel = { restricted: false };
const controller = { restricted: true };

describe('ingress-nginx: хук firewall', () => {
  it('сайты панели -> 80 и 443 для всех', () => {
    expect(rules([panel, controller], 'acme_http01').sort()).toEqual(['443/tcp any', '80/tcp any']);
    expect(rules([panel], 'custom').sort()).toEqual(['443/tcp any', '80/tcp any']);
  });
  it('только контроллер с ACME -> 80 any, 443 admin и managed', () => {
    expect(rules([controller], 'acme_http01').sort()).toEqual(['443/tcp admin', '443/tcp managed', '80/tcp any']);
  });
  it('только контроллер со своим сертификатом -> без 80', () => {
    expect(rules([controller], 'custom')).toEqual(['443/tcp admin', '443/tcp managed']);
  });
  it('без сайтов -> пусто', () => {
    expect(rules([], 'acme_http01')).toEqual([]);
  });
  it('запускается процессом: JSON на stdin и stdout', () => {
    const r = spawnSync(process.execPath, [resolve(import.meta.dirname, '../hooks/firewall.ts')], { input: JSON.stringify(ctx([panel], 'custom')), encoding: 'utf8' });
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'ok', firewall: { rules: [{ port: 443 }, { port: 80 }] } });
  });
});
