// Скрипт controller-restore.sh с заглушкой docker в PATH: порядок шагов, сбой на шаге N, проверка вывода km, повтор.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(import.meta.dirname, 'controller-restore.sh');
const posix = (p: string) => p.replaceAll('\\', '/');
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;

// STUB_KILL: подстрока аргументов, при первом вызове с которой скрипт убивается SIGKILL (команда из подоболочки: вместе с ней).
// docker-заглушка: пишет аргументы в $STUB_LOG; STUB_FAIL = подстрока аргументов, при которой команда падает; km печатает $STUB_KM_OUT
const DOCKER = `#!/bin/bash
echo "$*" >>"$STUB_LOG"
if [ -n "\${STUB_KILL:-}" ] && [[ "$*" == *"$STUB_KILL"* ]]; then
  up=$(awk '/^PPid/ { print $2 }' /proc/$PPID/status)
  grep -qa controller-restore.sh /proc/$up/cmdline && kill -9 "$up"
  kill -9 $PPID; exit 1
fi
if [ -n "\${STUB_FAIL2:-}" ] && [ -e "$STUB_LOG.armed" ] && [[ "$*" == *"$STUB_FAIL2"* ]]; then exit 1; fi
if [ -n "\${STUB_FAIL:-}" ] && [[ "$*" == *"$STUB_FAIL"* ]]; then : >"$STUB_LOG.armed"; echo "stub: сбой" >&2; exit 1; fi
case "$*" in
  "volume inspect"*) exit "\${STUB_VOL_EXISTS:-1}" ;;
  *"km database restore"*) cat "$STUB_KM_OUT"; exit "\${STUB_KM_RC:-0}" ;;
  *"ps -aq core"*) echo cid-core ;;
  *"ps -q core periphery"*) echo cid-core ;;
  "inspect"*) echo "running healthy 0" ;;
esac
exit 0
`;

// curl-заглушка: STUB_CURL_FAIL = подстрока адреса, который не отвечает
const CURL = `#!/bin/bash
[ -n "\${STUB_CURL_FAIL:-}" ] && [[ "$*" == *"$STUB_CURL_FAIL"* ]] && exit 7
echo 2.4.0
`;

let dir: string, root: string, work: string, stubs: string;
const put = (p: string, data = 'x') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, data); };

function setup() {
  dir = mkdtempSync(join(tmpdir(), 'orbit-crs-'));
  root = join(dir, 'opt'); work = join(dir, 'opt/orbit/data/restore'); stubs = join(dir, 'stubs');
  const b = join(work, 'backup');
  put(join(b, 'km/t1/Server.gz'));
  put(join(b, 'volumes/komodo.keys/core.key'));
  put(join(b, 'files/komodo.config/compose.env'), 'KOMODO_DATABASE_USERNAME=admin\nKOMODO_DATABASE_PASSWORD=pw\n');
  put(join(b, 'files/komodo.config/secrets/db-password'), 'pw');
  put(join(b, 'files/orbit.data/orbit.db'), 'DB');
  put(join(b, 'files/orbit.secrets/komodo-service.json'), '{}');
  put(join(b, 'files/orbit.secrets/wizard-code'), 'old');
  put(join(b, 'files/orbit.secrets/bootstrap-admin'), 'old');
  put(join(b, 'files/ingress-caddy.ingress/Caddyfile'), 'caddy');
  put(join(b, 'files/monitoring-gatus.monitoring/compose.yaml'), 'gatus');
  put(join(work, 'restore.env'), "KM_IMAGE='km:img'\n");
  put(join(work, 'km-expect.txt'), 'Server\t12\n');
  const ingress = posix(join(root, 'ingress-caddy')), gatus = posix(join(root, 'gatus'));
  put(join(work, 'entries.tsv'), `ingress\t${ingress}\tingress-caddy.ingress\nmonitoring\t${gatus}\tmonitoring-gatus.monitoring\n`);
  // каталоги установщика
  put(join(root, 'komodo/ferretdb.compose.yaml')); put(join(root, 'komodo/compose.env'), 'NEW=1\n'); put(join(root, 'komodo/secrets/db-password'), 'installer-pw');
  put(join(root, 'orbit/compose.yaml')); put(join(root, 'orbit/data/orbit.db'), 'NEWDB'); put(join(root, 'orbit/secrets/wizard-code'), 'c');
  put(join(root, 'ingress/old.txt'));
  put(join(dir, 'km.out'), '2026-12-17T16:47:04Z  INFO [Server]: Restored 12 items\nFinished restoring database\n');
  put(join(stubs, 'docker'), DOCKER);
  chmodSync(join(stubs, 'docker'), 0o755);
  put(join(stubs, 'curl'), CURL);
  chmodSync(join(stubs, 'curl'), 0o755);
}

