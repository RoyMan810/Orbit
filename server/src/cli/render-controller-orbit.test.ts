import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { renderControllerOrbit } from './render-controller-orbit.ts';

const dir = mkdtempSync(join(tmpdir(), 'orbit-compose-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const OLD = 'ghcr.io/royman810/orbit:1.0.0@sha256:' + 'a'.repeat(64);
const NEW = 'ghcr.io/royman810/orbit:1.1.0@sha256:' + 'b'.repeat(64);
const install = (...more: string[]) => renderControllerOrbit(['--image', OLD, '--orbit-domain', 'o.example.com', '--komodo-domain', 'k.example.com', '--server-name', 'ctl', '--cert-mode', 'acme_http01', '--acme-email', 'a@example.com', '--acme-server', 'letsencrypt', ...more]);
let warnings: string[] = [];
const from = (yaml: string, image = OLD) => {
  const file = join(dir, 'compose.yaml');
  writeFileSync(file, yaml);
  warnings = [];
  return renderControllerOrbit(['--from', file, '--image', image], undefined, (line) => warnings.push(line));
};
type Compose = { services: { orbit: { image: string; extra_hosts?: unknown; environment: Record<string, string>; volumes: string[] } } };
const orbit = (yaml: string) => (parse(yaml) as Compose).services.orbit;

describe('render-controller-orbit', () => {
  it.each([[[]], [['--ca']], [['--no-ipv6']], [['--ca', '--no-ipv6']]])('--from с тем же образом даёт тот же файл побайтно: %j', (flags) => {
    const first = install(...flags);
    expect(from(first)).toBe(first);
    expect(first).not.toContain('@@');
    expect(orbit(first).volumes.includes('./ca/ca.pem:/ca/ca.pem:ro')).toBe(flags.includes('--ca'));
    expect(orbit(first).environment.ORBIT_IPV6).toBe(flags.includes('--no-ipv6') ? '0' : '1');
  });

  it('без --komodo-domain агенты получают домен Orbit; --from сохраняет отдельный домен старой установки', () => {
    const one = renderControllerOrbit(['--image', OLD, '--orbit-domain', 'o.example.com', '--server-name', 'ctl', '--cert-mode', 'custom']);
    expect(orbit(one).environment.KOMODO_PUBLIC_URL).toBe('https://o.example.com');
    expect(orbit(from(one, NEW)).environment.KOMODO_PUBLIC_URL).toBe('https://o.example.com');
    expect(orbit(from(install(), NEW)).environment.KOMODO_PUBLIC_URL).toBe('https://k.example.com');
  });

  it('--from с новым образом меняет только две строки образа', () => {
    const first = install('--ca');
    expect(from(first, NEW)).toBe(first.replaceAll(OLD, NEW));
    expect(warnings).toEqual([]);
  });

  it('правки значений шаблона заменяются, каждая названа; секреты не печатаются', () => {
    const edited = install()
      .replace('restart: unless-stopped', 'restart: always')
      .replace('"10001:10001"', '"0:0"')
      .replace('ORBIT_PORT: "8080"', 'ORBIT_PORT: 9090')
      .replace('KOMODO_URL: http://127.0.0.1:9120', 'KOMODO_URL: http://admin:hunter2@komodo:9120')
      .replace('ORBIT_SECRETS_DIR: /secrets', 'ORBIT_SECRETS_DIR: /other');
    expect(from(edited)).toBe(install());
    expect(warnings).toEqual([
      'services.orbit.restart: "always" → "unless-stopped"',
      'services.orbit.user: "0:0" → "10001:10001"',
      'services.orbit.environment.ORBIT_PORT: "9090" → "8080"',
      'services.orbit.environment.KOMODO_URL: *** → "http://127.0.0.1:9120"',
      'services.orbit.environment.ORBIT_SECRETS_DIR: *** → ***',
    ]);
  });

  it('команда печатает в stderr ровно по строке на отличие', () => {
    const file = join(mkdtempSync(join(dir, 'cli-')), 'compose.yaml');
    writeFileSync(file, install().replace('restart: unless-stopped', 'restart: always').replace('ORBIT_PORT: "8080"', 'ORBIT_PORT: "9090"'));
    const r = spawnSync(process.execPath, [join(import.meta.dirname, 'render-controller-orbit.ts'), '--from', file, '--image', NEW], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stderr.trim().split('\n').sort()).toEqual([
      'services.orbit.environment.ORBIT_PORT: "9090" → "8080"',
      'services.orbit.restart: "always" → "unless-stopped"',
    ]);
  });
  it('числа без кавычек в добавленных переменных не искажаются', () => {
    const lines = '      A: 12345678901234567890\n      B: 0777\n      C: 1.10\n      D:\n';
    const out = from(install().replace('    environment:\n', () => `    environment:\n${lines}`), NEW);
    expect(out).toContain('      A: 12345678901234567890\n      B: 0777\n      C: 1.10\n      D: \n');
    expect(from(out, NEW)).toBe(out);
  });

  it('добавленные extra_hosts и environment переносятся и повторный рендер их не меняет', () => {
    const edited = install()
      .replace('    environment:\n', '    extra_hosts:\n      - "api.telegram.org:203.0.113.9"\n    environment:\n')
      .replace('      ORBIT_PORT: "8080"\n', () => '      ORBIT_PORT: "8080"\n      ORBIT_LOG_LEVEL: debug\n      EXTRA: "a $$b: \\"c\\""\n');
    const out = from(edited, NEW);
    expect(orbit(out).extra_hosts).toEqual(['api.telegram.org:203.0.113.9']);
    expect(orbit(out).environment).toMatchObject({ ORBIT_LOG_LEVEL: 'debug', EXTRA: 'a $$b: "c"', ORBIT_IMAGE: NEW });
    expect(from(out, NEW)).toBe(out);
  });

  it.each([
    ['    restart: unless-stopped\n', '    restart: unless-stopped\n    mem_limit: 1g\n', /services\.orbit\.mem_limit/],
    ['      - ./data:/data\n', '      - ./data:/data\n      - ./x:/x\n', /volumes: "\.\/x:\/x"/],
    ['services:\n', 'services:\n  other:\n    image: x\n', /services\.other/],
    ['ORBIT_DOMAIN: o.example.com', 'ORBIT_DOMAIN: "o.example.com\\n    privileged: true"', /ORBIT_DOMAIN/],
  ])('поле вне шаблона или опасное значение: отказ (%#)', (was, now, error) => {
    expect(() => from(install().replace(was, now))).toThrow(error);
  });

  it('с --from лишние параметры не принимаются', () => {
    expect(() => renderControllerOrbit(['--from', 'x', '--image', NEW, '--ca'])).toThrow(/--ca/);
  });
});

describe('прежняя переменная адресов администратора', () => {
  it('не переносится в новый compose и не ломает обновление', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-compose-'));
    const file = join(dir, 'compose.yaml');
    writeFileSync(file, install().replace('      ORBIT_SECRETS_DIR', '      ORBIT_ADMIN_ALLOW: "203.0.113.5"\n      ORBIT_SECRETS_DIR'));
    const warns: string[] = [];
    const out = renderControllerOrbit(['--from', file, '--image', OLD], undefined, (l) => warns.push(l));
    expect(out).not.toContain('ADMIN_ALLOW');
    expect(warns.join()).toContain('ORBIT_ADMIN_ALLOW');
  });
});
