import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Handlebars from 'handlebars';
import { describe, expect, it } from 'vitest';
import { loadModules } from '../../../server/src/modules/registry.ts';
import { expectGolden } from '../../../server/test/golden.ts';
import { discover } from '../hooks/discover.ts';
import { parseObserved, parseRule } from '../hooks/lib/parse.ts';
import type { HookInput } from '../../../server/src/hooks/runner.ts';

const modDir = resolve(import.meta.dirname, '..');
const fx = (n: string) => readFileSync(join(modDir, 'test/fixtures', `${n}.txt`), 'utf8');

describe('module.yaml', () => {
  it('реестр принимает модуль', () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-fw-'));
    cpSync(modDir, join(root, 'firewall-ufw'), { recursive: true });
    expect(loadModules(root).get('firewall-ufw')?.provides).toEqual([{ capability: 'firewall.ufw' }]);
  });
});

describe('discover', () => {
  it('ubuntu-24.04-inactive', () => {
    const s = parseObserved(fx('ubuntu-24.04-inactive'));
    expect(s).toMatchObject({ installed: true, enabled: false, ipv6: true, defaults: null, sshd_ports: [22], rollback_armed: false, rules: [] });
    expect(s.docker).toMatchObject({ backend: 'iptables', ip_forward: true });
  });
  it('ubuntu-24.04-controller: host-сеть и null не публикации, 127.0.0.1 тоже', () => {
    const s = parseObserved(fx('ubuntu-24.04-controller'));
    expect(s.enabled).toBe(false);
    expect(s.docker?.published).toEqual([]);
  });
  it('debian-13-mixed-rules: правила, v6, comment, proto any', () => {
    const s = parseObserved(fx('debian-13-mixed-rules'));
    expect(s).toMatchObject({ enabled: true, defaults: { incoming: 'deny', outgoing: 'allow', routed: 'deny' }, ipv6: true });
    const r = s.rules.map((x) => ({ ...x, raw: undefined, delete_argv: undefined }));
    expect(r).toEqual([
      { port: 22, proto: 'tcp', from: '192.168.56.1', comment: 'orbit:ssh', v6: false, raw: undefined },
      { port: 2222, proto: 'tcp', from: '192.168.56.11', comment: 'orbit:remnawave.node', v6: false, raw: undefined },
      { port: 1234, proto: 'udp', from: null, comment: 'orbit:remnawave.node:2', v6: null, raw: undefined },
      { port: 8099, proto: 'tcp', from: null, comment: null, v6: null, raw: undefined },
      { port: 9100, proto: 'tcp', from: '10.10.0.0/24', comment: 'node-exporter', v6: false, raw: undefined },
      { port: 22, proto: 'tcp', from: 'fd17:625c:f037:2::1', comment: 'orbit:ssh', v6: true, raw: undefined },
    ]);
    expect(s.rules[2].raw).toBe("ufw allow 1234/udp comment 'orbit:remnawave.node:2'");
    expect(s.docker?.published).toEqual([
      { container: 'g-pub', port: 8082, proto: 'tcp', host_ip: '0.0.0.0' },
      { container: 'g-pub', port: 8082, proto: 'tcp', host_ip: '::' },
    ]);
  });
  it('порт Docker на конкретном адресе виден, на loopback нет', () => {
    const bind = (ip: string, port: number) => ({ HostIp: ip, HostPort: String(port) });
    const ports = { '80/tcp': [bind('203.0.113.5', 5432), bind('10.0.0.5', 5433), bind('127.0.0.1', 5434), bind('127.0.1.1', 5435), bind('::1', 5436)] };
    const text = fx('debian-13-active-bypass').replace('### orbit:docker-published\n', `### orbit:docker-published\n/db|bridge|${JSON.stringify(ports)}\n`);
    expect(parseObserved(text).docker?.published.filter((p) => p.container === 'db').map((p) => `${p.host_ip}:${p.port}`)).toEqual(['203.0.113.5:5432', '10.0.0.5:5433']);
  });
  it('debian-13-active-bypass', () => {
    const s = parseObserved(fx('debian-13-active-bypass'));
    expect(s.enabled).toBe(true);
    expect(s.docker?.published.map((p) => p.port)).toContain(8082);
  });
  it('формы правил', () => {
    expect(parseRule('ufw allow 8099')).toMatchObject({ port: 8099, proto: 'any', from: null });
    expect(parseRule("ufw allow from 1.2.3.4 to any port 2000:3000 proto udp comment 'orbit:x'")).toMatchObject({ port: [2000, 3000], proto: 'udp', from: '1.2.3.4', comment: 'orbit:x' });
    expect(parseRule('ufw allow from 1.2.3.4 to any port 53')).toMatchObject({ port: 53, proto: 'any' });
    expect(parseRule("ufw deny 22/tcp comment 'orbit:ssh'")).toMatchObject({ port: 22, comment: null });
    expect(parseRule('ufw allow in on eth0 to any app Foo')).toMatchObject({ port: 0, proto: 'any', from: null, comment: null });
  });
  it('delete_argv: токены без кавычек, неразобранная форма null', () => {
    expect(parseRule("ufw allow from 10.0.0.1 to any port 22 proto tcp comment 'orbit:ssh'").delete_argv).toEqual(['delete', 'allow', 'from', '10.0.0.1', 'to', 'any', 'port', '22', 'proto', 'tcp', 'comment', 'orbit:ssh']);
    expect(parseRule('ufw allow 8099/tcp').delete_argv).toEqual(['delete', 'allow', '8099/tcp']);
    expect(parseRule('ufw allow in on eth0 to any app Foo').delete_argv).toBeNull();
  });
  it('docker без FirewallBackend: backend null, публикации разобраны', () => {
    const t = fx('debian-13-mixed-rules').replace(/(### orbit:docker-backend\r?\n)[^\n]*/, '$1null');
    expect(t).not.toBe(fx('debian-13-mixed-rules'));
    const d = parseObserved(t).docker;
    expect(d?.backend).toBeNull();
    expect(d?.published.map((p) => p.port)).toEqual([8082, 8082]);
  });
  it('нет observed или нет orbit:end: fail', () => {
    expect(discover({} as HookInput).status).toBe('fail');
    expect(discover({ observed: fx('debian-13-mixed-rules').replace('### orbit:end', '') } as HookInput)).toMatchObject({ status: 'fail', message: 'Ответ сервера пришёл не полностью, прочитайте ещё раз\nнет «### orbit:end»' });
    expect(discover({ observed: fx('ubuntu-24.04-inactive') } as HookInput)).toMatchObject({ status: 'ok', firewall_state: { installed: true } });
  });
  it('ufw ответил ошибкой: состояние не прочитано, а не «правил нет»', () => {
    const t = fx('debian-13-mixed-rules');
    const broken = (name: string) => t.replace(new RegExp(`(### orbit:${name}\\r?\\n)[^]*?(?=### orbit:)`), '$1ERROR: problem running\n');
    for (const name of ['status', 'added']) {
      expect(broken(name)).not.toBe(t);
      expect(discover({ observed: broken(name) } as HookInput)).toMatchObject({ status: 'fail', message: expect.stringContaining('ERROR: problem running') });
    }
  });
  it('без ufw', () => {
    const s = parseObserved('### orbit:ufw-version\nnone\n### orbit:status\n### orbit:added\n### orbit:end\n');
    expect(s).toMatchObject({ installed: false, enabled: false, rules: [], docker: null });
  });
});

// те же хелперы, что в server/src/render/render.ts
const hbs = Handlebars.create();
hbs.registerHelper('sh', (v: unknown) => `'${String(v).replaceAll("'", `'\\''`)}'`);
hbs.registerHelper('eq', (a: unknown, b: unknown) => a === b);
const render = (name: string, ctx: unknown) => hbs.compile(readFileSync(join(modDir, 'templates', name), 'utf8'), { strict: true, noEscape: true })(ctx);

const applyCtx = {
  apply_id: '11111111-2222-3333-4444-555555555555',
  rollback_seconds: 120,
  install: true,
  docker: null,
  add: [
    { port: 22, proto: 'tcp', from: '192.168.56.1', comment: 'orbit:ssh' },
    { port: 443, proto: 'tcp', from: null, comment: 'orbit:ingress' },
    { port: [2000, 3000], proto: 'udp', from: 'fd17::1', comment: 'orbit:range' },
  ],
  remove: [['delete', 'allow', '8099/tcp'], ['delete', 'allow', 'from', '10.10.0.0/24', 'to', 'any', 'port', '9100', 'proto', 'tcp', 'comment', 'node-exporter']],
};

describe('шаблоны', () => {
  // ufw (Python) при LANGUAGE=ru отвечал по-русски и с LC_ALL=C
  it.each(['read.sh', 'check.sh.hbs', 'confirm.sh.hbs'])('%s: английский вывод при любой локали сервера', (f) => {
    expect(readFileSync(join(modDir, 'templates', f), 'utf8')).toContain('export LC_ALL=C LANGUAGE=C\n');
  });
  it('golden', () => {
    expectGolden(join(modDir, 'test/golden'), {
      'apply.sh': render('apply.sh.hbs', applyCtx),
      'apply-plain.sh': render('apply.sh.hbs', { apply_id: '11111111-2222-3333-4444-555555555555', rollback_seconds: 60, install: false, add: [], remove: [], docker: null }),
      'confirm.sh': render('confirm.sh.hbs', { apply_id: '11111111-2222-3333-4444-555555555555', ssh_port: 22, ssh_from: ['192.168.56.1', 'fd17::1'] }),
      'check.sh': render('check.sh.hbs', { targets: [{ address: '192.168.56.12', port: 22, proto: 'tcp' }, { address: 'fd17::2', port: 443, proto: 'tcp' }, { address: '192.168.56.12', port: 1234, proto: 'udp' }] }),
    });
  });
  it('comment с кавычкой не выходит из кавычек shell', () => {
    const out = render('apply.sh.hbs', { ...applyCtx, add: [{ port: 22, proto: 'tcp', from: null, comment: "x'; reboot; '" }] });
    expect(out).toContain(`comment 'x'\\''; reboot; '\\'''`);
  });
  it('токены remove не выходят из кавычек shell', () => {
    const evil = "x'; reboot; $(id) `id`\nreboot";
    const out = render('apply.sh.hbs', { ...applyCtx, remove: [['delete', 'allow', 'comment', evil]] });
    expect(out).toContain(`ufw 'delete' 'allow' 'comment' 'x'\\''; reboot; $(id) \`id\`\nreboot' `);
    expect(out).not.toContain('eval');
  });
});

