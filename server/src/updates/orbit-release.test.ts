// Обновление Orbit: проверка подписанного релиза, загрузка файла образа, план и запуск. Ключи временные.
// Скрипты хоста из плана и загрузки выполняются настоящим bash с заглушкой docker: так проверяются и кавычки, и разбор вывода.
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../db/index.ts';
import { loadModules } from '../modules/registry.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { emptyTopology } from '../topology/types.ts';
import { attachSignature, planController, readImages, registerControllerUpdates, startControllerUpdate, uploadOrbitImage, type ControllerDeps, type ControllerRefusal } from './controller.ts';
import { checkOrbitRelease, readRelease } from './orbit-release.ts';
import { formatMessage } from '../notifier/texts.ts';
import { compareSemver, isOlder } from './versions.ts';

const registry = loadModules(join(import.meta.dirname, '../../../modules'));
const ID = `sha256:${'c'.repeat(64)}`;
const DIGEST = `sha256:${'d'.repeat(64)}`;
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const posix = (p: string) => p.replaceAll('\\', '/');
const hasShell = spawnSync('bash', ['-c', 'base64 --version && tar --version']).status === 0;
const pair = () => generateKeyPairSync('ed25519');
const main = pair(), spare = pair(), alien = pair();
const trusted = [main, spare].map((k) => k.publicKey.export({ type: 'spki', format: 'pem' }) as string);

interface Release { version: string; key?: KeyObject; json?: Record<string, unknown>; prerelease?: boolean; imageSha?: string; tamper?: 'sums' | 'json'; unsigned?: boolean }
function files(r: Release): Record<string, Buffer> {
  const json = Buffer.from(JSON.stringify({ version: r.version, commit: 'abc1234', image: `ghcr.io/royman810/orbit:${r.version}@${DIGEST}`, modules: registry.list().map((m) => ({ id: m.id })), ...r.json }));
  const sums = Buffer.from(`${r.imageSha ?? 'a'.repeat(64)}  orbit-image-${r.version}.tar.gz\n${sha(json)}  release.json\n`);
  const sig = sign(null, sums, r.key ?? main.privateKey);
  return {
    'release.json': r.tamper === 'json' ? Buffer.concat([json, Buffer.from(' ')]) : json,
    SHA256SUMS: r.tamper === 'sums' ? Buffer.concat([sums, Buffer.from(`${'0'.repeat(64)}  x\n`)]) : sums,
    ...(r.unsigned ? {} : { 'SHA256SUMS.sig': sig }),
  };
}
const github = (...releases: Release[]) => vi.fn(async (url: string) => {
  if (url.includes('/releases?') || url.endsWith('/releases')) return new Response(JSON.stringify(releases.map((r) => ({ tag_name: `v${r.version}`, prerelease: !!r.prerelease, draft: false }))));
  const [, version, name] = /\/download\/v([^/]+)\/(.+)$/.exec(url) ?? [];
  const r = releases.find((x) => x.version === version);
  const body = r && files(r)[name];
  return body ? new Response(new Uint8Array(body)) : new Response('', { status: 404 });
});

let db: Db, dir: string, stubs: string, scripts: string[];
const log = { warn: vi.fn(), error: vi.fn() };

