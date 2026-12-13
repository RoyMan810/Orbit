import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = import.meta.dirname;
const templates = join(dir, 'templates');
const read = (name: string) => readFileSync(join(templates, name), 'utf8');
const hasBash = spawnSync('bash', ['--version']).status === 0;

describe('installer', () => {
  it.skipIf(!hasBash)('install.sh проходит bash -n', () => {
    execFileSync('bash', ['-n', join(dir, 'install.sh')]);
  });

  it('все ports: в шаблонах compose начинаются с 127.0.0.1', () => {
    for (const name of readdirSync(templates).filter((n) => n.endsWith('.compose.yaml'))) {
      const lines = read(name).split('\n');
      lines.forEach((line, i) => {
        if (!/^\s*ports:/.test(line)) return;
        const indent = line.search(/\S/);
        for (const next of lines.slice(i + 1)) {
          if (!next.trim() || next.trim().startsWith('#')) continue;
          if (next.search(/\S/) <= indent) break;
          expect(next.trim(), `${name}: ${next}`).toMatch(/^- "?127\.0\.0\.1:/);
        }
      });
    }
  });

  it('у postgres есть healthcheck, ferretdb ждёт service_healthy', () => {
    const yaml = read('komodo.compose.yaml');
    const postgres = yaml.slice(yaml.indexOf('  postgres:'), yaml.indexOf('  ferretdb:'));
    expect(postgres).toContain('healthcheck:');
    expect(yaml).toContain('condition: service_healthy');
  });

  it('шаблоны nginx содержат нужные директивы', () => {
    expect(read('nginx-default.conf')).toContain('ssl_reject_handshake on');
    expect(read('nginx-sites.conf')).toContain('proxy_set_header Upgrade');
    expect(read('nginx-sites.conf')).toContain('X-Forwarded-Proto');
    expect(read('nginx.conf')).toContain('worker_shutdown_timeout');
  });

  it('Orbit ходит в Komodo через loopback и работает от uid 10001', () => {
    const compose = read('orbit.compose.yaml');
    expect(compose).toContain('"@@KOMODO_DOMAIN@@:127.0.0.1"');
    expect(compose).toContain('user: "10001:10001"');
    const sites = read('nginx-sites.conf');
    expect(sites.slice(sites.indexOf('server_name @@KOMODO_DOMAIN@@'))).toContain('allow 127.0.0.1;');
  });

  it('образы закреплены по digest или помечены TODO(digest)', () => {
    for (const name of ['komodo.compose.yaml', 'orbit.compose.yaml']) {
      for (const line of read(name).split('\n').filter((l) => /^\s*image:/.test(l))) {
        if (line.includes('@@ORBIT_IMAGE@@')) continue;
        expect(line, line).toMatch(/@sha256:[0-9a-f]{64}|TODO\(digest\)/);
      }
    }
  });
});