/** resume: повторный запуск юнитом с тем же result.json; иначе запуск из мастера (launchRestore пишет running). */
function run(env: Record<string, string> = {}, resume = false) {
  if (!resume) put(join(work, 'result.json'), JSON.stringify({ state: 'running', started: 'a', updated: 'a', steps: [], error: null, file: 'f' }));
  const r = spawnSync('bash', [posix(SCRIPT), posix(work)], {
    env: { ...process.env, PATH: `${posix(stubs)}:${process.env.PATH}`, ORBIT_RESTORE_ROOT: posix(root), ORBIT_RESTORE_SHM: posix(dir), WAIT_SECS: '2', STABLE_SECS: '0', STUB_LOG: posix(join(dir, 'docker.log')), STUB_KM_OUT: posix(join(dir, 'km.out')), ...env },
    encoding: 'utf8',
  });
  const result = JSON.parse(readFileSync(join(work, 'result.json'), 'utf8')) as { state: string; error: string | null; steps: { step: string; ok: boolean }[]; warnings: string[]; recovery: string | null };
  const log = existsSync(join(dir, 'docker.log')) ? readFileSync(join(dir, 'docker.log'), 'utf8') : '';
  return { r, result, log };
}
const stepNames = (x: { steps: { step: string }[] }) => x.steps.map((s) => s.step);