// заглушка docker: тег «есть» после load, образ по digest после pull; create и cp отдают package.json и модули; run печатает compose и отличие
const DOCKER = `#!/bin/bash
echo "$*" >>"$STUB_LOG"
case "$1 $2" in
  "image inspect") case "\${@: -1}" in
      "$STUB_TAG") if [ -e "$STUB_DIR/loaded" ]; then echo "$STUB_ID"; elif [ -n "\${STUB_PREV:-}" ]; then echo "$STUB_PREV"; else exit 1; fi ;;
      *@sha256:*) [ -e "$STUB_DIR/pulled" ] || exit 1; echo "$STUB_ID" ;;
      *) exit 1 ;;
    esac ;;
  "load -i") echo "Loaded image: $STUB_TAG"; [ -z "\${STUB_EXTRA:-}" ] || echo "Loaded image: $STUB_EXTRA"; touch "$STUB_DIR/loaded" ;;
  "pull -q") [ -z "\${STUB_PULL_FAIL:-}" ] || { echo "connection reset"; exit 1; }; touch "$STUB_DIR/pulled" ;;
  "create "*) [ -z "\${STUB_CREATE_FAIL:-}" ] || { echo "no command specified" >&2; exit 1; }; echo cid ;;
  "cp cid:/app/package.json") printf '{\\n  "name": "orbit",\\n  "version": "%s",\\n' "$STUB_VERSION" >"$3"; [ -z "\${STUB_LINK:-}" ] || { mv "$3" "$STUB_DIR/host.json"; ln -s "$STUB_DIR/host.json" "$3"; } ;;
  "cp cid:/app/modules") mkdir -p "$3"; for m in $STUB_MODULES; do mkdir -p "$3/$m"; echo "id: $m" >"$3/$m/module.yaml"; done ;;
  "run --rm") [ -z "\${STUB_RENDER_FAIL:-}" ] || { echo "Ошибка: в файле есть то, чего нет в шаблоне" >&2; echo "SECRET_LINE" >&2; exit 1; }
    echo 'services.orbit.restart: "always" → "unless-stopped"' >&2; printf 'services:\\n  orbit:\\n    image: new\\n' ;;
esac
exit 0
`;
let stubEnv: Record<string, string>;
let freeKb = 20_000_000;
const decode = (cmd: string) => Buffer.from(/echo ([A-Za-z0-9+/=]+) \|/.exec(cmd)?.[1] ?? '', 'base64').toString();
const terminal = vi.fn(async (_s: string, cmd: string) => {
  const script = decode(cmd);
  scripts.push(script);
  if (script === 'systemctl is-active --quiet orbit-upgrade') return { lines: [] as string[], exitCode: 3 };
  if (script.includes('ORBIT_FREE_KB')) return { lines: [`ORBIT_FREE_KB=${freeKb}`, ...(existsSync(join(dir, 'pulled')) ? ['ORBIT_LOADED_IMAGE'] : [])], exitCode: 0 };
  // юнит и проверка работающего контейнера не выполняются
  if (!/^(R=|\[ -f \/opt|docker (rmi|tag) )/.test(script)) return { lines: [], exitCode: 0 };
  const compose = posix(join(dir, 'compose.yaml'));
  const r = spawnSync('bash', ['-c', `export PATH="$(cygpath -u '${posix(stubs)}' 2>/dev/null || echo '${posix(stubs)}'):$PATH"; sleep() { [ "$1" != 60 ] || command sleep 1; }\n${script.replaceAll('/opt/orbit/orbit/compose.yaml', compose)}`], { encoding: 'utf8', env: { ...process.env, ...stubEnv } });
  return { lines: r.stdout.split('\n'), exitCode: r.status };
});

const deps = (over: Partial<ControllerDeps> = {}): ControllerDeps => ({
  db, registry, log, fetch: github({ version: '1.1.0' }) as never, version: '1.0.0', releaseKeys: trusted, retryMs: 1,
  config: { secretsDir: '/nonexistent', dataDir: dir, komodoUrl: 'https://k', controller: { serverName: 'main', certMode: 'acme_http01' } },
  client: { executeTerminal: terminal } as never, backup: async () => ({ ok: true, backupId: 5 }), ...over,
});
const apply = (roles: string[], ingress?: string) => db.prepare("INSERT OR REPLACE INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')")
  .run(JSON.stringify({ ...emptyTopology(['198.51.100.7']), modules: { backup: {} }, servers: [{ id: 'main', address: '203.0.113.11', roles: ['controller', ...roles], ingress }] }));
const code = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e as ControllerRefusal).code);

