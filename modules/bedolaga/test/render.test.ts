import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildContext } from '../../../server/src/render/context.ts';
import { renderRole, renderTopology } from '../../../server/src/render/render.ts';
import { validateTopology } from '../../../server/src/topology/validate.ts';
import { expectGolden } from '../../../server/test/golden.ts';
import { fixtures, registry as makeRegistry, t1, t2 } from './topologies.ts';

const modDir = resolve(import.meta.dirname, '..');
const registry = makeRegistry();
const stack = (t: ReturnType<typeof t1>, server: string, role: string) => renderRole(t, registry, server, role)!;
const file = (t: ReturnType<typeof t1>, server: string, role: string) => stack(t, server, role).files.find((f) => f.path === 'docker-compose.yml')!.contents;

describe('bedolaga golden', () => {
  for (const [name, make] of Object.entries(fixtures)) {
    it(`фикстура ${name}: валидна и совпадает с эталонами`, () => {
      const t = make();
      expect(validateTopology(t, registry)).toEqual([]);
      const files: Record<string, string> = {};
      for (const [sid, { stacks }] of Object.entries(renderTopology(t, registry).servers)) {
        for (const st of stacks.filter((s) => s.module === 'bedolaga')) {
          for (const f of st.files) files[`${sid}/${st.name}/${f.path}`] = f.contents;
          files[`${sid}/${st.name}/_environment`] = `${st.environment}\n`;
        }
      }
      expectGolden(join(modDir, 'test/golden', name), files);
    });
  }
});

