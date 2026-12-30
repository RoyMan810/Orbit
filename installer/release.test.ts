// Сборка файлов релиза, get.sh и install.sh: заглушки curl, docker и других команд в PATH, настоящий openssl с временными ключами.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { build, checkTag, modules, version } from '../.github/release.ts';
import { renderControllerOrbit } from '../server/src/cli/render-controller-orbit.ts';

const ROOT = resolve(import.meta.dirname, '..');
const posix = (p: string) => p.replaceAll('\\', '/');
const has = (cmd: string) => spawnSync('bash', ['-c', `command -v ${cmd}`]).status === 0;
const hasTools = has('openssl') && has('tar') && has('sha256sum');
const IMAGE = `ghcr.io/royman810/orbit:1.0.0-dev@sha256:${'a'.repeat(64)}`;
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

let dir: string;
const put = (p: string, data: string) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, data); };
const stub = (name: string, body: string) => { put(join(dir, 'stubs', name), `#!/bin/bash\n${body}\n`); chmodSync(join(dir, 'stubs', name), 0o755); };
const log = () => (existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8') : '');
const run = (args: string[], env: Record<string, string> = {}, input?: string) =>
  spawnSync('bash', args, { encoding: 'utf8', input, env: { ...process.env, PATH: `${join(dir, 'stubs')}${delimiter}${process.env.PATH}`, STUB: posix(dir), ...env } });

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'orbit-rel-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { pub: publicKey.export({ type: 'spki', format: 'pem' }) as string, privateKey };
}

