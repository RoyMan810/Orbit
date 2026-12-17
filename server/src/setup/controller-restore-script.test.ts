// Скрипт controller-restore.sh с заглушкой docker в PATH: порядок шагов, сбой на шаге N, проверка вывода km, повтор.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(import.meta.dirname, 'controller-restore.sh');
const posix = (p: string) => p.replaceAll('\\', '/');
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;

// docker-заглушка: пишет аргументы в $STUB_LOG; STUB_FAIL = подстрока аргументов, при которой команда падает; km печатает $STUB_KM_OUT
const DOCKER = `#!/bin/bash
echo "$*" >>"$STUB_LOG"
if [ -n "\${STUB_FAIL:-}" ] && [[ "$*" == *"$STUB_FAIL"* ]]; then echo "stub: сбой" >&2; exit 1; fi
case "$*" in
  "volume inspect"*) exit "\${STUB_VOL_EXISTS:-1}" ;;
  *"km database restore"*) cat "$STUB_KM_OUT"; exit "\${STUB_KM_RC:-0}" ;;
  *"ps -aq core"*) echo cid-core ;;
esac
exit 0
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
  put(join(b, 'files/ingress-caddy.ingress/Caddyfile'), 'caddy');
  put(join(b, 'files/monitoring-gatus.monitoring/compose.yaml'), 'gatus');
  put(join(work, 'restore.env'), "KM_IMAGE='km:img'\nHAS_KEYS=1\n");
  put(join(work, 'km-expect.txt'), '12 [Server]\n');
  const ingress = posix(join(root, 'ingress-caddy')), gatus = posix(join(root, 'gatus'));
  put(join(work, 'entries.tsv'), `ingress\t${ingress}\tingress-caddy.ingress\nmonitoring\t${gatus}\tmonitoring-gatus.monitoring\n`);
  // каталоги установщика
  put(join(root, 'komodo/ferretdb.compose.yaml')); put(join(root, 'komodo/compose.env'), 'NEW=1\n');
  put(join(root, 'orbit/compose.yaml')); put(join(root, 'orbit/data/orbit.db'), 'NEWDB'); put(join(root, 'orbit/secrets/wizard-code'), 'c');
  put(join(root, 'ingress/old.txt'));
  put(join(dir, 'km.out'), 'INFO Restored 12 items [Server]\nFinished restoring database\n');
  put(join(stubs, 'docker'), DOCKER);
  chmodSync(join(stubs, 'docker'), 0o755);
}

function run(env: Record<string, string> = {}) {
  const r = spawnSync('bash', [posix(SCRIPT), posix(work)], {
    env: { ...process.env, PATH: `${posix(stubs)}:${process.env.PATH}`, ORBIT_RESTORE_ROOT: posix(root), ORBIT_RESTORE_SHM: posix(dir), STUB_LOG: posix(join(dir, 'docker.log')), STUB_KM_OUT: posix(join(dir, 'km.out')), ...env },
    encoding: 'utf8',
  });
  const result = JSON.parse(readFileSync(join(work, 'result.json'), 'utf8')) as { state: string; error: string | null; steps: { step: string; ok: boolean }[] };
  const log = existsSync(join(dir, 'docker.log')) ? readFileSync(join(dir, 'docker.log'), 'utf8') : '';
  return { r, result, log };
}
const stepNames = (x: { steps: { step: string }[] }) => x.steps.map((s) => s.step);

// на Windows (Git Bash) один запуск скрипта занимает секунды
(hasBash ? describe : describe.skip)('controller-restore.sh', { timeout: 60_000 }, () => {
  beforeEach(setup);
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('синтаксис bash -n', () => expect(spawnSync('bash', ['-n', posix(SCRIPT)]).status).toBe(0));

  it('успех: девять шагов по порядку S4, данные возвращены, итог ok', () => {
    const { r, result, log } = run();
    expect(r.status, r.stderr).toBe(0);
    expect(result).toMatchObject({ state: 'ok', error: null });
    expect(stepNames(result)).toEqual(['down', 'env', 'db', 'km', 'keys', 'up', 'orbit', 'ingress', 'gatus']);
    // порядок команд docker
    const order = ['down -v', 'up -d --wait postgres ferretdb', 'km database restore -y', 'create core periphery', 'cp ', 'up -d core periphery', 'stop orbit', 'up -d orbit'].map((s) => log.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(log).toContain('-v ' + posix(join(work, 'backup/km')) + ':/backups:ro');
    expect(log).toContain('orbit-ingress down'); // nginx установщика снят до запуска восстановленного
    expect(log).toContain('-p orbit-ingress-caddy up -d');
    expect(log).toContain('-p orbit-gatus up -d');
    expect(readFileSync(join(root, 'komodo/compose.env'), 'utf8')).toContain('KOMODO_DATABASE_PASSWORD=pw');
    expect(readFileSync(join(root, 'orbit/data/orbit.db'), 'utf8')).toBe('DB');
    expect(existsSync(join(root, 'orbit/secrets/wizard-code'))).toBe(false);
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
    ['счётчики не совпали с бэкапом при коде 0', 'Restored 11 items [Server]\nFinished restoring database\n', 'failed'],
    ['ни одной строки Restored при ожидаемых счётчиках', 'Finished restoring database\n', 'failed'],
    ['счётчики совпали при цветном выводе', '\x1b[32mRestored 12 items\x1b[0m [Server]\n', 'ok'],
  ])('km, код 0: %s', (_n, out, state) => {
    writeFileSync(join(dir, 'km.out'), out);
    expect(run().result.state).toBe(state);
  });

  it('том БД остался после down -v: отказ (восстановление только в пустую БД)', () => {
    const { result, log } = run({ STUB_VOL_EXISTS: '0' });
    expect(result).toMatchObject({ state: 'failed' });
    expect(result.error).toContain('пустую БД');
    expect(log).not.toContain('km database restore');
  });

  it('без keys: ключи не копируются; повтор после сбоя проходит с начала', () => {
    writeFileSync(join(work, 'restore.env'), "KM_IMAGE='km:img'\nHAS_KEYS=0\n");
    expect(run({ STUB_FAIL: 'up -d core' }).result.state).toBe('failed');
    rmSync(join(dir, 'docker.log'));
    const { result, log } = run();
    expect(result.state).toBe('ok');
    expect(log).not.toContain('docker cp');
    expect(log).not.toMatch(/^cp /m);
    // повтор: шаги начинаются заново, прежние записи не накапливаются
    expect(stepNames(result)).toHaveLength(9);
  });

  it('пароль БД не попадает в аргументы docker и в итог', () => {
    const { log, result } = run();
    expect(log).not.toContain('pw');
    expect(JSON.stringify(result)).not.toContain('pw');
  });
});
