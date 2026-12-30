import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = import.meta.dirname;
const templates = join(dir, 'templates');
const read = (name: string) => readFileSync(join(templates, name), 'utf8');
const hasBash = spawnSync('bash', ['--version']).status === 0;
const hasOpenssl = spawnSync('bash', ['-c', 'openssl version']).status === 0;

describe('installer', () => {
  it('nftables отклоняется с любым суффиксом драйвера', () => {
    expect(readFileSync(join(dir, 'install.sh'), 'utf8')).toContain('== nftables* ]]');
  });
  it.skipIf(!hasBash)('install.sh проходит bash -n', () => {
    execFileSync('bash', ['-n', join(dir, 'install.sh')]);
  });

  // выполняется кусок настоящего скрипта: от вопроса о домене до проверки доменов
  const askDomains = (orbit: string, komodo: string) => {
    const sh = readFileSync(join(dir, 'install.sh'), 'utf8');
    const fn = (re: RegExp) => re.exec(sh)![0];
    const script = [
      'set -euo pipefail',
      'die() { echo die >&2; exit 1; }',
      fn(/^ask\(\) \{[\s\S]*?\n\}$/m),
      fn(/^valid_domain\(\).*$/m),
      fn(/^ask ORBIT_DOMAIN [\s\S]*?^valid_domain "\$KOMODO_DOMAIN" .*$/m),
      'echo "$ORBIT_DOMAIN $KOMODO_DOMAIN"',
    ].join('\n');
    return spawnSync('bash', ['-s'], { input: script, encoding: 'utf8', env: { ...process.env, ORBIT_DOMAIN: orbit, KOMODO_DOMAIN: komodo } });
  };
  it.skipIf(!hasBash)('домены приводятся к нижнему регистру до проверок', () => {
    expect(askDomains('Orbit.Example.COM', 'Komodo.Example.com').stdout).toBe('orbit.example.com komodo.example.com\n');
    // домен Komodo не спрашивается: без него и при равных доменах всё идёт через домен Orbit
    expect(askDomains('Orbit.Example.COM', '').stdout).toBe('orbit.example.com orbit.example.com\n');
    const same = askDomains('A.example.com', 'a.example.com');
    expect([same.status, same.stdout]).toEqual([0, 'a.example.com a.example.com\n']);
    expect(askDomains('orbit.example.com', 'komodo').status).not.toBe(0);
  });

  it.skipIf(!hasBash)('часы: предупреждение только при явном «не синхронизированы»', () => {
    const fn = /^check_clock\(\) \{[\s\S]*?^\}/m.exec(readFileSync(join(dir, 'install.sh'), 'utf8').replaceAll('\r\n', '\n'))![0];
    const run = (stub: string) => spawnSync('bash', ['-s'], { input: `set -euo pipefail\ntimedatectl() { ${stub}; }\n${fn}\ncheck_clock\necho ok`, encoding: 'utf8' }).stdout;
    expect(run('echo no')).toContain('часы сервера не синхронизированы');
    for (const quiet of ['echo yes', 'return 1']) expect(run(quiet)).toBe('ok\n');
  });

  it.skipIf(!hasBash || !hasOpenssl)('свой сертификат: чужой домен и чужой ключ отклоняются до установки', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'orbit-cert-'));
    try {
      const pair = (name: string, san: string) => execFileSync('bash', ['-c', `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=t -addext "subjectAltName=$1" -keyout $2.key -out $2.pem`, 'sh', san, name],
        { cwd: tmp, stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
      pair('good', 'DNS:*.example.com');
      pair('foreign', 'DNS:orbit.example.com,DNS:komodo.other.com');
      const fn = /^check_cert\(\) \{[\s\S]*?\n\}$/m.exec(readFileSync(join(dir, 'install.sh'), 'utf8'))?.[0];
      const check = (cert: string, key: string, komodo = 'komodo.example.com') => spawnSync('bash', ['-s'], { cwd: tmp, encoding: 'utf8', input:
        `set -euo pipefail\ndie() { echo "$*"; exit 1; }\nTLS_CERT=${cert} TLS_KEY=${key} ORBIT_DOMAIN=orbit.example.com KOMODO_DOMAIN=${komodo}\n${fn}\ncheck_cert\necho ok` }).stdout.trim();
      expect(check('good.pem', 'good.key')).toBe('ok');
      expect(check('foreign.pem', 'foreign.key')).toContain('komodo.example.com');
      // один домен: сертификату хватает имени Orbit
      expect(check('foreign.pem', 'foreign.key', 'orbit.example.com')).toBe('ok');
      expect(check('good.pem', 'foreign.key')).toContain('ключ не подходит');
      expect(check('good.key', 'good.key')).toContain('не сертификат');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('UFW включён без правила для 443: подсказка перед ссылкой на мастер, правила не меняются', () => {
    const script = readFileSync(join(dir, 'install.sh'), 'utf8');
    const i = script.indexOf('UFW_STATUS=$(LC_ALL=C LANGUAGE=C ufw status');
    expect(i).toBeGreaterThan(0);
    expect(script.indexOf('Готово. Мастер Orbit')).toBeGreaterThan(i);
    expect(script).not.toMatch(/^\s*ufw (allow|enable|delete)/m);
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

  it('шаблон сайтов (фрагмент для чужого nginx) содержит нужные директивы', () => {
    expect(read('nginx-sites.conf')).toContain('proxy_set_header Upgrade');
    expect(read('nginx-sites.conf')).toContain('X-Forwarded-Proto');
  });

  it('фрагмент для чужого nginx: большие копии и образ проходят, секреты путей не попадают в журналы', () => {
    const orbit = read('nginx-sites.conf');
    for (const d of ['client_max_body_size 0;', 'proxy_request_buffering off;', 'proxy_read_timeout 20m;']) expect(orbit).toContain(d);
    for (const path of ['/hooks/', '/api/backup/']) {
      const block = new RegExp(`location ${path} \\{[^}]*\\}`).exec(orbit)?.[0];
      expect(block, path).toContain('access_log off;');
      expect(block, path).toContain('error_log /var/log/nginx/error.log crit;');
      expect(block, path).toContain(`proxy_pass http://127.0.0.1:8080${path};`);
    }
    // агенты Komodo: только точный путь
    expect(orbit).toMatch(/location = \/ws\/periphery \{\s+proxy_pass http:\/\/127\.0\.0\.1:9120\/ws\/periphery;\s+\}/);
    expect(orbit.match(/:9120/g)).toHaveLength(1);
    // свой proxy_set_header в location отменил бы унаследованные от server
    expect(orbit.slice(orbit.indexOf('location /'))).not.toContain('proxy_set_header');
  });

  it('nginx и acme контроллера не в compose Orbit: их рендерит образ Orbit по модулю ingress-nginx', () => {
    const compose = read('orbit.compose.yaml');
    expect(compose).not.toMatch(/^\s+(nginx|acme):/m);
    expect(compose).toContain('ORBIT_CERT_MODE');
    const sh = readFileSync(join(dir, 'install.sh'), 'utf8');
    expect(sh).toContain('render-controller-ingress.ts');
    expect(sh).toContain('docker compose -p orbit-ingress up -d');
    expect(sh).not.toMatch(/nginx-(http|default)\.conf|templates\/nginx\.conf|"\$TPL\/nginx\.conf"/);
  });

  it('повторный запуск не перерендеривает ingress под управлением Orbit; IPv6 передаётся рендеру', () => {
    const sh = readFileSync(join(dir, 'install.sh'), 'utf8');
    const mark = sh.indexOf('[ -e "$INGRESS/.orbit-installed" ]');
    expect(mark).toBeGreaterThan(0);
    expect(mark).toBeLessThan(sh.indexOf('render-controller-ingress.ts'));
    expect(sh).toContain('touch "$INGRESS/.orbit-installed"');
    expect(sh).toContain('--no-ipv6');
    expect(read('orbit.compose.yaml')).toContain('ORBIT_IPV6');
  });

  it('повтор после установки не перерендеривает compose Komodo и Orbit; метка ставится в конце', () => {
    const sh = readFileSync(join(dir, 'install.sh'), 'utf8');
    const block = /if \[ -z "\$INSTALLED" \]; then\n([\s\S]*?)\nfi\n/.exec(sh)![1];
    for (const f of ['komodo/compose.env', 'komodo/ferretdb.compose.yaml', 'orbit/compose.yaml']) {
      expect(block).toContain(`> "$ROOT/${f}"`);
      expect(sh.split(`> "$ROOT/${f}"`)).toHaveLength(2); // больше нигде не пишется
    }
    expect(sh.indexOf('touch "$ROOT/.orbit-installed"')).toBeGreaterThan(sh.indexOf('touch "$GATUS/.orbit-installed"'));
  });

  it('Gatus не в compose Orbit: его рендерит образ Orbit по модулю monitoring-gatus в /opt/orbit/gatus', () => {
    expect(read('orbit.compose.yaml')).not.toMatch(/^\s+gatus:/m);
    expect(readdirSync(templates)).not.toContain('gatus.config.yaml');
    const sh = readFileSync(join(dir, 'install.sh'), 'utf8');
    expect(sh).toContain('render-controller-gatus.ts');
    expect(sh).toContain('docker compose -p orbit-gatus up -d');
    // образы скачиваются по digest до запуска стека, ничего не собирается на сервере
    expect(sh.indexOf('docker compose -p orbit-gatus pull --policy missing')).toBeGreaterThan(0);
    expect(sh.indexOf('docker compose -p orbit-gatus pull --policy missing')).toBeLessThan(sh.lastIndexOf('docker compose -p orbit-gatus up -d'));
    expect(sh).not.toMatch(/(docker|compose) build/);
    // секрет приёмника только окружением (-e без значения): аргументы видны в списке процессов
    expect(sh).toMatch(/ORBIT_HOOK_GATUS="\$HOOK_GATUS" docker run [^\n]*-e ORBIT_HOOK_GATUS /);
    expect(sh).not.toMatch(/--hook-secret|-e ORBIT_HOOK_GATUS=/);
    // повторный запуск не перерендеривает стек под управлением Orbit; секрет создаётся до chown каталога секретов
    const gatus = sh.slice(sh.indexOf('GATUS="$ROOT/gatus"'));
    expect(gatus.indexOf('[ -e "$GATUS/.orbit-installed" ]')).toBeLessThan(gatus.indexOf('render-controller-gatus.ts'));
    expect(sh).toContain('touch "$GATUS/.orbit-installed"');
    expect(sh.indexOf('HOOK_GATUS=$(secret')).toBeLessThan(sh.indexOf('chown -R 10001:10001'));
  });

  it('Komodo Core видит корни хоста: /etc/ssl/certs только для чтения (отклонение)', () => {
    const yaml = read('komodo.compose.yaml');
    const core = yaml.slice(yaml.indexOf('  core:'), yaml.indexOf('  periphery:'));
    expect(core).toMatch(/^\s+- \/etc\/ssl\/certs\/ca-certificates\.crt:\/etc\/ssl\/certs\/ca-certificates\.crt:ro$/m);
    expect(core).not.toMatch(/\/etc\/ssl\/certs:/);
  });

  it('Periphery контроллера видит /opt по тому же пути', () => {
    const yaml = read('komodo.compose.yaml');
    expect(yaml.slice(yaml.indexOf('  periphery:'))).toMatch(/^\s+- \/opt:\/opt$/m);
  });

  it.skipIf(!hasBash)('фрагмент для чужого nginx: сайт Komodo только при отдельном домене', () => {
    const sh = readFileSync(join(dir, 'install.sh'), 'utf8');
    const fn = (name: string) => new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?\\n\\}$`, 'm').exec(sh)![0];
    const snippet = (komodo: string) => spawnSync('bash', ['-s'], { cwd: dir, encoding: 'utf8', input: [
      'set -euo pipefail', 'die() { echo "$*" >&2; exit 1; }', 'TPL=templates', `ORBIT_DOMAIN=orbit.example.com KOMODO_DOMAIN=${komodo}`, 'declare -A VARS=([ORBIT_DOMAIN]=$ORBIT_DOMAIN [KOMODO_DOMAIN]=$KOMODO_DOMAIN [LISTEN6_443]=)',
      fn('render'), fn('print_snippet'), 'print_snippet'].join('\n') }).stdout;
    expect(snippet('orbit.example.com').match(/server_name \S+/g)).toEqual(['server_name orbit.example.com;']);
    expect(snippet('komodo.example.com').match(/server_name \S+/g)).toEqual(['server_name orbit.example.com;', 'server_name komodo.example.com;']);
  });

  it('все поля @@KEY@@ шаблонов определены в VARS установщика', () => {
    const sh = readFileSync(join(dir, 'install.sh'), 'utf8');
    // orbit.compose.yaml рендерит не bash, а render-controller-orbit.ts (свой тест рядом с CLI)
    for (const name of readdirSync(templates).filter((n) => n !== 'orbit.compose.yaml')) {
      for (const [, key] of read(name).matchAll(/@@([A-Z0-9_]+)@@/g)) {
        expect(sh, `${name}: @@${key}@@`).toMatch(new RegExp(`\\[${key}\\]=`));
      }
    }
  });

  it('Orbit ходит в Komodo через loopback и работает от uid 10001', () => {
    const compose = read('orbit.compose.yaml');
    expect(compose).toContain('KOMODO_URL: http://127.0.0.1:9120');
    expect(compose).toContain('KOMODO_PUBLIC_URL: https://@@KOMODO_DOMAIN@@');
    expect(compose).not.toContain('extra_hosts');
    expect(compose).toContain('user: "10001:10001"');
    expect(read('nginx-komodo.conf')).toMatch(/server_name @@KOMODO_DOMAIN@@;[\s\S]*allow 127\.0\.0\.1;[\s\S]*deny all;/);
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