describe('read.sh', () => {
  // терминал Komodo — TTY: без --no-pager systemctl запускает less, и его ESC-последовательности ломают заголовки секций
  it('systemctl в stdout вызывается без пейджера', () => {
    const lines = readFileSync(join(modDir, 'templates/read.sh'), 'utf8').split('\n').filter((l) => /systemctl\s/.test(l) && !l.startsWith('#'));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toContain('--no-pager');
  });
});

describe('закрытие портов Docker', () => {
  const block = ['*filter', ':DOCKER-USER - [0:0]', '-A DOCKER-USER -p tcp -m conntrack --ctstate DNAT --ctorigdstport 8080 -j DROP', 'COMMIT'];
  const ctx = (docker: unknown) => ({ ...applyCtx, install: false, add: [], remove: [], docker });
  const closed = render('apply.sh.hbs', ctx({ v4: block, v6: block, ports: [{ port: 8080, proto: 'tcp' }] }));
  const opened = render('apply.sh.hbs', ctx({ v4: null, v6: null, ports: [] }));

  it('golden скрипта', () => {
    expectGolden(join(modDir, 'test/golden-docker'), { 'apply-close.sh': closed, 'apply-open.sh': opened });
  });

  it('discover: цепочка, блок, чужие строки, блок без конца', () => {
    const read = (chain: string, after: string) => parseObserved(fx('debian-13-mixed-rules').replace('### orbit:end', `### orbit:docker-user\n${chain}\n### orbit:docker-user6\nnone\n### orbit:after-rules\n${after}\n### orbit:after6-rules\n\n### orbit:end`)).docker!;
    const mine = ['*filter', 'COMMIT', '# orbit-docker-begin', ...block, '# orbit-docker-end'].join('\n');
    const d = read('-N DOCKER-USER\n-A DOCKER-USER -j RETURN', mine);
    expect(d.user_chain).toEqual({ v4: ['-A DOCKER-USER -j RETURN'], v6: null });
    expect(d.after).toEqual({ v4: { block, foreign: false }, v6: { block: null, foreign: false } });
    expect(read('none', `-A DOCKER-USER -j DROP\n${mine}`).after!.v4.foreign).toBe(true);
    expect(read('none', '# DOCKER-USER в комментарии').after!.v4.foreign).toBe(false);
    expect(read('none', '# orbit-docker-begin\n*filter').after!.v4.foreign).toBe(true);
  });

  // настоящий bash: замена блока над временными файлами (скрипт через stdin)
  const bash = (script: string) => spawnSync('bash', ['-s'], { input: script, encoding: 'utf8' });
  const dir = mkdtempSync(join(tmpdir(), 'orbit-block-')).replaceAll('\\', '/');
  const fn = /^orbit_block\(\) \{\n[\s\S]*?\n\}\n/m.exec(closed)![0];
  it.skipIf(bash(`[ -d '${dir}' ]`).status !== 0)('orbit_block: вставка, замена, удаление, без перевода строки в конце, чужое не меняется', () => {
    const file = `${dir}/after.rules`;
    const run = (body: string) => bash(`set -eu\n${fn}orbit_block '${file}' <<'EOF'\n${body}EOF\n`);
    const own = '# чужое\n*filter\n-A ufw-after-input -j DROP\nCOMMIT';
    const wrap = (x: string) => `# orbit-docker-begin\n${x}\n# orbit-docker-end\n`;
    writeFileSync(file, own); // без перевода строки в конце
    expect(run(wrap('one')).status).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(`${own}\n${wrap('one')}`);
    expect(run(wrap('two')).status).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(`${own}\n${wrap('two')}`);
    expect(run('').status).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(`${own}\n`);
    const broken = `${own}\n# orbit-docker-begin\nхвост\n`;
    writeFileSync(file, broken);
    expect(run(wrap('x')).status).not.toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(broken);
    expect(readdirSync(dir)).toEqual(['after.rules']);
  });
});

