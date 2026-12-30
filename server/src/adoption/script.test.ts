// read.sh с заглушками docker, ss и git: вывод разбирается, значения секретов в него не попадают.
// Шаблоны docker inspect заглушка не исполняет: настоящий docker здесь не проверяется.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { loadModules } from '../modules/registry.ts';
import { analyze, readScript } from './discover.ts';
import { parseInventory } from './inventory.ts';

const registry = loadModules(resolve(import.meta.dirname, '../../../modules'));
const SCRIPT = resolve(import.meta.dirname, 'read.sh');
const posix = (p: string) => p.replaceAll('\\', '/');
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;
const SALT = 'saltsaltsaltsalt';
const hash = (value: string) => createHash('sha256').update(SALT + value).digest('hex');

const DOCKER = `#!/bin/bash
[ -z "\${STUB_FAIL:-}" ] || [[ "$*" != *"$STUB_FAIL"* ]] || { echo "stub: сбой" >&2; exit 1; }
last="\${@: -1}"
case "$*" in
  "version -f"*) echo 28.5.2 ;;
  "compose version --short") echo 5.8.1 ;;
  "compose ls"*) echo '[{"Name":"my proj","Status":"running(2)","ConfigFiles":"x"}]' ;;
  "ps -aq --no-trunc") cat "$STUB/ids" ;;
  "image inspect"*) echo '["remnawave/backend@sha256:abc"]' ;;
  *'"image_id"'*) cat "$STUB/json/$last" ;;
  *.Config.Env*) tr '\\n' '\\0' <"$STUB/env/$last"; cat "$STUB/env0/$last" 2>/dev/null; echo ;;
  *working_dir*) cat "$STUB/labels/$last" ;;
  *.Mounts*) cat "$STUB/mounts/$last"; echo ;;
  "inspect -f {{.Image}}"*) echo sha256:img ;;
esac
`;
const SS = `#!/bin/bash
echo 'LISTEN 0 4096 0.0.0.0:443 0.0.0.0:* users:(("nginx",pid=999999999,fd=6),("nginx",pid=999999998,fd=6))'
echo 'LISTEN 0 4096 [::]:80 [::]:*'
echo 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1,fd=3))'
`;
const GIT = `#!/bin/bash
case "$*" in
  *"--exact-match"*) exit 128 ;;
  *describe*) echo v5.3.0-4-gabc1234 ;;
  *status*) echo ' M docker-compose.yml' ;;
esac
`;

// собака отдельно: выдуманные адреса с паролем не должны срабатывать в secretlint
const AT = '@';
const SECRETS = ['s3cr3t-env-value', 'S3CR3Tcompose', 'PEMBODYLINE1', 'PEMBODYLINE2', 'quoted#secret', 'single secret', 'exported-secret', 'dup-old-secret', 'crlf-secret', 'container-env-secret', 'locpath-secret', 'proxypath-secret', 'setpath-secret', 'urlpass-secret', 'caddypath-secret', 'ssl-key-material'];