beforeEach(() => {
  db = openDb(':memory:');
  dir = mkdtempSync(join(tmpdir(), 'orbit-rel-'));
  stubs = join(dir, 'stubs');
  mkdirSync(stubs);
  writeFileSync(join(stubs, 'docker'), DOCKER);
  chmodSync(join(stubs, 'docker'), 0o755);
  writeFileSync(join(dir, 'compose.yaml'), 'x');
  stubEnv = { STUB_TAG: 'orbit:1.1.0', STUB_DIR: posix(dir), STUB_LOG: posix(join(dir, 'docker.log')), STUB_ID: ID, STUB_VERSION: '1.1.0', STUB_MODULES: 'remnawave ingress-nginx backup' };
  scripts = [];
  terminal.mockClear();
  apply(['panel', 'ingress'], 'nginx');
  setSetting(db, 'backup.age_public', 'age1main');
  setSetting(db, 'backup.age_service_public', 'age1service');
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

describe('сравнение версий', () => {
  it('порядок SemVer с предварительными', () => {
    const order = ['1.0.0-dev', '1.0.0-rc.1', '1.0.0-rc.2', '1.0.0-rc.10', '1.0.0', '1.0.1'];
    for (let i = 1; i < order.length; i++) {
      expect(isOlder(order[i - 1], order[i]), order[i]).toBe(true);
      expect(isOlder(order[i], order[i - 1]), order[i]).toBe(false);
    }
    expect(compareSemver('v1.0.0', '1.0.0')).toBe(0);
  });
  it('теги образов компонентов ведут себя как раньше: суффикс варианта и не версии несравнимы', () => {
    for (const [a, b] of [['7.4.1-alpine', '7.4.1'], ['18.4', '18.5'], ['stable', '1.0.0'], ['9-alpine', '10-alpine'], ['1.0.0-rc10', '1.0.0-rc2'], ['1.0.0-rc2', '1.0.0-rc10'], ['2.3', 'v5.1.0'], ['latest', 'v5.1.0'], ['3.4.6-alpine', '3.4.6']]) expect(isOlder(a, b), a).toBe(false);
    expect(isOlder('v5.0.0', 'v5.1.0')).toBe(true);
    expect(isOlder('v2.3.4', '2.3.5')).toBe(true);
  });
});

describe('проверка релиза', () => {
  const check = async (fetch: unknown, version = '1.0.0') => ({ failed: await checkOrbitRelease({ db, log, fetch: fetch as never, version, releaseKeys: trusted, retryMs: 1 }), ...readRelease(db, version, trusted) });
  const notified = () => (db.prepare("SELECT payload FROM notify_queue WHERE kind = 'update.available'").all() as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);

  it('Telegram: раз на версию, только подписанный релиз, с пометкой предварительной', async () => {
    await check(github({ version: '1.1.0-rc.1', key: alien.privateKey }), '1.0.0-dev');
    expect(notified()).toEqual([]);
    await check(github({ version: '1.1.0-rc.1' }), '1.0.0-dev');
    await check(github({ version: '1.1.0-rc.1' }), '1.0.0-dev');
    expect(notified()).toEqual([{ module: 'orbit', current: '1.0.0-dev', tag: '1.1.0-rc.1', prerelease: true }]);
    const text = formatMessage('update.available', notified()[0], 'orbit.test');
    expect(text).toContain('<b>1.1.0-rc.1</b> (предварительная)');
    expect(text).not.toContain('не проверена');
    await check(github({ version: '1.1.0' }), '1.0.0-dev');
    expect(notified()).toHaveLength(2);
    expect(formatMessage('update.available', notified()[1], 'orbit.test')).not.toContain('предварительная');
  });
  it.each([403, 451, 503])('ответ %i на SHA256SUMS: «не проверено», а не «не подписан», прежний результат остаётся', async (status) => {
    await check(github({ version: '1.1.0' }));
    const next = github({ version: '1.2.0' });
    const s = await check(async (url: string) => (url.endsWith('SHA256SUMS') ? new Response('', { status }) : next(url)));
    expect(s).toMatchObject({ failed: true, error: expect.stringContaining(String(status)), available: { version: '1.1.0', signed: true } });
  });
  it('слишком большой файл: чтение прекращается по пределу', async () => {
    const ok = github({ version: '1.1.0' });
    let pulled = 0;
    const endless = () => new Response(new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(100_000)); } }));
    const s = await check(async (url: string) => (url.endsWith('SHA256SUMS') ? endless() : ok(url)));
    expect(s).toMatchObject({ failed: true, error: expect.stringContaining('большой') });
    expect(pulled).toBeLessThan(20);
  });
  it('другой набор доверенных ключей: сохранённый результат сбрасывается', async () => {
    await check(github({ version: '1.1.0' }));
    expect(readRelease(db, '1.0.0', [trusted[0]])).toMatchObject({ checked_at: null, available: null });
  });

  it.each([['рабочий', main], ['запасной', spare]])('%s ключ: версия, образ, коммит и модули из подписанного release.json', async (_n, key) => {
    const s = await check(github({ version: '1.1.0', key: key.privateKey }));
    expect(s).toMatchObject({ failed: false, error: null, available: { version: '1.1.0', signed: true, prerelease: false, commit: 'abc1234', image: `ghcr.io/royman810/orbit:1.1.0@${DIGEST}`, url: 'https://github.com/RoyMan810/Orbit/releases/tag/v1.1.0' } });
    expect(s.available!.modules).toContain('remnawave');
  });
  it.each<[string, Partial<Release>, RegExp]>([
    ['чужой ключ', { key: alien.privateKey }, /подпись SHA256SUMS неверна/],
    ['изменён SHA256SUMS', { tamper: 'sums' }, /подпись SHA256SUMS неверна/],
    ['изменён release.json', { tamper: 'json' }, /сумма release\.json/],
    ['версия не равна тегу', { json: { version: '1.0.5' } }, /не равна тегу/],
    ['образ без digest', { json: { image: 'ghcr.io/royman810/orbit:1.1.0' } }, /не по digest/],
    ['нет подписи', { unsigned: true }, /нет файла SHA256SUMS\.sig/],
  ])('%s: не предлагается, причина видна', async (_n, over, why) => {
    const s = await check(github({ version: '1.1.0', ...over }));
    expect(s).toMatchObject({ failed: true, error: expect.stringMatching(why), available: { signed: false, image: null } });
  });
  it('стабильная версия не видит предварительные, предварительная и dev видят', async () => {
    const list = () => github({ version: '1.0.0' }, { version: '1.1.0-rc.1', prerelease: true });
    expect((await check(list(), '1.0.0')).available).toBeNull();
    expect((await check(list(), '1.0.0-rc.1')).available).toMatchObject({ version: '1.1.0-rc.1', prerelease: true });
    expect((await check(github({ version: '1.0.0' }), '1.0.0-dev')).available).toMatchObject({ version: '1.0.0' });
  });
  it('GitHub недоступен и 403 по лимиту: «не проверено», найденный раньше релиз остаётся', async () => {
    await check(github({ version: '1.1.0' }));
    const down = await check(async () => { throw new Error('ECONNRESET'); });
    expect(down).toMatchObject({ failed: true, error: expect.stringContaining('ECONNRESET'), available: { version: '1.1.0' } });
    const limited = await check(async () => new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }));
    expect(limited).toMatchObject({ failed: true, error: expect.stringContaining('лимит'), available: { version: '1.1.0' } });
  });
  it('обрыв скачивания файла повторяется', async () => {
    const ok = github({ version: '1.1.0' });
    let broken = 0;
    const s = await check(async (url: string) => {
      if (url.endsWith('release.json') && broken++ < 2) throw new Error('reset');
      return ok(url);
    });
    expect(s).toMatchObject({ failed: false, available: { signed: true } });
  });
  it('ORBIT_RELEASES_URL меняет адрес, но не ключи', async () => {
    vi.stubEnv('ORBIT_RELEASES_URL', 'http://127.0.0.1:8099/');
    const fetch = github({ version: '1.1.0', key: alien.privateKey });
    const s = await check(fetch);
    expect(fetch.mock.calls.map((c) => c[0])).toContain('http://127.0.0.1:8099/download/v1.1.0/SHA256SUMS');
    expect(s.available).toMatchObject({ signed: false });
  });
});

