import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildContext } from '../../../server/src/render/context.ts';
import { renderRole, renderTopology } from '../../../server/src/render/render.ts';
import { validateTopology } from '../../../server/src/topology/validate.ts';
import { expectGolden } from '../../../server/test/golden.ts';
import { fixtures, registry as makeRegistry, t1, t2, t3 } from './topologies.ts';

const modDir = resolve(import.meta.dirname, '..');
const registry = makeRegistry();
const stack = (t: ReturnType<typeof t1>, server: string, role: string) => renderRole(t, registry, server, role)!;
const file = (t: ReturnType<typeof t1>, server: string, role: string, path = 'docker-compose.yml') => stack(t, server, role).files.find((f) => f.path === path)!.contents;

describe('remnawave golden', () => {
  for (const [name, make] of Object.entries(fixtures)) {
    it(`фикстура ${name}: валидна и совпадает с эталонами`, () => {
      const t = make();
      expect(validateTopology(t, registry)).toEqual([]);
      const files: Record<string, string> = {};
      for (const [sid, { stacks }] of Object.entries(renderTopology(t, registry).servers)) {
        for (const st of stacks.filter((s) => s.module === 'remnawave')) {
          for (const f of st.files) files[`${sid}/${st.name}/${f.path}`] = f.contents;
          files[`${sid}/${st.name}/_environment`] = `${st.environment}\n`;
        }
      }
      expectGolden(join(modDir, 'test/golden', name), files);
    });
  }
});

describe('remnawave: требования ТЗ и официальной документации', () => {
  it('образы в шаблонах совпадают с images.lock и закреплены по digest', () => {
    const lock = parse(readFileSync(join(modDir, 'images.lock'), 'utf8')) as { images: { image: string; tag: string; digest: string }[] };
    const wanted = new Set(lock.images.map((i) => `${i.image}:${i.tag}@${i.digest}`));
    const used = new Set<string>();
    for (const [server, role] of [['main', 'panel'], ['main', 'subscription-page'], ['main', 'node']] as const) {
      for (const m of file(t1(), server, role).matchAll(/^\s*image: (\S+)/gm)) used.add(m[1]);
    }
    expect(used).toEqual(wanted);
  });

  it('порты панели и страницы только на 127.0.0.1, нода в host-сети, nginx панели нет', () => {
    const panel = file(t1(), 'main', 'panel');
    const ports = [...panel.matchAll(/^\s+- (\S+:\d+:\S+)$/gm)].map((m) => m[1]);
    expect(ports.length).toBeGreaterThan(0);
    for (const p of ports) expect(p).toMatch(/^127\.0\.0\.1:/);
    expect(panel).not.toContain('remnawave-nginx');
    expect(file(t1(), 'main', 'subscription-page')).toContain("'127.0.0.1:3010:3010'");
    const node = file(t1(), 'main', 'node');
    expect(node).toContain('network_mode: host');
    expect(node).not.toMatch(/^\s*ports:/m);
  });

  it('секреты только как [[REMNAWAVE_…]], значений и hook_secrets нет', () => {
    for (const [s, r] of [['main', 'panel'], ['main', 'node'], ['main', 'subscription-page']] as const) {
      const st = stack(t1(), s, r);
      const text = [st.environment, ...st.files.map((f) => f.contents)].join('\n');
      expect(text).toMatch(/\[\[REMNAWAVE_[A-Z_]+\]\]/);
      // пароль администратора и токен Orbit нужны только хукам
      expect(text).not.toContain('[[REMNAWAVE_ADMIN_PASSWORD]]');
      expect(text).not.toContain('[[REMNAWAVE_API_TOKEN]]');
    }
    expect(stack(t1(), 'main', 'panel').secrets).toEqual(['REMNAWAVE_APP_SECRET', 'REMNAWAVE_METRICS_PASS', 'REMNAWAVE_WEBHOOK_SECRET_HEADER', 'REMNAWAVE_POSTGRES_PASSWORD', 'REMNAWAVE_TELEGRAM_BOT_TOKEN']);
  });

  it('SUB_PUBLIC_DOMAIN: со страницей её домен (и префикс), без неё /api/sub панели', () => {
    expect(stack(t1(true), 'main', 'panel').environment).toContain('SUB_PUBLIC_DOMAIN=sub.example.com\n');
    expect(stack(t1(false), 'main', 'panel').environment).toContain('SUB_PUBLIC_DOMAIN=panel.example.com/api/sub\n');
    const t = t1();
    t.modules.remnawave.config = { subscription_prefix: 's' };
    expect(stack(t, 'main', 'panel').environment).toContain('SUB_PUBLIC_DOMAIN=sub.example.com/s\n');
    expect(stack(t, 'main', 'subscription-page').environment).toContain('CUSTOM_SUB_PREFIX=s\n');
  });

  it('REMNAWAVE_PANEL_URL: на одном сервере имя в сети панели, на другом публичный домен; сеть external по месту панели', () => {
    expect(stack(t1(), 'main', 'subscription-page').environment).toContain('REMNAWAVE_PANEL_URL=http://remnawave:3000\n');
    expect(file(t1(), 'main', 'subscription-page')).toContain('external: true');
    const far = t3();
    expect(stack(far, 'sub', 'subscription-page').environment).toContain('REMNAWAVE_PANEL_URL=https://panel.example.com\n');
    const compose = file(far, 'sub', 'subscription-page');
    expect(compose).toContain('external: false');
    expect(compose).toContain('name: remnawave-network');
  });

  it('параметры ноды: порт и имя у каждой ноды свои, default подставляется', () => {
    expect(stack(t2(), 'node1', 'node').environment).toContain('NODE_PORT=2222\n');
    expect(stack(t2(), 'node2', 'node').environment).toContain('NODE_PORT=2223\n');
    expect(buildContext(t2(), registry, 'node2', 'node').role_config).toMatchObject({ name: 'de-exit', node_port: 2223 });
    expect(buildContext(t2(), registry, 'node1', 'node').role_config.node_port).toBe(2222);
  });

  it('панельные уведомления выключены по умолчанию', () => {
    expect(stack(t1(), 'main', 'panel').environment).toContain('IS_TELEGRAM_NOTIFICATIONS_ENABLED=false');
    expect(stack(t1(), 'main', 'panel').environment).not.toContain('TELEGRAM_BOT_TOKEN');
  });

  it('конфликт порта ноды с ingress ловит R5 с подсказкой про role_config', () => {
    const t = t2();
    t.servers[1].role_config = { node: { config_profile: '11111111-1111-4111-8111-111111111111', node_port: 443 } };
    const issues = validateTopology(t, registry);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'R5' });
  });

  it('нода без профиля: ошибка схемы в Топологии ещё до применения (параметров роли нет совсем или профиль пуст)', () => {
    for (const rc of [undefined, { node: { node_port: 2222 } }]) {
      const t = t2();
      t.servers[1].role_config = rc;
      expect(validateTopology(t, registry)).toMatchObject([{ rule: 'schema', path: 'servers[1].role_config.node' }]);
    }
  });

  it('trust_proxy: перевод строки и пробелы отклоняются (инъекция переменных в .env), обычные значения принимаются', () => {
    const bad = (v: string) => registry.validateRoleConfig('remnawave', 'subscription-page', { trust_proxy: v });
    expect(bad('1\nAPP_SECRET=x')).not.toEqual([]);
    expect(bad('1 2')).not.toEqual([]);
    for (const ok of ['1', 'true', 'loopback, 10.0.0.0/8'.replace(' ', ''), '::1,10.0.0.0/8']) expect(bad(ok)).toEqual([]);
  });
});