describe.skipIf(!hasBash)('read.sh с заглушками', { timeout: 60_000 }, () => {
  let dir: string;
  let out = '';
  const put = (p: string, data: string) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), data);
  };
  const run = (env: Record<string, string> = {}) =>
    spawnSync('bash', [posix(join(dir, 'read.sh'))], {
      env: { ...process.env, PATH: `${posix(join(dir, 'bin'))}:${process.env.PATH}`, STUB: posix(join(dir, 'stub')), ORBIT_ROOT: posix(join(dir, 'root')), ...env },
      encoding: 'utf8',
    });

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbit-read-'));
    put('read.sh', readScript(registry, SALT));
    for (const [name, body] of [['docker', DOCKER], ['ss', SS], ['git', GIT]]) {
      put(`bin/${name}`, body);
      chmodSync(join(dir, 'bin', name), 0o755);
    }
    // каталог с пробелом и кавычкой
    const project = posix(join(dir, "root/opt/it's my proj"));
    const cont = posix(join(dir, 'root/opt/ingress'));
    put("root/opt/it's my proj/docker-compose.yml", 'services:\n  x:\n    environment:\n      - SECRET_KEY=S3CR3Tcompose\n');
    mkdirSync(join(dir, "root/opt/it's my proj/.git"));
    put(
      "root/opt/it's my proj/.env",
      [
        '# comment=s3cr3t-env-value', 'PLAIN=s3cr3t-env-value # tail', 'export EXPORTED="exported-secret"', 'HASH="quoted#secret"', "SINGLE='single secret'", 'EMPTY=',
        'PEM="-----BEGIN-----', 'PEMBODYLINE1=', 'PEMBODYLINE2==', '-----END-----"', 'DUP=dup-old-secret', 'DUP=new', 'CRLF=crlf-secret\r', 'LAST=s3cr3t-env-value',
      ].join('\n'),
    );
    put('stub/ids', 'aaa\nbbb\n');
    const json = (name: string, image: string) =>
      `"name":"/${name}","image":"${image}","image_id":"sha256:img","created":"","started":"","status":"running","health":"","restarts":0,"network_mode":"bridge","ports":{},"mounts":[],"project":"my proj","service":"${name}","files":"${project}/docker-compose.yml","dir":"${project}","version_label":"","source_label":""}\n`;
    put('stub/json/aaa', json('panel', 'remnawave/backend:3'));
    put('stub/json/bbb', json('web', 'nginx:1.30'));
    put('stub/env/aaa', '__RW_METADATA_VERSION=3.4.11\nDATABASE_URL=postgres://u:container-env-secret' + AT + 'db:5432/panel_db?sslcert=/x/container-env-secret\nSECRET_KEY=S3CR3Tcompose\n');
    put('stub/env/bbb', '');
    put('stub/env0/aaa', 'MULTI=a\nPOSTGRES_USER=container-env-secret\0');
    for (const id of ['aaa', 'bbb']) put(`stub/labels/${id}`, `${project}\t${project}/docker-compose.yml\n`);
    put('stub/mounts/aaa', '');
    put('stub/mounts/bbb', `${cont}/conf\t/etc/nginx/conf.d\n${cont}/Caddyfile\t/etc/caddy/Caddyfile\n${cont}/key.pem\t/etc/nginx/ssl/key.pem\n${cont}/dist\t/srv/cabinet\n`);
    put('root/opt/ingress/key.pem', 'ssl-key-material');
    put('root/opt/ingress/conf/default.conf', 'server { server_name in-container.example.com; root /srv/cabinet; location /locpath-secret/ { root /srv/locpath-secret; proxy_pass http://127.0.0.1:9/proxypath-secret; } }\n');
    put('root/opt/ingress/dist/miniapp/redirect.html', '');
    put('root/opt/ingress/dist/fonts/TwemojiCountryFlags.woff2', '');
    put('root/opt/ingress/Caddyfile', [
      '{', '  email admin@example.com', '}', '(snip) {', '  root * /nowhere', '}',
      'https://sub.example.com/caddypath-secret, b.example.com {', '  handle /caddypath-secret/* {', '    root * /srv/caddypath-secret', '    reverse_proxy /caddypath-secret/* http://urlpass-secret:urlpass-secret' + AT + '127.0.0.1:8080', '  }',
      '  handle {', '    root * /srv/cabinet', '    reverse_proxy {', '      to remnawave_bot:8080', '    }', '  }', '}', '',
    ].join('\n'));
    put('root/etc/nginx/nginx.conf', [
      'stream {', '  map $ssl_preread_server_name $backend { cab.example.com web; default 127.0.0.1:1; }', '  server { listen 443; ssl_preread on; proxy_pass $backend; }', '}',
      'http {', '  map $uri $x { /locpath-secret 1; }', '  upstream web { server 127.0.0.1:8443; }', '  # server_name commented.example.com;',
      '  server {', '    listen 127.0.0.1:8443 ssl;', '    server_name cab.example.com;', '    ssl_certificate_key /etc/ssl/key.pem;',
      '    set $sub "https://sub.example.com/setpath-secret";', '    location ~ "^/locpath-secret/[0-9]{8}$" { return 301 https://x/locpath-secret; }',
      '    location /api/ { proxy_pass http://user:urlpass-secret' + AT + '127.0.0.1:8080/proxypath-secret/; }', '    location / { root /srv/nothing; }', '  }', '}', '',
    ].join('\n'));
    const r = run();
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    out = r.stdout;
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('синтаксис bash -n', () => expect(spawnSync('bash', ['-n', posix(SCRIPT)]).status).toBe(0));

  it('секретов нет ни в выводе скрипта, ни в результате', async () => {
    const result = JSON.stringify(await analyze(registry, 'main', out));
    for (const s of SECRETS) {
      expect(out, s).not.toContain(s);
      expect(result, s).not.toContain(s);
    }
    expect(result).toContain('3.4.11');
  });

  it('.env: имена и хеши значений с солью; compose и .env хешем', () => {
    const inv = parseInventory(out);
    const [[path, d]] = Object.entries(inv.dirs);
    expect(path.endsWith("/it's my proj")).toBe(true);
    expect(d.dotenv).toEqual({
      PLAIN: hash('s3cr3t-env-value'), EXPORTED: hash('exported-secret'), HASH: hash('quoted#secret'), SINGLE: hash('single secret'), EMPTY: hash(''),
      PEM: hash('-----BEGIN-----\nPEMBODYLINE1=\nPEMBODYLINE2==\n-----END-----'), DUP: hash('new'), CRLF: hash('crlf-secret'), LAST: hash('s3cr3t-env-value'),
    });
    const compose = readFileSync(join(dir, "root/opt/it's my proj/docker-compose.yml"), 'utf8');
    expect(d.files[`${path}/docker-compose.yml`]).toBe(hash(compose));
    expect(d.files[`${path}/.env`]).toMatch(/^[0-9a-f]{64}$/);
    expect(d.git).toEqual({ describe: 'v5.3.0-4-gabc1234', exact_tag: null, modified: ['docker-compose.yml'] });
    expect(inv.containers[0].env).toEqual({ __RW_METADATA_VERSION: '3.4.11', DATABASE_URL: 'panel_db' });
    expect(inv.containers[0].repo_digests).toEqual(['remnawave/backend@sha256:abc']);
    expect(inv.listeners).toEqual([{ port: 443, address: '0.0.0.0', process: 'nginx', container_id: null }, { port: 80, address: '[::]', process: '', container_id: null }]);
  });

  it('nginx и Caddy: только разрешённые директивы и статика', () => {
    const inv = parseInventory(out);
    const of = (source: string, file: RegExp) => inv.sites.filter((s) => s.source === source && file.test(s.file)).map((s) => ({ stream: s.stream, listen: s.listen, server_names: s.server_names, root: s.root, proxy: s.proxy }));
    expect(of('host', /nginx\.conf$/)).toEqual([
      { stream: true, listen: ['443'], server_names: [], root: null, proxy: ['$backend'] },
      { stream: false, listen: ['127.0.0.1:8443 ssl'], server_names: ['cab.example.com'], root: '/srv/nothing', proxy: ['https://sub.example.com', 'http://127.0.0.1:8080'] },
    ]);
    expect(of('bbb', /default\.conf$/)).toEqual([{ stream: false, listen: [], server_names: ['in-container.example.com'], root: '/srv/cabinet', proxy: ['http://127.0.0.1:9'] }]);
    expect(of('bbb', /Caddyfile$/)).toEqual([{ stream: false, listen: [], server_names: ['https://sub.example.com', 'b.example.com'], root: '/srv/cabinet', proxy: ['http://127.0.0.1:8080', 'remnawave_bot:8080'] }]);
    expect(inv.sni_map).toEqual([
      { source: 'host', variable: '$backend', name: 'cab.example.com', target: 'web' },
      { source: 'host', variable: '$backend', name: 'default', target: '127.0.0.1:1' },
    ]);
    expect(inv.upstreams).toEqual([{ source: 'host', name: 'web', servers: ['127.0.0.1:8443'] }]);
    expect(inv.static_files).toEqual([
      { source: 'bbb', root: '/srv/cabinet', file: 'fonts/TwemojiCountryFlags.woff2' },
      { source: 'bbb', root: '/srv/cabinet', file: 'miniapp/redirect.html' },
    ]);
  });

  it('адрес базы не по форме не выводится: в имя попал бы кусок пароля', () => {
    const before = readFileSync(join(dir, 'stub/env/aaa'), 'utf8');
    for (const url of ['u:pa/container-env-secret', 'u:p?/container-env-secret' + AT + 'h/db', 'u:p' + AT + 'h/container-env-secret' + AT + 'h/db', 'u:p' + AT + 'h/container.env.secret']) {
      put('stub/env/aaa', `DATABASE_URL=postgresql://${url}\n`);
      expect(parseInventory(run().stdout).containers[0].env, url).toEqual({ DATABASE_URL: '?' });
    }
    put('stub/env/aaa', before);
  });

  it('сбой docker: ненулевой код и нет ### orbit:end', () => {
    for (const fail of ['ps -aq', 'compose ls', '.Config.Env']) {
      const r = run({ STUB_FAIL: fail });
      expect(r.status, fail).not.toBe(0);
      expect(r.stdout, fail).not.toContain('### orbit:end');
    }
  });
});