// на Windows (Git Bash) один запуск скрипта занимает секунды
(hasBash ? describe : describe.skip)('controller-restore.sh', { timeout: 60_000 }, () => {
  beforeEach(setup);
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('синтаксис bash -n', () => expect(spawnSync('bash', ['-n', posix(SCRIPT)]).status).toBe(0));

  it('успех: девять шагов по порядку, данные возвращены, итог ok', () => {
    const { r, result, log } = run();
    expect(r.status, r.stderr).toBe(0);
    expect(result).toMatchObject({ state: 'ok', error: null });
    expect(stepNames(result)).toEqual(['down', 'env', 'db', 'km', 'keys', 'up', 'orbit', 'ingress', 'gatus']);
    // порядок команд docker
    const order = ['down -v', 'up -d --wait postgres ferretdb', 'km database restore -y', 'create core periphery', 'cp ', 'up -d core periphery', 'stop orbit', 'up -d orbit'].map((s) => log.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(log).toContain('-v ' + posix(join(work, 'backup/km')) + ':/backups:ro');
    expect(log).toContain('KOMODO_CLI_DATABASE_TARGET_ADDRESS=ferretdb:27017'); // цель restore, не KOMODO_DATABASE_*
    expect(log).toContain('orbit-ingress down'); // nginx установщика снят до запуска восстановленного
    expect(log).toContain('-p orbit-ingress-caddy up -d');
    expect(log).toContain('-p orbit-gatus up -d');
    expect(readFileSync(join(root, 'komodo/compose.env'), 'utf8')).toContain('KOMODO_DATABASE_PASSWORD=pw');
    expect(readFileSync(join(root, 'orbit/data/orbit.db'), 'utf8')).toBe('DB');
    expect(existsSync(join(root, 'orbit/secrets/wizard-code'))).toBe(false);
    expect(existsSync(join(root, 'orbit/secrets/bootstrap-admin'))).toBe(false);
    expect(existsSync(join(root, 'orbit/secrets/komodo-service.json'))).toBe(true);
    expect(readFileSync(join(root, 'ingress-caddy/Caddyfile'), 'utf8')).toBe('caddy');
  });

  it.each([
    ['down -v', 'down'], ['--wait', 'db'], ['create core', 'keys'], ['up -d core', 'up'], ['stop orbit', 'orbit'],
  ])('сбой команды «%s»: останавливается на шаге %s, итог failed, Orbit поднимается обратно', (sub, step) => {
    const { r, result, log } = run({ STUB_FAIL: sub });
    expect(r.status).toBe(1);
    expect(result.state).toBe('failed');
    expect(result.steps.at(-1)).toMatchObject({ step, ok: false });
    expect(result.error).toContain(step);
    expect(log.trim().split('\n').at(-1)).toContain('up -d orbit');
    expect(log).not.toContain('orbit-gatus up');
  });

  it('km: код 0, но в выводе ERROR: сбой', () => {
    writeFileSync(join(dir, 'km.out'), 'ERROR [Server]: Failed to get next line: unexpected end of file\nFinished restoring database\n');
    const { result } = run();
    expect(result.state).toBe('failed');
    expect(result.steps.at(-1)).toMatchObject({ step: 'km', ok: false });
    expect(result.error).toContain('ERROR');
    expect(stepNames(result)).not.toContain('keys');
  });

  it.each([
    ['счётчики не совпали с бэкапом при коде 0', 'INFO [Server]: Restored 11 items\nFinished restoring database\n', 'failed', 0],
    ['ни одной строки Restored при ожидаемых счётчиках', 'Finished restoring database\n', 'failed', 0],
    ['цветной вывод, реальный формат', '\x1b[32m2026-12-17T16:47:04Z\x1b[0m  INFO [Server]: Restored 12 items\n', 'ok', 0],
    ['лишняя коллекция с числом > 0, которой нет в бэкапе', 'INFO [Server]: Restored 12 items\nINFO [Tag]: Restored 2 items\n', 'failed', 0],
    ['лишняя коллекция с 0 не мешает', 'INFO [Server]: Restored 12 items\nINFO [Tag]: Restored 0 items\n', 'ok', 0],
    ['неразобранная строка: предупреждение, не сбой', 'INFO [Server]: Restored 12 items\nINFO: Restored 5 items\n', 'ok', 1],
  ])('km, код 0: %s', (_n, out, state, warns) => {
    writeFileSync(join(dir, 'km.out'), out);
    const { result } = run();
    expect(result.state).toBe(state);
    expect(result.warnings).toHaveLength(warns);
  });

  it('коллекция с 0 в бэкапе может отсутствовать в выводе restore', () => {
    writeFileSync(join(work, 'km-expect.txt'), 'Server\t12\nTag\t0\n');
    expect(run().result.state).toBe('ok');
  });

  it('сбой на шаге 1-6: состояние установщика возвращено (down -v, env и secrets установщика, up -d), recovery=installer_restored', () => {
    const { result, log } = run({ STUB_FAIL: 'create core' });
    expect(result).toMatchObject({ state: 'failed', recovery: 'installer_restored' });
    expect(result.error).toContain('можно повторить');
    expect(readFileSync(join(root, 'komodo/compose.env'), 'utf8')).toBe('NEW=1\n');
    expect(readFileSync(join(root, 'komodo/secrets/db-password'), 'utf8')).toBe('installer-pw');
    const lines = log.trim().split('\n');
    const last = lines.filter((l) => l.includes('-p komodo'));
    expect(last.at(-2)).toContain('down -v');
    expect(last.at(-1)).toMatch(/ up -d$/);
  });
  it('повтор после сбоя берёт прежнее состояние установщика, а не архивное', () => {
    run({ STUB_FAIL: 'create core' });
    run({ STUB_FAIL: 'create core' });
    expect(readFileSync(join(root, 'komodo/compose.env'), 'utf8')).toBe('NEW=1\n');
  });
  it('возврат установщика не удался (up -d падает): recovery=installer_broken, текст про install.sh', () => {
    // create core падает, затем и откат: STUB_FAIL общий, поэтому сбой на «up -d» без "core" ловит только откат
    const { result } = run({ STUB_FAIL: 'create core', STUB_FAIL2: 'up -d' });
    expect(result).toMatchObject({ state: 'failed', recovery: 'installer_broken' });
    expect(result.error).toContain('install.sh');
  });
  it('сбой на шаге 7+: возврата нет, recovery пуст', () => {
    const { result } = run({ STUB_FAIL: 'stop orbit' });
    expect(result.recovery).toBeNull();
    expect(readFileSync(join(root, 'komodo/compose.env'), 'utf8')).toContain('KOMODO_DATABASE_PASSWORD=pw');
  });
  it('в архиве нет ingress: nginx установщика остаётся', () => {
    writeFileSync(join(work, 'entries.tsv'), '');
    const { log, result } = run();
    expect(result.state).toBe('ok');
    expect(log).not.toContain('orbit-ingress down');
  });

  it('Core не отвечает на /version: шаг up не пройден, возвращено состояние установщика', () => {
    const { result, log } = run({ STUB_CURL_FAIL: ':9120/version' });
    expect(result).toMatchObject({ state: 'failed', recovery: 'installer_restored' });
    expect(result.steps.at(-1)).toMatchObject({ step: 'up', ok: false });
    expect(log).not.toContain('stop orbit');
    expect(readFileSync(join(root, 'komodo/compose.env'), 'utf8')).toBe('NEW=1\n');
  });
  it('Orbit не отвечает на /api/health: шаг orbit не пройден, итог failed', () => {
    const { result } = run({ STUB_CURL_FAIL: ':8080/api/health' });
    expect(result.state).toBe('failed');
    expect(result.steps.at(-1)).toMatchObject({ step: 'orbit', ok: false });
  });

  it('каталог состояния установщика отдаётся Orbit до метки .saved: после обрыва chown повторяется', () => {
    // скрипт не root в тесте: id и chown подменяются
    put(join(stubs, 'id'), '#!/bin/bash\necho 0\n');
    put(join(stubs, 'chown'), '#!/bin/bash\n[[ "$*" == *installer-state ]] || exit 0\n[ -e "${@: -1}/.saved" ] && echo late >>"$STUB_LOG" || echo early >>"$STUB_LOG"\n');
    chmodSync(join(stubs, 'id'), 0o755);
    chmodSync(join(stubs, 'chown'), 0o755);
    const { log, result } = run();
    expect(result.state).toBe('ok');
    expect(log).toMatch(/^early$/m);
    expect(log).not.toMatch(/^late$/m);
  });

  it('том БД остался после down -v: отказ (восстановление только в пустую БД)', () => {
    const { result, log } = run({ STUB_VOL_EXISTS: '0' });
    expect(result).toMatchObject({ state: 'failed' });
    expect(result.error).toContain('пустую БД');
    expect(log).not.toContain('km database restore');
  });

  it('повтор после сбоя проходит с начала', () => {
    expect(run({ STUB_FAIL: 'up -d core' }).result.state).toBe('failed');
    rmSync(join(dir, 'docker.log'));
    const { result, log } = run();
    expect(result.state).toBe('ok');
    expect(log).toMatch(/^cp /m);
    // повтор: шаги начинаются заново, прежние записи не накапливаются
    expect(stepNames(result)).toHaveLength(9);
  });

  // точки обрыва: до и после замены данных Komodo, внутри Orbit, ingress и Gatus
  it.each(['down -v', '--wait postgres', 'km database restore', 'create core', 'up -d core', 'stop orbit', 'up -d orbit', 'orbit-ingress down', 'orbit-ingress-caddy up', 'orbit-gatus up'])(
    'SIGKILL на «%s»: повторный запуск доводит восстановление до конца', (point) => {
      expect(run({ STUB_KILL: point }).result.state).toBe('running');
      const { r, result, log } = run({}, true);
      expect(r.status, r.stderr).toBe(0);
      expect(result).toMatchObject({ state: 'ok', error: null });
      expect(stepNames(result)).toEqual(['down', 'env', 'db', 'km', 'keys', 'up', 'orbit', 'ingress', 'gatus']);
      // после шага up БД Komodo уже в работе: второй раз не удаляется
      const late = ['stop orbit', 'up -d orbit', 'orbit-ingress down', 'orbit-ingress-caddy up', 'orbit-gatus up'].includes(point);
      expect(log.match(/ down -v/g)).toHaveLength(late ? 1 : 2);
      expect(readFileSync(join(root, 'orbit/data/orbit.db'), 'utf8')).toBe('DB');
      expect(readFileSync(join(root, 'komodo/compose.env'), 'utf8')).toContain('KOMODO_DATABASE_PASSWORD=pw');
    });
  it('SIGKILL на km, при продолжении снова сбой: возвращается состояние установщика, а не архивное', () => {
    run({ STUB_KILL: 'km database restore' });
    const { result } = run({ STUB_FAIL: 'create core' }, true);
    expect(result).toMatchObject({ state: 'failed', recovery: 'installer_restored' });
    expect(readFileSync(join(root, 'komodo/compose.env'), 'utf8')).toBe('NEW=1\n');
  });
  it('обрыв после up и сбой при продолжении: данные Komodo не откатываются; предупреждения km сохраняются', () => {
    writeFileSync(join(dir, 'km.out'), 'INFO [Server]: Restored 12 items\nINFO: Restored 5 items\n');
    run({ STUB_KILL: 'stop orbit' });
    const { result, log } = run({ STUB_FAIL: 'stop orbit' }, true);
    expect(result).toMatchObject({ state: 'failed', recovery: null });
    expect(result.warnings).toHaveLength(1);
    expect(log.match(/ down -v/g)).toHaveLength(1);
  });
  it('запуск после записанного итога ничего не делает', () => {
    run({ STUB_FAIL: 'stop orbit' });
    rmSync(join(dir, 'docker.log'));
    const { r, result, log } = run({}, true);
    expect(r.status).toBe(0);
    expect(result.state).toBe('failed');
    expect(log).toBe('');
  });

  it('пароль БД не попадает в аргументы docker и в итог', () => {
    const { log, result } = run();
    expect(log).not.toContain('pw');
    expect(JSON.stringify(result)).not.toContain('pw');
  });
});