const imageTar = (tag: string, ociName?: string) => {
  const src = mkdtempSync(join(tmpdir(), 'orbit-img-'));
  writeFileSync(join(src, 'manifest.json'), JSON.stringify([{ RepoTags: [tag] }]));
  if (ociName) writeFileSync(join(src, 'index.json'), JSON.stringify({ manifests: [{ annotations: { 'io.containerd.image.name': ociName } }] }));
  spawnSync('tar', ['-cf', 'image.tar', 'manifest.json', ...(ociName ? ['index.json'] : [])], { cwd: src });
  const buf = readFileSync(join(src, 'image.tar'));
  rmSync(src, { recursive: true, force: true });
  return buf;
};

(hasShell ? describe : describe.skip)('файл образа', { timeout: 30_000 }, () => {
  const upload = (d: ControllerDeps, buf: Buffer) => uploadOrbitImage(d, Readable.from([buf]), 'admin');
  const gz = gzipSync(imageTar('orbit:1.1.0'));
  const signedDeps = () => deps({ fetch: github({ version: '1.1.0', imageSha: sha(gz) }) as never });
  const forget = () => db.prepare("DELETE FROM settings WHERE key = 'controller.orbit_images'").run();
  const dockerLog = () => readFileSync(join(dir, 'docker.log'), 'utf8');

  it('тег занят записью или имя в index.json другое: отказ до docker load', async () => {
    await upload(signedDeps(), gz);
    rmSync(join(dir, 'docker.log'));
    await expect(upload(signedDeps(), gz)).rejects.toThrow(/уже загружен/);
    forget();
    await expect(upload(signedDeps(), imageTar('orbit:1.1.0', 'docker.io/library/orbit:1.0.0'))).rejects.toThrow(/другое имя/);
    expect(existsSync(join(dir, 'docker.log'))).toBe(false);
    expect(await upload(signedDeps(), imageTar('orbit:1.1.0', 'docker.io/library/orbit:1.1.0'))).toMatchObject({ version: '1.1.0' });
  });
  it('отказ после загрузки: под тегом остаётся то, что было, или тег снимается', async () => {
    stubEnv.STUB_VERSION = '0.9.0';
    await expect(upload(deps(), gz)).rejects.toThrow(/понижение/);
    expect(dockerLog()).toContain('rmi orbit:1.1.0');
    rmSync(join(dir, 'loaded'));
    stubEnv.STUB_PREV = DIGEST;
    await expect(upload(deps(), gz)).rejects.toThrow(/понижение/);
    expect(dockerLog()).toContain(`tag ${DIGEST} orbit:1.1.0`);
    stubEnv.STUB_VERSION = '1.1.0';
    stubEnv.STUB_EXTRA = 'orbit:1.0.0';
    await expect(upload(deps(), gz)).rejects.toThrow(/другими именами/);
    expect(readImages(db, trusted)).toEqual([]);
  });
  it('идёт обновление контроллера: загрузка отклоняется', async () => {
    setSetting(db, 'controller.upgrade_pending', JSON.stringify({ procedure_id: 1 }));
    expect(await code(upload(deps(), gz))).toBe('busy');
    expect(terminal).not.toHaveBeenCalled();
  });
  it('сбой docker create это отдельная причина', async () => {
    stubEnv.STUB_CREATE_FAIL = '1';
    await expect(upload(deps(), gz)).rejects.toThrow(/docker create.*no command specified/);
  });
  it.skipIf(process.platform === 'win32')('package.json ссылкой на файл хоста не читается', async () => {
    stubEnv.STUB_LINK = '1';
    await expect(upload(deps(), gz)).rejects.toThrow(/не образ Orbit/);
  });
  it('подпись, проверенная другими ключами, не действует', async () => {
    const img = await upload(signedDeps(), gz);
    expect(img.signed).toBe(true);
    expect(readImages(db, [trusted[0]])[0]).toMatchObject({ signed: false, signature_note: expect.stringContaining('другими доверенными ключами') });
    expect(await code(planController(deps({ releaseKeys: [trusted[0]] }), { orbit_image: img.id }))).toBe('unsigned');
  });
  it('gzip с подписанной суммой: подписан; тот же образ несжатым tar: не подписан, причина видна', async () => {
    expect(await upload(signedDeps(), gz)).toMatchObject({ signed: true, signature_note: null, version: '1.1.0', modules: expect.arrayContaining(['remnawave', 'ingress-nginx']) });
    forget();
    expect(await upload(signedDeps(), imageTar('orbit:1.1.0'))).toMatchObject({ signed: false, signature_note: expect.stringContaining('не совпала') });
  });
  it('битый gzip и gzip не от tar отвергаются до docker load', async () => {
    await expect(upload(deps(), gz.subarray(0, gz.length - 8))).rejects.toThrow(/повреждён/);
    await expect(upload(deps(), gzipSync(Buffer.alloc(2048, 1)))).rejects.toThrow(/не tar/);
    expect(terminal).not.toHaveBeenCalled();
  });
  it('понижение версии и образ без версии отклоняются: версия из образа, а не из тега', async () => {
    stubEnv.STUB_VERSION = '0.9.0';
    await expect(upload(deps(), gz)).rejects.toThrow(/понижение/);
    rmSync(join(dir, 'loaded'));
    stubEnv.STUB_VERSION = '';
    await expect(upload(deps(), gz)).rejects.toThrow(/не образ Orbit/);
  });
  it('без интернета: не подписан, подпись прикладывается вручную; чужая подпись отвергается', async () => {
    const d = deps({ fetch: (async () => { throw new Error('offline'); }) as never });
    const img = await upload(d, gz);
    expect(img).toMatchObject({ signed: false, signature_note: expect.stringMatching(/.+/) });
    const release = files({ version: '1.1.0', imageSha: sha(gz) });
    const bad = files({ version: '1.1.0', imageSha: sha(gz), key: alien.privateKey });
    const attach = (f: Record<string, Buffer>) => attachSignature(d, img.id, f.SHA256SUMS.toString(), f['SHA256SUMS.sig'].toString('base64'), 'admin');
    expect(() => attach(bad)).toThrow(/подпись SHA256SUMS неверна/);
    expect(attach(release)).toMatchObject({ signed: true });
  });
  it('неподписанный: без confirm_unsigned код образа не запускается, с ним в плане опасный шаг', async () => {
    const img = await upload(deps({ fetch: github() as never }), gz);
    terminal.mockClear();
    expect(await code(planController(deps(), { orbit_image: img.id }))).toBe('unsigned');
    expect(terminal).not.toHaveBeenCalled();
    const plan = await planController(deps(), { orbit_image: img.id, confirm_unsigned: true });
    expect(plan.orbit).toMatchObject({ source: 'file', signed: false });
    expect(plan.steps.find((s) => s.id === 'unsigned')).toMatchObject({ dangerous: true, summary: expect.stringContaining('НЕ проверено') });
    expect(scripts.join('\n')).not.toContain('docker pull');
    expect(dockerLog()).toContain(`--read-only --memory 256m -v`);
    expect(dockerLog()).toContain(`compose.yaml:ro ${ID} node`);
    // тег перевешен на другой образ: ни run, ни create
    stubEnv.STUB_ID = DIGEST;
    rmSync(join(dir, 'docker.log'));
    expect(await code(planController(deps(), { orbit_image: img.id, confirm_unsigned: true }))).toBe('image_changed');
    expect(dockerLog()).not.toMatch(/^(run|create)/m);
  });
  it('в образе нет модуля, роль которого стоит: отказ (и для ingress)', async () => {
    stubEnv.STUB_MODULES = 'remnawave backup';
    const img = await upload(signedDeps(), gz);
    await expect(planController(deps(), { orbit_image: img.id })).rejects.toThrow(/ingress-nginx/);
  });
});