describe('bedolaga: требования ТЗ и официальной документации', () => {
  it('образы в шаблонах совпадают с images.lock и закреплены по digest', () => {
    const lock = parse(readFileSync(join(modDir, 'images.lock'), 'utf8')) as { images: { image: string; tag: string; digest: string }[] };
    const wanted = new Set(lock.images.map((i) => `${i.image}:${i.tag}@${i.digest}`));
    const used = new Set<string>();
    for (const role of ['bot', 'cabinet']) for (const m of file(t1(), 'main', role).matchAll(/^\s*image: (\S+)/gm)) used.add(m[1]);
    expect(used).toEqual(wanted);
  });

  it('порты только на 127.0.0.1, у бота порт из формы, у кабинета 80 внутри', () => {
    expect(file(t1(), 'main', 'bot')).toContain("'127.0.0.1:8088:8088'");
    expect(file(t2(), 'bot1', 'bot')).toContain("'127.0.0.1:8080:8080'");
    expect(file(t1(), 'main', 'cabinet')).toContain("'127.0.0.1:3020:80'");
    for (const role of ['bot', 'cabinet']) for (const m of file(t1(), 'main', role).matchAll(/^\s+- '(\S+:\d+:\d+)'$/gm)) expect(m[1]).toMatch(/^127\.0\.0\.1:/);
  });

  it('секреты как [[BEDOLAGA_…]], без значений; REMNAWAVE_API_KEY от grant', () => {
    const st = stack(t1(), 'main', 'bot');
    expect(st.environment).toContain('BOT_TOKEN=[[BEDOLAGA_BOT_TOKEN]]\n');
    expect(st.environment).toContain('REMNAWAVE_API_KEY=[[BEDOLAGA_REMNAWAVE_API_KEY]]\n');
    expect(st.environment).not.toMatch(/^[A-Z_]+=\s*$/m); // без пустых значений (числовые поля ломают проверку настроек)
    expect(st.secrets).toEqual(['BEDOLAGA_BOT_TOKEN', 'BEDOLAGA_REMNAWAVE_API_KEY', 'BEDOLAGA_POSTGRES_PASSWORD', 'BEDOLAGA_WEB_API_DEFAULT_TOKEN', 'BEDOLAGA_CABINET_JWT_SECRET', 'BEDOLAGA_WEBHOOK_SECRET_TOKEN']);
  });

  it('T1: панель на этом сервере → сеть remnawave-network external и http://remnawave:3000', () => {
    expect(stack(t1(), 'main', 'bot').environment).toContain('REMNAWAVE_API_URL=http://remnawave:3000\n');
    const c = file(t1(), 'main', 'bot');
    expect(c).toContain('- remnawave-network');
    expect(c).toContain('external: true');
  });

  it('T2: панель на другом сервере → https домен панели, без remnawave-network', () => {
    expect(stack(t2(), 'bot1', 'bot').environment).toContain('REMNAWAVE_API_URL=https://panel.example.com\n');
    expect(file(t2(), 'bot1', 'bot')).not.toContain('remnawave-network');
  });

  it('polling: нет WEBHOOK_*; webhook: URL, путь и секрет', () => {
    const poll = stack(t2('polling'), 'bot1', 'bot').environment;
    expect(poll).toContain('BOT_RUN_MODE=polling\n');
    expect(poll).not.toContain('WEBHOOK_');
    const wh = stack(t2('webhook'), 'bot1', 'bot').environment;
    expect(wh).toContain('BOT_RUN_MODE=webhook\nWEBHOOK_URL=https://bot.example.com\nWEBHOOK_PATH=/webhook\nWEBHOOK_SECRET_TOKEN=[[BEDOLAGA_WEBHOOK_SECRET_TOKEN]]\n');
  });

  it('кабинет: CABINET_URL и ORIGINS по домену, без кабинета выключен', () => {
    const env = stack(t1(), 'main', 'bot').environment;
    expect(env).toContain('CABINET_URL=https://cabinet.example.com\n');
    expect(env).toContain('CABINET_ALLOWED_ORIGINS=https://cabinet.example.com');
    const t = t1();
    t.servers[0].roles = t.servers[0].roles.filter((r) => r !== 'cabinet');
    expect(stack(t, 'main', 'bot').environment).toContain('CABINET_ENABLED=false');
  });

  it('pre_deploy: каталоги, chown 1000, guard из образа бота (файл не в репозитории)', () => {
    const pd = renderTopology(t1(), registry).servers.main.stacks.find((s) => s.name === 'main-bot')!.pre_deploy;
    expect(pd).toContain('chown -R 1000:1000 logs data uploads');
    expect(pd).toContain('docker run --rm --entrypoint cat ghcr.io/bedolaga-dev/remnawave-bedolaga-telegram-bot:v5.3.0@sha256:');
    expect(pd).toContain('/app/docker/postgres/pg-upgrade-guard.sh > docker/postgres/.pg-upgrade-guard.sh.new && mv docker/postgres/.pg-upgrade-guard.sh.new docker/postgres/pg-upgrade-guard.sh');
  });

  it('ingress: у сайта кабинета маршрут /api/ в бот со срезанием префикса (порт бота из формы)', () => {
    const sites = buildContext(t1(), registry, 'main', 'ingress').ingress!.sites;
    expect(sites.find((s) => s.domain === 'cabinet.example.com')).toMatchObject({ upstream: 'http://127.0.0.1:3020', routes: [{ path: '/api/', upstream: 'http://127.0.0.1:8088', strip_prefix: true }] });
    expect(sites.find((s) => s.domain === 'bot.example.com')).toMatchObject({ upstream: 'http://127.0.0.1:8088', kind: 'webhook', routes: [] });
  });

  it('T2: адрес бота по R2 с панели не нужен, но endpoint бота для кабинета локальный', () => {
    expect(buildContext(t2(), registry, 'bot1', 'cabinet').endpoints.roles.bot).toBe('http://127.0.0.1:8080');
  });

  it('T1 с портом бота 8080 конфликтует с контроллером: R5 с подсказкой про web_api_port', () => {
    const t = t1();
    t.modules.bedolaga = { config: { ...t.modules.bedolaga.config, web_api_port: 8080 } };
    const issues = validateTopology(t, registry);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'R5', hint: expect.stringContaining('bedolaga.config.web_api_port') });
  });

  it('кабинет без бота на том же сервере отклоняется (R4)', () => {
    const t = t2();
    t.servers[1].roles = ['ingress', 'cabinet'];
    expect(validateTopology(t, registry).map((i) => i.rule)).toContain('R4');
  });

  it('значения по умолчанию схемы совпадают с default в expose', () => {
    const cfg = registry.configWithDefaults('bedolaga', {});
    expect(cfg).toMatchObject({ web_api_port: 8080, cabinet_port: 3020, run_mode: 'polling' });
  });

  it('формат токена бота и ADMIN_IDS проверяется схемой', () => {
    const bad = (c: Record<string, unknown>) => registry.validateConfig('bedolaga', { admin_ids: '1', ...c });
    expect(bad({ bot_token: 'nope' })).not.toEqual([]);
    expect(bad({ bot_token: '123456:ABCdef_ghi-JKLmno12345' })).toEqual([]);
    expect(bad({ bot_token: '123456:ABCdef_ghi-JKLmno12345', admin_ids: '1, 2' })).not.toEqual([]);
  });
});