/** Подпись так, как её делает владелец: openssl pkeyutl -sign -rawin. */
function sign(key: KeyObject, out: string) {
  writeFileSync(join(dir, 'key.pem'), key.export({ type: 'pkcs8', format: 'pem' }) as string);
  const r = spawnSync('bash', ['-c', 'openssl pkeyutl -sign -rawin -inkey "$1/key.pem" -in "$2/SHA256SUMS" -out "$2/SHA256SUMS.sig"', '-', posix(dir), posix(out)], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
}

/** Копия репозитория с заглушкой install.sh и временными ключами; в out лежат файлы релиза. */
function release() {
  const src = join(dir, 'src');
  const out = join(dir, 'assets');
  const keys = { release: keyPair(), backup: keyPair() };
  cpSync(join(ROOT, 'package.json'), join(src, 'package.json'));
  cpSync(join(ROOT, 'installer/get.sh'), join(src, 'installer/get.sh'));
  put(join(src, 'installer/install.sh'), 'printf "%s\\n" "$@" >"$STUB/args"; cat >"$STUB/stdin"; cat "$(dirname "$0")/orbit-image.ref" >"$STUB/ref"\n');
  put(join(src, 'installer/templates/x'), 'x');
  put(join(src, 'installer/keys/release.pub.pem'), keys.release.pub);
  put(join(src, 'installer/keys/backup.pub.pem'), keys.backup.pub);
  put(join(src, 'modules/demo/module.yaml'), 'id: demo\nversion: 1.2.3\n');
  put(join(out, `orbit-image-${version(src)}.tar.gz`), 'image');
  build(src, out, 'c0ffee', IMAGE);
  return { out, keys };
}

describe('release.ts', () => {
  it('тег должен быть равен версии package.json', () => {
    expect(() => checkTag(ROOT, `v${version(ROOT)}`)).not.toThrow();
    expect(() => checkTag(ROOT, 'v9.9.9')).toThrow(/не равен версии/);
    expect(() => checkTag(ROOT, version(ROOT))).toThrow(/не равен версии/);
  });

  it('список модулей берётся из modules/*', () => {
    const found = modules(ROOT);
    expect(found.map((m) => m.id)).toEqual(readdirSync(join(ROOT, 'modules'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort());
    for (const m of found) expect(m.version, m.id).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it.skipIf(!hasTools)('release.json и SHA256SUMS', () => {
    const { out } = release();
    const v = version(ROOT);
    const json = JSON.parse(readFileSync(join(out, 'release.json'), 'utf8'));
    expect(json).toEqual({ version: v, commit: 'c0ffee', image: IMAGE, modules: [{ id: 'demo', version: '1.2.3' }], imageFile: { name: `orbit-image-${v}.tar.gz`, sha256: sha(join(out, `orbit-image-${v}.tar.gz`)) } });
    const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8').trim().split('\n').map((l) => l.split('  '));
    expect(sums.map(([, f]) => f).sort()).toEqual(readdirSync(out).filter((f) => f !== 'SHA256SUMS').sort());
    for (const [sum, f] of sums) expect(sum, f).toBe(sha(join(out, f)));
    expect(() => build(ROOT, out, 'c', 'ghcr.io/x/orbit:1')).toThrow(/без digest/);
  });
});

// curl берёт файл из каталога релиза по имени в конце URL
const CURL = `while [ $# -gt 1 ]; do [ "$1" != -o ] || out=$2; echo -n "$1 " >>"$STUB/log"; shift; done
echo "$1" >>"$STUB/log"
cp "$STUB/assets/\${1##*/}" "$out" 2>/dev/null || exit 22`;

describe.skipIf(!hasTools)('get.sh', { timeout: 60_000 }, () => {
  let r: ReturnType<typeof release>;
  beforeEach(() => {
    r = release();
    stub('curl', CURL);
    stub('id', 'echo "${STUB_UID:-0}"');
    mkdirSync(join(dir, 'tmp'));
  });
  // как в документации: скрипт приходит на stdin, параметры после bash -s --
  // /dev/tty уведён в файл каталога теста: так проверяются оба случая на любой ОС
  const script = () => readFileSync(join(r.out, 'get.sh'), 'utf8').replaceAll('/dev/tty', `${posix(dir)}/tty`);
  const get = (env: Record<string, string> = {}, text = script()) =>
    run(['-s', '--', '--orbit-domain', 'o.example.com', '--komodo-domain', 'k.example.com', '--tls-cert', '/root/my cert.pem'], { TMPDIR: posix(join(dir, 'tmp')), ...env }, text);
  const refused = (x: ReturnType<typeof get>, message: RegExp) => {
    expect(x.status, x.stderr).not.toBe(0);
    expect(x.stderr).toMatch(message);
    expect(existsSync(join(dir, 'args'))).toBe(false);
    expect(readdirSync(join(dir, 'tmp'))).toEqual([]);
  };

  it.each(['release', 'backup'] as const)('подпись ключом %s: install.sh получает параметры и ссылку на образ, временный каталог убран', (name) => {
    sign(r.keys[name].privateKey, r.out);
    const x = get();
    expect(x.status, x.stderr).toBe(0);
    expect(readFileSync(join(dir, 'args'), 'utf8')).toBe('--orbit-domain\no.example.com\n--komodo-domain\nk.example.com\n--tls-cert\n/root/my cert.pem\n');
    expect(readFileSync(join(dir, 'ref'), 'utf8')).toBe(`${IMAGE}\n`);
    expect(readdirSync(join(dir, 'tmp'))).toEqual([]);
    // свой тег, не latest; обрывы повторяет сам curl
    expect(log()).toContain(`https://github.com/RoyMan810/Orbit/releases/download/v${version(ROOT)}/SHA256SUMS`);
    expect(log()).toContain('--retry 5 --retry-delay 5 --retry-all-errors');
    expect(log()).not.toContain('latest');
  });

  it('без терминала install.sh не читает остаток скрипта, с терминалом читает ответы из него', () => {
    sign(r.keys.release.privateKey, r.out);
    expect(get().status).toBe(0);
    expect(readFileSync(join(dir, 'stdin'), 'utf8')).toBe('');
    writeFileSync(join(dir, 'tty'), 'ответ\n');
    expect(get().status).toBe(0);
    expect(readFileSync(join(dir, 'stdin'), 'utf8')).toBe('ответ\n');
  });

  it('get.sh, оборванный на вызове main, ничего не запускает', () => {
    sign(r.keys.release.privateKey, r.out);
    const full = script();
    const x = get({}, full.slice(0, full.lastIndexOf('main') + 'main'.length));
    expect(x.status).not.toBe(0);
    expect(existsSync(join(dir, 'args'))).toBe(false);
    expect(log()).toBe('');
  });

  it('подписанные суммы другой версии без строки архива', () => {
    const sums = join(r.out, 'SHA256SUMS');
    writeFileSync(sums, readFileSync(sums, 'utf8').replace(`orbit-installer-${version(ROOT)}.tar.gz`, 'orbit-installer-0.9.0.tar.gz'));
    sign(r.keys.release.privateKey, r.out);
    refused(get(), /не совпала с подписанной/);
  });

  it('релиз не подписан', () => refused(get(), /не подписан/));

  it('чужой ключ', () => {
    sign(keyPair().privateKey, r.out);
    refused(get(), /подпись SHA256SUMS неверна/);
    expect(log()).not.toContain('orbit-installer');
  });

  it('суммы изменены после подписи', () => {
    sign(r.keys.release.privateKey, r.out);
    writeFileSync(join(r.out, 'SHA256SUMS'), `${readFileSync(join(r.out, 'SHA256SUMS'), 'utf8')}\n`);
    refused(get(), /подпись SHA256SUMS неверна/);
  });

  it('изменённый архив', () => {
    sign(r.keys.release.privateKey, r.out);
    writeFileSync(join(r.out, `orbit-installer-${version(ROOT)}.tar.gz`), 'evil');
    refused(get(), /не совпала с подписанной/);
  });

  it('обрыв скачивания: отказ без следов, повторный запуск проходит', () => {
    sign(r.keys.release.privateKey, r.out);
    const archive = join(r.out, `orbit-installer-${version(ROOT)}.tar.gz`);
    const data = readFileSync(archive);
    rmSync(archive);
    refused(get(), /не удалось скачать orbit-installer/);
    writeFileSync(archive, data);
    expect(get().status).toBe(0);
  });

  it('не root', () => refused(get({ STUB_UID: '1000' }), /от root/));
});

// docker: pull и compose pull первые STUB_PULL_FAIL и STUB_COMPOSE_FAIL раз падают; образ есть локально только после pull или load
const DOCKER = `echo "docker $*" >>"$STUB/log"
fail() { local n; n=$(cat "$STUB/$1" 2>/dev/null || echo 0); echo $((n + 1)) >"$STUB/$1"; [ "$n" -lt "$2" ]; }
case "$*" in
  "image inspect"*) [ -e "$STUB/have-image" ] || exit 1 ;;
  "pull "*) ! fail pulls "\${STUB_PULL_FAIL:-0}" || exit 1; touch "$STUB/have-image" ;;
  "load "*) touch "$STUB/have-image"; echo "Loaded image: ghcr.io/royman810/orbit:1.0.0" ;;
  *" pull --policy missing") ! fail composes "\${STUB_COMPOSE_FAIL:-0}" || exit 1 ;;
  *render-controller-orbit.ts*) while [ "$1" != server/src/cli/render-controller-orbit.ts ]; do shift; done; exec node "$STUB_REPO/$1" "\${@:2}" ;;
  *render-controller-ingress.ts*) echo 'exit 0' >"$STUB/opt/ingress/certs.sh" ;;
  inspect*) exit 1 ;;
esac
exit 0`;

describe.skipIf(!hasTools)('install.sh: образы и compose Orbit', { timeout: 60_000 }, () => {
  beforeEach(() => {
    // копия установщика: пути вне ORBIT_INSTALL_ROOT уведены во временный каталог
    const sh = readFileSync(join(ROOT, 'installer/install.sh'), 'utf8').replaceAll('/etc/os-release', `${posix(dir)}/os-release`).replaceAll('/etc/komodo/backups', `${posix(dir)}/backups`);
    put(join(dir, 'i/install.sh'), sh);
    cpSync(join(ROOT, 'installer/templates'), join(dir, 'i/templates'), { recursive: true });
    put(join(dir, 'os-release'), 'ID=ubuntu\nVERSION_ID=24.04\n');
    // ключ и сертификат одним файлом: установщик проверяет домены и пару
    execFileSync('bash', ['-c', 'openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=t -addext "subjectAltName=DNS:o.example.com,DNS:k.example.com" -keyout key2.pem -out crt.pem && cat crt.pem key2.pem > cert.pem'],
      { cwd: dir, stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
    stub('docker', DOCKER);
    stub('id', 'echo 0');
    stub('dpkg', 'echo amd64');
    stub('sleep', 'echo "sleep $*" >>"$STUB/log"');
    for (const name of ['ss', 'chown', 'apt-get']) stub(name, 'exit 0');
  });
  const install = (args: string[] = [], env: Record<string, string> = {}) =>
    run([posix(join(dir, 'i/install.sh')), '--orbit-domain', 'o.example.com', '--komodo-domain', 'k.example.com', '--tls-cert', posix(join(dir, 'cert.pem')), '--tls-key', posix(join(dir, 'cert.pem')), ...args],
      { ORBIT_INSTALL_ROOT: posix(join(dir, 'opt')), STUB_REPO: posix(ROOT), ...env });
  const release = () => put(join(dir, 'i/orbit-image.ref'), `${IMAGE}\n`);
  const compose = () => readFileSync(join(dir, 'opt/orbit/compose.yaml'), 'utf8');

  it('запуск не из архива без образа: понятная ошибка до любых действий', () => {
    const x = install();
    expect(x.status).not.toBe(0);
    expect(x.stderr).toContain('--orbit-image или --orbit-image-file');
    expect(log()).toBe('');
  });

  it('без терминала с параметрами: образ релиза по digest, сбои скачивания повторяются, compose совпадает с --from; повтор только запускает', () => {
    release();
    const x = install([], { STUB_PULL_FAIL: '2', STUB_COMPOSE_FAIL: '1' });
    expect(x.status, x.stderr).toBe(0);
    expect(log().split(`docker pull ${IMAGE}\n`)).toHaveLength(4); // два сбоя и успех
    expect(log()).toContain('sleep 10\n');
    for (const project of ['komodo', 'orbit-ingress', 'orbit-gatus']) expect(log()).toMatch(new RegExp(`compose -p ${project} [^\\n]*pull --policy missing`));
    // Core прочёл ключ своего агента до того, как агент его создал: без перезапуска контроллер остался бы недоступен
    expect(log().match(/compose -p komodo [^\n]*(up -d|exec -T periphery|restart core)/g)?.map((l) => l.replace(/.* (up|exec|restart) /, '$1 '))).toEqual(['up -d', 'exec -T periphery', 'restart core']);
    expect(compose()).toContain(`image: ${IMAGE}\n`);
    expect(renderControllerOrbit(['--from', join(dir, 'opt/orbit/compose.yaml'), '--image', IMAGE])).toBe(compose());

    rmSync(join(dir, 'log'));
    rmSync(join(dir, 'i/orbit-image.ref'));
    const again = install();
    expect(again.status, again.stderr).toBe(0);
    expect(log()).not.toMatch(/ pull|render-controller|image inspect|restart core/);
    expect(log()).toContain('compose -p orbit -f');
  });

  it('один домен: рендеру отдельный домен Komodo не передаётся, Komodo и агенты получают домен Orbit', () => {
    release();
    const x = install(['--komodo-domain', 'o.example.com']);
    expect(x.status, x.stderr).toBe(0);
    expect(log()).toContain('render-controller-ingress.ts');
    expect(log()).not.toContain('--komodo-domain');
    expect(compose()).toContain('KOMODO_PUBLIC_URL: https://o.example.com\n');
    expect(readFileSync(join(dir, 'opt/komodo/compose.env'), 'utf8')).toContain('KOMODO_HOST=https://o.example.com\n');
  });

  it('образ так и не скачался: названо что и что повтор безопасен, ничего не запущено', () => {
    release();
    const x = install([], { STUB_PULL_FAIL: '99' });
    expect(x.status).not.toBe(0);
    expect(x.stderr).toContain(`не удалось скачать образ Orbit ${IMAGE}`);
    expect(x.stderr).toContain('повтор безопасен');
    expect(log().match(/docker pull /g)).toHaveLength(5);
    expect(log()).not.toContain('up -d');
  });

  it('файл образа: тег из docker load важнее ссылки релиза, из реестра Orbit не скачивается', () => {
    release();
    const x = install(['--orbit-image-file', posix(join(dir, 'cert.pem'))]);
    expect(x.status, x.stderr).toBe(0);
    expect(log()).not.toContain('docker pull');
    expect(compose()).toContain('image: ghcr.io/royman810/orbit:1.0.0\n');
  });
});