(hasShell ? describe : describe.skip)('обновление из релиза', { timeout: 30_000 }, () => {
  const ready = async (release: Partial<Release> = {}) => {
    const d = deps({ fetch: github({ version: '1.1.0', ...release }) as never });
    await checkOrbitRelease(d);
    return d;
  };
  it('план скачивает по digest, показывает отличия compose; запуск берёт скрипт и compose из нового образа', async () => {
    const d = await ready();
    const plan = await planController(d, { orbit_release: '1.1.0' });
    const image = `ghcr.io/royman810/orbit:1.1.0@${DIGEST}`;
    expect(plan.orbit).toMatchObject({ source: 'release', signed: true, to: { tag: image, image_id: ID, version: '1.1.0' }, compose_diff: ['services.orbit.restart: "always" → "unless-stopped"'] });
    expect(plan.orbit!.compose).toContain('image: new');
    expect(plan.steps.map((s) => s.id)).toEqual(['backup', 'download', 'orbit', 'after']);
    expect(readFileSync(join(dir, 'docker.log'), 'utf8')).toContain(`pull -q ${image}`);
    expect((await planController(d, { orbit_release: '1.1.0' })).hash).toBe(plan.hash);
    await startControllerUpdate(d, plan, 'admin').done;
    const env = readFileSync(join(dir, 'upgrade/upgrade.env'), 'utf8');
    expect(env).toContain(`ORBIT_IMAGE='${image}'`);
    expect(env).toContain(`ORBIT_IMAGE_ID='${ID}'`);
    expect(env).toContain("ORBIT_COMPOSE_FILE='orbit.compose.yaml'");
    expect(readFileSync(join(dir, 'upgrade/orbit.compose.yaml'), 'utf8')).toBe(plan.orbit!.compose);
    // свой скрипт не копируется: только из нового образа
    expect(existsSync(join(dir, 'upgrade/controller-upgrade.sh'))).toBe(false);
    const launch = scripts.at(-1)!;
    expect(launch).toContain(`docker create '${ID}'`);
    expect(launch).toContain('docker cp "$C:/app/server/src/updates/controller-upgrade.sh" /opt/orbit/orbit/data/upgrade/controller-upgrade.sh');
    expect(launch.indexOf('docker cp')).toBeLessThan(launch.indexOf('systemctl start'));
  });
  it('место: 2 ГБ мало для скачивания, но хватает, когда образ уже скачан планом', async () => {
    const d = await ready();
    try {
      freeKb = 2 * 1024 ** 2;
      expect(await code(planController(d, { orbit_release: '1.1.0' }))).toBe('no_space');
      expect(existsSync(join(dir, 'pulled'))).toBe(false);
      freeKb = 4 * 1024 ** 2;
      const { hash } = await planController(d, { orbit_release: '1.1.0' });
      freeKb = 2 * 1024 ** 2;
      expect((await planController(d, { orbit_release: '1.1.0' })).hash).toBe(hash);
    } finally {
      freeKb = 20_000_000;
    }
  });
  it('сбой скачивания: отказ после повторов, ничего не менялось', async () => {
    stubEnv.STUB_PULL_FAIL = '1';
    const d = await ready();
    expect(await code(planController(d, { orbit_release: '1.1.0' }))).toBe('pull_failed');
    expect(readFileSync(join(dir, 'docker.log'), 'utf8').match(/pull -q/g)).toHaveLength(5);
    expect(existsSync(join(dir, 'upgrade'))).toBe(false);
    expect(getSetting(db, 'controller.upgrade_pending')).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM procedures').get()).toMatchObject({ n: 0 });
  });
  it('отказ рендера останавливает план; из вывода берётся только первая строка', async () => {
    stubEnv.STUB_RENDER_FAIL = '1';
    const e = await planController(await ready(), { orbit_release: '1.1.0' }).catch((x: unknown) => x as ControllerRefusal);
    expect(e).toMatchObject({ code: 'render_failed', message: expect.stringContaining('нет в шаблоне') });
    expect((e as ControllerRefusal).message).not.toContain('SECRET_LINE');
  });
  it('понижение, та же версия, неподписанный и пропавший модуль отклоняются до скачивания', async () => {
    const d = await ready({ json: { modules: [{ id: 'ingress-nginx' }] } });
    expect(await code(planController(d, { orbit_release: '0.9.0' }))).toBe('downgrade');
    expect(await code(planController(d, { orbit_release: '1.0.0' }))).toBe('downgrade');
    expect(await code(planController(d, { orbit_release: '1.2.0' }))).toBe('no_release');
    await expect(planController(d, { orbit_release: '1.1.0' })).rejects.toThrow(/remnawave/);
    expect(await code(planController(await ready({ key: alien.privateKey }), { orbit_release: '1.1.0' }))).toBe('no_release');
    expect(terminal).not.toHaveBeenCalled();
  });
  it('маршрут: состояние для консоли и план без compose.yaml', async () => {
    const d = await ready();
    const app = Fastify();
    registerControllerUpdates(app, { ...d, clientFor: () => ({ executeTerminal: terminal, getVersion: async () => ({ version: '2.3.4' }), listServers: async () => [] }) as never });
    app.addHook('preHandler', async (r) => { (r as { session?: object }).session = { jwt: 'j', username: 'admin' }; });
    const state = (await app.inject({ url: '/api/updates/controller' })).json() as { orbit: object };
    expect(state.orbit).toMatchObject({ version: '1.0.0', status: 'update_available', error: null, available: { version: '1.1.0', signed: true, commit: 'abc1234' } });
    const res = await app.inject({ method: 'POST', url: '/api/updates/controller', payload: { orbit_release: '1.1.0' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('compose_diff');
    expect(res.json().plan.orbit.compose).toBeUndefined();
    await app.close();
  });
});