// настоящий bash: apply, откат и confirm с заглушками ufw и systemctl, пути хоста перенесены во временный каталог
describe('откат UFW', () => {
  const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
  const id = '11111111-2222-3333-4444-555555555555';
  const host = () => {
    const d = mkdtempSync(join(tmpdir(), 'orbit-ufw-')).replaceAll('\\', '/');
    const local = (s: string) => s.replaceAll('/etc/', `${d}/etc/`).replaceAll('/var/lib/orbit', `${d}/var`).replaceAll('/usr/local/sbin', `${d}/sbin`);
    for (const p of ['bin', 'sbin', 'var', 'etc/ufw', 'etc/default', 'etc/systemd/system']) mkdirSync(join(d, p), { recursive: true });
    writeFileSync(join(d, 'etc/ufw/user.rules'), 'прежние\n');
    writeFileSync(join(d, 'etc/ufw/ufw.conf'), 'ENABLED=yes\n');
    writeFileSync(join(d, 'etc/default/ufw'), 'IPV6=no\n');
    // FAIL: команда ufw, которая падает; FIRE_UFW и FIRE_DISABLE: момент, в который срабатывает таймер
    const fire = `rm -f ${d}/timer; ${d}/sbin/orbit-ufw-rollback >/dev/null 2>&1`;
    const bins = {
      ufw: `echo "$*" >> ${d}/log\n[ "$*" != "\${FAIL:-}" ] || exit 1\n[ "$*" != "\${FIRE_UFW:-}" ] || { ${fire}; }\ncase "$*" in\n  status) echo 'Status: active' ;;\n  'show added') echo "ufw allow from 192.168.56.1 to any port 22 proto tcp comment 'orbit:ssh'" ;;\nesac\nexit 0`,
      systemctl: `case "$*" in\n  *NextElapse*) [ -e ${d}/timer ] && echo 123 || echo infinity ;;\n  *ActiveState*) cat ${d}/service 2>/dev/null || echo inactive ;;\n  restart*) : > ${d}/timer ;;\n  disable*) if [ -n "\${FIRE_DISABLE:-}" ]; then unset FIRE_DISABLE; ${fire}; fi; rm -f ${d}/timer ;;\nesac\nexit 0`,
      sshd: 'echo "port 22"',
    };
    for (const [n, body] of Object.entries(bins)) writeFileSync(join(d, 'bin', n), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const run = (script: string, env: Record<string, string> = {}) =>
      spawnSync('bash', ['-s'], { input: `export PATH="$(cd '${d}/bin' && pwd):$PATH"\n${local(script)}`, encoding: 'utf8', env: { ...process.env, ...env } });
    return {
      has: (p: string) => existsSync(join(d, p)),
      put: (p: string, text: string) => writeFileSync(join(d, p), text),
      drop: (p: string) => rmSync(join(d, p)),
      apply: (env?: Record<string, string>) => run(render('apply.sh.hbs', { ...applyCtx, install: false }), env),
      confirm: (env?: Record<string, string>) => run(render('confirm.sh.hbs', { apply_id: id, ssh_port: 22, ssh_from: ['192.168.56.1'] }), env),
    };
  };

  it.skipIf(!hasBash)('сбой применения: прежние правила возвращены, таймер снят', () => {
    const h = host();
    const r = h.apply({ FAIL: 'default allow outgoing' });
    expect(r.stdout).toContain('ORBIT-ROLLED-BACK');
    expect(r.status).not.toBe(0);
    expect(h.has('timer')).toBe(false);
  });
  it.skipIf(!hasBash)('откат не смог включить UFW: возврат не объявлен, таймер повторит', () => {
    const h = host();
    const r = h.apply({ FAIL: '--force enable' });
    expect(r.stdout).toContain('ORBIT-ROLLBACK-ARMED');
    expect(r.stdout).not.toContain('ORBIT-ROLLED-BACK');
    expect(r.status).not.toBe(0);
    expect(h.has('timer')).toBe(true);
  });
  it.skipIf(!hasBash)('таймер сработал посреди применения: успеха нет, прежние правила возвращены', () => {
    const r = host().apply({ FIRE_UFW: 'default allow outgoing' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('ORBIT-ROLLED-BACK');
  });
  it.skipIf(!hasBash)('подтверждение снимает таймер; повтор после потерянного ответа тоже успешен', () => {
    const h = host();
    expect(h.apply().status).toBe(0);
    expect(h.confirm().stdout).toContain('CONFIRMED');
    expect(h.has('timer')).toBe(false);
    expect(h.confirm().stdout).toContain('CONFIRMED');
    // ответ потерян между снятием таймера и записью метки: отката не было, правила стоят
    h.drop('var/ufw-confirmed-id');
    expect(h.confirm().status).toBe(0);
  });
  it.skipIf(!hasBash)('таймер сработал во время подтверждения: не подтверждено ни сейчас, ни на повторе', () => {
    const h = host();
    expect(h.apply().status).toBe(0);
    for (const r of [h.confirm({ FIRE_DISABLE: '1' }), h.confirm()]) {
      expect(r.status).toBe(3);
      expect(r.stdout).toContain('откат уже сработал');
    }
  });
  it.skipIf(!hasBash)('откат ещё идёт: не подтверждено', () => {
    const h = host();
    expect(h.apply().status).toBe(0);
    h.put('service', 'activating\n');
    expect(h.confirm().status).toBe(3);
  });
});
