// Скрипт controller-upgrade.sh с заглушками docker, curl и sleep в PATH: порядок шагов, откат только шага со сбоем, дамп km, повтор.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(import.meta.dirname, 'controller-upgrade.sh');
const posix = (p: string) => p.replaceAll('\\', '/');
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;

const CORE_OLD = 'ghcr.io/moghtech/komodo-core:2.3.4@sha256:old';
const PERI_OLD = 'ghcr.io/moghtech/komodo-periphery:2.3.4@sha256:old';
const CORE_NEW = 'ghcr.io/moghtech/komodo-core:2.3.5@sha256:new';
const PERI_NEW = 'ghcr.io/moghtech/komodo-periphery:2.3.5@sha256:new';
const ORBIT_NEW = 'orbit:new';

// STUB_FAIL: подстрока аргументов, при которой docker падает. STUB_CORE_BAD: Core с новым compose не отвечает; STUB_CORE_BAD_ALWAYS: пока не было km restore.
// STUB_KILL: подстрока аргументов, при STUB_KILL_N-м вызове с которой скрипт убивается SIGKILL. Новый Orbit при старте «мигрирует» базу.
const DOCKER = `#!/bin/bash
echo "$*" >>"$STUB_LOG"
if [[ "$*" == *"up -d orbit"* ]] && grep -q 'image: orbit:new' "$STUB_OC"; then echo NEWDB >"$STUB_DB"; fi
if [ -n "\${STUB_KILL:-}" ] && [[ "$*" == *"$STUB_KILL"* ]] && [ "$(grep -cF -- "$STUB_KILL" "$STUB_LOG")" = "\${STUB_KILL_N:-1}" ]; then kill -9 $PPID; exit 1; fi
if [ -n "\${STUB_FAIL:-}" ] && [[ "$*" == *"$STUB_FAIL"* ]]; then exit 1; fi
case "$*" in
  *"km database backup"*) echo x >"$STUB_DUMP/t1.gz"; [ "\${STUB_BIG_ERROR:-0}" != 1 ] || { echo "ERROR boom"; yes "$(printf '%0100d' 0)" | head -n 4000; }; [ "\${STUB_NO_COUNTS:-0}" = 1 ] || { echo "2026-12-18T10:00:00Z  INFO [Server]: Backed up 6 items"; echo "2026-12-18T10:00:00Z  INFO [Stack]: Backed up 3 items"; } ;;
  *"km database restore"*) [[ "$*" == *KOMODO_CLI_DATABASE_TARGET_ADDRESS=ferretdb:27017* ]] || { echo "ERROR: localhost:27017"; exit 0; }; echo "2026-12-18T10:00:01Z  INFO [Server]: Restored 6 items"; echo "2026-12-18T10:00:01Z  INFO [Stack]: Restored \${STUB_RESTORE_STACK:-3} items" ;;
  *"ps -q"*|*"ps -aq"*) echo cid1; echo cid2 ;;
  "cp cid1:/config/keys/."*) [ "\${STUB_NO_KEYS:-0}" = 1 ] || echo OLDKEY >"\${@: -1}/core.key" ;;
  "cp "*":/config/keys") cat "\${2%.}core.key" >"$STUB_KEYS" ;;
  *"{{.Image}}"*) echo "\${STUB_OLD_ID:-}" ;;
  "inspect"*) echo "running \${STUB_HEALTH:-healthy} 0" ;;
  "image inspect"*) echo "$STUB_IMG_ID" ;;
esac
exit 0
`;
const CURL = `#!/bin/bash
case "$*" in
  *9120/version*)
    if { [ "\${STUB_CORE_BAD:-0}" = 1 ] && grep -qE 'komodo-core:(2.3.5|2.4.0)' "$STUB_KC"; } || { [ "\${STUB_CORE_BAD_ALWAYS:-0}" = 1 ] && ! grep -q 'database restore' "$STUB_LOG"; }; then exit 22; fi
    # STUB_CORE_WRONG: Core отвечает не той версией, что в compose
    if [ -n "\${STUB_CORE_WRONG:-}" ]; then echo "$STUB_CORE_WRONG"; elif grep -qE 'komodo-core:(2.3.5|2.4.0)' "$STUB_KC"; then sed -n 's/.*komodo-core:\\([0-9.]*\\)@.*/\\1/p' "$STUB_KC"; else echo 2.3.4; fi ;;
  *8080*)
    if [ "\${STUB_ORBIT_BAD:-0}" = 1 ] && grep -q 'image: orbit:new' "$STUB_OC"; then exit 22; fi ;;
esac
exit 0
`;

let dir: string, root: string, work: string, stubs: string;
const put = (p: string, data = 'x') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, data); };
const KC = () => join(root, 'komodo/ferretdb.compose.yaml');
const OC = () => join(root, 'orbit/compose.yaml');

function setup() {
  dir = mkdtempSync(join(tmpdir(), 'orbit-cup-'));
  root = join(dir, 'opt'); work = join(dir, 'work'); stubs = join(dir, 'stubs');
  put(KC(), `services:\n  core:\n    image: ${CORE_OLD}\n  periphery:\n    image: ${PERI_OLD}\n  postgres:\n    image: pg@sha256:1\n`);
  put(join(root, 'komodo/compose.env'), 'KOMODO_DATABASE_USERNAME=a\nKOMODO_DATABASE_PASSWORD=b\n');
  put(OC(), 'services:\n  orbit:\n    image: orbit:old\n    environment:\n      ORBIT_IMAGE: orbit:old\n      X: "1"\n');
  put(join(root, 'orbit/data/orbit.db'), 'OLDDB');
  put(join(work, 'upgrade.env'), `DO_KOMODO=1\nCORE_VERSION='2.3.5'\nFROM_VERSION='2.3.4'\nCORE_IMAGE='${CORE_NEW}'\nPERIPHERY_IMAGE='${PERI_NEW}'\nKM_IMAGE='km:img'\nDO_ORBIT=1\nORBIT_IMAGE='${ORBIT_NEW}'\nORBIT_IMAGE_ID='sha256:id1'\n`);
  put(join(stubs, 'docker'), DOCKER); put(join(stubs, 'curl'), CURL); put(join(stubs, 'sleep'), '#!/bin/bash\nexit 0\n');
  for (const f of ['docker', 'curl', 'sleep']) chmodSync(join(stubs, f), 0o755);
}

/** Новый запуск; resume: тот же каталог после обрыва, как его перезапускает systemd. */
function run(env: Record<string, string> = {}, resume = false) {
  if (!resume) rmSync(join(work, 'started'), { force: true });
  const r = spawnSync('bash', [posix(SCRIPT), posix(work)], {
    env: {
      ...process.env, PATH: `${posix(stubs)}:${process.env.PATH}`, ORBIT_UPGRADE_ROOT: posix(root), ORBIT_UPGRADE_SHM: posix(dir), ORBIT_UPGRADE_PERIPHERY: posix(join(dir, 'periphery')), WAIT_SECS: '4', STABLE_SECS: '0',
      STUB_LOG: posix(join(dir, 'docker.log')), STUB_DUMP: posix(join(root, 'upgrade-tmp/km-dump')), STUB_IMG_ID: 'sha256:id1', STUB_KC: posix(KC()), STUB_KEYS: posix(join(dir, 'keys-volume')), STUB_OC: posix(OC()), STUB_DB: posix(join(root, 'orbit/data/orbit.db')), ...env,
    },
    encoding: 'utf8',
  });
  const result = JSON.parse(readFileSync(join(work, 'result.json'), 'utf8')) as { state: string; error: string | null; steps: { step: string; ok: boolean; rolled_back?: boolean; note?: string }[] };
  const log = existsSync(join(dir, 'docker.log')) ? readFileSync(join(dir, 'docker.log'), 'utf8') : '';
  return { r, result, log };
}
const names = (x: { steps: { step: string }[] }) => x.steps.map((s) => s.step);

(hasBash ? describe : describe.skip)('controller-upgrade.sh', { timeout: 60_000 }, () => {
  beforeEach(setup);
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('синтаксис bash -n', () => expect(spawnSync('bash', ['-n', posix(SCRIPT)]).status).toBe(0));

  it('успех: dump, komodo, orbit; compose новые, прежние остаются рядом, дамп удалён', () => {
    const { r, result, log } = run();
    expect(r.status, r.stderr).toBe(0);
    expect(result).toMatchObject({ state: 'ok', error: null });
    expect(names(result)).toEqual(['dump', 'komodo', 'orbit']);
    const kc = readFileSync(KC(), 'utf8');
    expect(kc).toContain(`image: ${CORE_NEW}`);
    expect(kc).toContain(`image: ${PERI_NEW}`);
    expect(kc).toContain('image: pg@sha256:1'); // БД не обновляется
    expect(readFileSync(`${KC()}.prev`, 'utf8')).toContain(CORE_OLD);
    expect(readFileSync(OC(), 'utf8')).toContain('image: orbit:new');
    expect(existsSync(join(root, 'upgrade-tmp/km-dump'))).toBe(false);
    expect(existsSync(join(root, 'upgrade-tmp/orbit-db-pre'))).toBe(false);
    const order = ['km database backup', 'pull core periphery', 'up -d core periphery', 'stop orbit', 'up -d orbit'].map((s) => log.indexOf(s));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(order.every((i) => i >= 0)).toBe(true);
  });

  it('тег работающего образа начинается с нового (1.0.0-rc1 и 1.0.0): шаг orbit выполняется', () => {
    put(OC(), readFileSync(OC(), 'utf8').replaceAll('orbit:old', 'orbit:new-rc1'));
    const { result, log } = run();
    expect(result.steps.at(-1)).toMatchObject({ step: 'orbit', ok: true });
    expect(log).toContain('up -d orbit');
    expect(readFileSync(OC(), 'utf8')).toMatch(/image: orbit:new$/m);
  });

  it('снимки прошлого прерванного запуска удаляются, в каталоге Orbit их нет', () => {
    put(join(root, 'upgrade-tmp/km-dump/stale.gz'));
    expect(run().result.state).toBe('ok');
    expect(existsSync(join(root, 'upgrade-tmp'))).toBe(false);
    expect(existsSync(join(work, 'km-dump'))).toBe(false);
  });

  it.each(['km database backup', 'pull core', 'up -d core', 'stop orbit', 'up -d orbit'])('SIGKILL на «%s»: продолжение доводит обновление до конца, Orbit запущен', (point) => {
    const killed = run({ STUB_KILL: point });
    expect(killed.result.state).toBe('running');
    const { r, result, log } = run({}, true);
    expect(r.status, r.stderr).toBe(0);
    expect(result.state).toBe('ok');
    expect(names(result)).toEqual(['dump', 'komodo', 'orbit']);
    expect(log.lastIndexOf('up -d orbit')).toBeGreaterThan(log.lastIndexOf('stop orbit'));
    expect(existsSync(join(root, 'upgrade-tmp'))).toBe(false);
  });

  it('SIGKILL после замены образа Orbit, новый Orbit нездоров: продолжение возвращает базу до миграции', () => {
    run({ STUB_KILL: 'up -d orbit' });
    expect(readFileSync(join(root, 'orbit/data/orbit.db'), 'utf8')).toBe('NEWDB\n');
    const { result } = run({ STUB_ORBIT_BAD: '1' }, true);
    expect(result.steps.at(-1)).toMatchObject({ step: 'orbit', ok: false, rolled_back: true });
    expect(readFileSync(OC(), 'utf8')).toContain('image: orbit:old');
    expect(readFileSync(join(root, 'orbit/data/orbit.db'), 'utf8')).toBe('OLDDB');
  });

  it('SIGKILL посреди отката Orbit: откат повторяется, обновление заново не начинается', () => {
    run({ STUB_ORBIT_BAD: '1', STUB_KILL: 'up -d orbit', STUB_KILL_N: '2' });
    put(join(root, 'orbit/data/orbit.db'), 'PART'); // недокопированная база
    const { result } = run({}, true);
    expect(result.steps.at(-1)).toMatchObject({ step: 'orbit', ok: false, rolled_back: true });
    expect(readFileSync(OC(), 'utf8')).toContain('image: orbit:old');
    expect(readFileSync(join(root, 'orbit/data/orbit.db'), 'utf8')).toBe('OLDDB');
  });

  it('SIGKILL посреди восстановления БД Komodo: Core на недовосстановленной БД не принимается, дамп восстанавливается снова', () => {
    run({ STUB_CORE_BAD: '1', STUB_CORE_BAD_ALWAYS: '1', STUB_KILL: 'km database restore' });
    const { result, log } = run({}, true); // Core теперь отвечает
    expect(result.error).toContain('восстановлена из дампа');
    expect(log.match(/km database restore/g)).toHaveLength(2);
    expect(log.match(/km database backup/g)).toHaveLength(1);
    expect(readFileSync(KC(), 'utf8')).toContain(CORE_OLD);
  });

  it('перезапуск после записанного итога ничего не делает', () => {
    run({ STUB_ORBIT_BAD: '1' });
    rmSync(join(dir, 'docker.log'));
    const { r, result, log } = run({}, true);
    expect(r.status).toBe(0);
    expect(result.state).toBe('failed');
    expect(log).toBe('');
  });

  it('cp снимка базы Orbit упал: отказ до смены образа, живая база и compose на месте', () => {
    rmSync(join(root, 'orbit/data/orbit.db'));
    const { result, log } = run();
    expect(result.steps.at(-1)).toMatchObject({ step: 'orbit', ok: false });
    expect(readFileSync(OC(), 'utf8')).toContain('orbit:old');
    expect(log).toContain('up -d orbit'); // прежний Orbit снова запущен
    expect(existsSync(join(root, 'upgrade-tmp/orbit-db-pre'))).toBe(false);
  });

  it('обрыв между заменой compose и up: повтор выполняет up -d и проверку', () => {
    writeFileSync(KC(), readFileSync(KC(), 'utf8').replace(CORE_OLD, CORE_NEW).replace(PERI_OLD, PERI_NEW));
    const { result, log } = run();
    expect(result.state).toBe('ok');
    expect(log).toContain('up -d core periphery');
    expect(log).not.toContain('pull');
  });

  it('Core отвечает неожиданной версией: новая версия не прошла проверку, откат', () => {
    const { result } = run({ STUB_CORE_WRONG: '2.3.9' });
    expect(result.state).toBe('failed');
  });

  it('ORBIT_IMAGE окружения Orbit меняется вместе с image', () => {
    run();
    const oc = readFileSync(OC(), 'utf8');
    expect(oc).toContain('ORBIT_IMAGE: orbit:new');
    expect(oc).not.toContain('orbit:old');
  });

  it('в compose старой установки строки ORBIT_IMAGE нет: добавляется под environment', () => {
    put(OC(), 'services:\n  orbit:\n    image: orbit:old\n    environment:\n      X: "1"\n');
    run();
    expect(readFileSync(OC(), 'utf8')).toContain('environment:\n      ORBIT_IMAGE: orbit:new\n      X: "1"');
  });

  it('повтор после успеха безопасен: дамп и pull не выполняются, шаги «уже обновлено»', () => {
    run();
    rmSync(join(dir, 'docker.log'));
    const { r, result, log } = run();
    expect(r.status, r.stderr).toBe(0);
    expect(result.state).toBe('ok');
    expect(result.steps.map((s) => s.note)).toEqual(['уже обновлено', 'уже обновлено']);
    expect(log).not.toContain('km database backup');
    expect(log).not.toContain('pull');
  });

  it('Core не поднялся, прежний поднялся: compose Core возвращён, БД не трогается, Orbit не обновляется', () => {
    const { r, result, log } = run({ STUB_CORE_BAD: '1' });
    expect(r.status).toBe(1);
    expect(result.state).toBe('failed');
    expect(result.steps.at(-1)).toMatchObject({ step: 'komodo', ok: false, rolled_back: true });
    expect(names(result)).not.toContain('orbit');
    expect(readFileSync(KC(), 'utf8')).toContain(CORE_OLD);
    expect(log).not.toContain('database restore');
    expect(log).not.toContain('volume rm'); // прежний Core здоров: тома БД не трогаются
    expect(readFileSync(OC(), 'utf8')).toContain('orbit:old');
  });

  it('прежний Core тоже не поднялся: дамп km и прежние ключи восстанавливаются', () => {
    const { result, log } = run({ STUB_CORE_BAD: '1', STUB_CORE_BAD_ALWAYS: '1' });
    expect(result.state).toBe('failed');
    expect(result.steps.at(-1)).toMatchObject({ step: 'komodo', rolled_back: true });
    expect(result.error).toContain('восстановлена из дампа');
    expect(log).toContain('volume rm -f komodo_postgres-data komodo_ferretdb-state');
    expect(readFileSync(join(dir, 'keys-volume'), 'utf8')).toBe('OLDKEY\n'); // прежние ключи возвращены в том
    expect(log).toContain('km database restore');
  });

  describe('новая minor (2.3.4 -> 2.4.0)', () => {
    beforeEach(() => writeFileSync(join(work, 'upgrade.env'), readFileSync(join(work, 'upgrade.env'), 'utf8').replaceAll('2.3.5', '2.4.0')));

    const kept = () => readdirSync(root).filter((n) => n.startsWith('komodo-dump-'));
    it('прежний Core здоров, но БД уже изменена: всегда восстанавливаются дамп и ключи', () => {
      put(join(dir, 'periphery/keys/core.pq'));
      const { result, log } = run({ STUB_CORE_BAD: '1' });
      expect(result.steps.at(-1)).toMatchObject({ step: 'komodo', ok: false, rolled_back: true });
      expect(result.error).toContain('восстановлена из дампа');
      const order = ['volume rm', 'km database restore', ':/config/keys\n', 'up -d core periphery\n'].map((s) => log.lastIndexOf(s));
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(readFileSync(KC(), 'utf8')).toContain(CORE_OLD);
      expect(existsSync(join(root, 'upgrade-tmp'))).toBe(false);
      expect(existsSync(join(dir, 'periphery/keys/core.pq'))).toBe(false); // иначе агент отверг бы Core при повторном обновлении
      expect(kept()).toEqual([]);
    });
    it.each([['тома БД не удалились', { STUB_FAIL: 'volume rm' }], ['дамп не сошёлся', { STUB_RESTORE_STACK: '2' }], ['ключи не записались', { STUB_FAIL: 'create core' }]])('%s: откат не удался, дамп и ключи сохранены, путь в итоге', (_n, env) => {
      const { result, log } = run({ STUB_CORE_BAD: '1', ...env });
      expect(result.steps.at(-1)).toMatchObject({ step: 'komodo', ok: false, rolled_back: false });
      const [name] = kept();
      expect(result.error).toContain(name);
      expect(existsSync(join(root, name, 'km-dump/t1.gz'))).toBe(true);
      expect(existsSync(join(root, name, 'km-keys/core.key'))).toBe(true);
      if (_n.startsWith('тома')) expect(log).not.toContain('database restore');
    });
    it('метки каталога для дампа нет: тома БД не удаляются', () => {
      run({ STUB_CORE_BAD: '1', STUB_KILL: 'down' });
      rmSync(join(root, 'upgrade-tmp/keep'));
      rmSync(join(dir, 'docker.log'));
      const { result, log } = run({ STUB_CORE_BAD: '1' }, true);
      expect(result.steps.at(-1)).toMatchObject({ step: 'komodo', ok: false, rolled_back: false });
      expect(log).not.toContain('volume rm');
    });
    it('откат оборвался, следующее обновление запущено заново: прежний дамп сохраняется', () => {
      run({ STUB_CORE_BAD: '1', STUB_KILL: 'km database restore' });
      run();
      expect(existsSync(join(root, kept()[0], 'km-dump/t1.gz'))).toBe(true);
    });
    it('агент контроллера не принят новым Core (unhealthy): это не успех', () => {
      expect(run({ STUB_HEALTH: 'unhealthy' }).result.state).toBe('failed');
    });
    it.each([['STUB_NO_COUNTS', 'счётчиков'], ['STUB_NO_KEYS', 'ключи Komodo']])('%s: откатить было бы нечем, обновление не начинается', (stub, text) => {
      const { result, log } = run({ [stub]: '1' });
      expect(result.steps.at(-1)).toMatchObject({ step: 'dump', ok: false });
      expect(result.error).toContain(text);
      expect(log).not.toContain('pull');
    });
    it('успех', () => {
      expect(run().result.state).toBe('ok');
      expect(existsSync(join(root, 'upgrade-tmp'))).toBe(false);
    });
  });

  it('прежний Core не здоров, а дампа со счётчиками нет: ничего не удаляется, итог «ручное восстановление»', () => {
    const { result, log } = run({ STUB_CORE_BAD: '1', STUB_CORE_BAD_ALWAYS: '1', STUB_NO_COUNTS: '1' });
    expect(result.steps.at(-1)).toMatchObject({ step: 'komodo', ok: false, rolled_back: false });
    expect(result.error).toContain('ручное восстановление');
    expect(log).not.toContain('volume rm');
    expect(log).not.toContain('database restore');
  });

  it('restore: Restored не совпал с Backed up: провал, rolled_back=false', () => {
    const { result } = run({ STUB_CORE_BAD: '1', STUB_CORE_BAD_ALWAYS: '1', STUB_RESTORE_STACK: '2' });
    expect(result.steps.at(-1)).toMatchObject({ step: 'komodo', ok: false, rolled_back: false });
    expect(result.error).toContain('откат не удался');
  });

  it('сбой Orbit откатывает только Orbit: Komodo остаётся новым, база и compose Orbit возвращены', () => {
    const { r, result } = run({ STUB_ORBIT_BAD: '1' });
    expect(r.status).toBe(1);
    expect(names(result)).toEqual(['dump', 'komodo', 'orbit']);
    expect(result.steps.at(-1)).toMatchObject({ step: 'orbit', ok: false, rolled_back: true });
    expect(result.steps[1]).toMatchObject({ step: 'komodo', ok: true });
    expect(readFileSync(KC(), 'utf8')).toContain(CORE_NEW);
    expect(readFileSync(OC(), 'utf8')).toContain('orbit:old');
    expect(readFileSync(join(root, 'orbit/data/orbit.db'), 'utf8')).toBe('OLDDB');
  });

  it('ERROR в начале большого лога km (400 КБ) не теряется: отказ на шаге dump', () => {
    const { result, log } = run({ STUB_BIG_ERROR: '1' });
    expect(result.state).toBe('failed');
    expect(result.steps.at(-1)).toMatchObject({ step: 'dump', ok: false });
    expect(log).not.toContain('pull');
  });

  it('pull не удался: прежний compose возвращён до остановки контейнеров', () => {
    const { result, log } = run({ STUB_FAIL: ' pull ' });
    expect(result.steps.at(-1)).toMatchObject({ step: 'komodo', ok: false, rolled_back: true });
    expect(readFileSync(KC(), 'utf8')).toContain(CORE_OLD);
    expect(log).not.toContain('up -d core');
  });

  it('образ Orbit с другим ID: отказ до любых изменений Orbit', () => {
    const { result } = run({ STUB_IMG_ID: 'sha256:other' });
    expect(result.steps.at(-1)).toMatchObject({ step: 'orbit', ok: false });
    expect(readFileSync(OC(), 'utf8')).toContain('orbit:old');
  });
});

(hasBash ? describe : describe.skip)('controller-upgrade.sh: compose нового образа (ORBIT_COMPOSE_FILE)', { timeout: 60_000 }, () => {
  const NEW = 'services:\n  orbit:\n    image: orbit:new\n    restart: unless-stopped\n    environment:\n      ORBIT_IMAGE: orbit:new\n';
  let old: string;
  beforeEach(() => {
    setup();
    old = readFileSync(OC(), 'utf8');
    put(join(work, 'orbit.compose.yaml'), NEW);
    writeFileSync(join(work, 'upgrade.env'), `DO_KOMODO=0\nDO_ORBIT=1\nORBIT_IMAGE='orbit:new'\nORBIT_IMAGE_ID='sha256:id1'\nORBIT_COMPOSE_FILE='orbit.compose.yaml'\n`);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('compose берётся из файла целиком', () => {
    expect(run().result.state).toBe('ok');
    expect(readFileSync(OC(), 'utf8')).toBe(NEW);
  });
  it('обрыв на запуске нового Orbit и продолжение', () => {
    run({ STUB_KILL: 'up -d orbit' });
    expect(run({}, true).result.state).toBe('ok');
    expect(readFileSync(OC(), 'utf8')).toBe(NEW);
  });
  it('откат возвращает прежний compose целиком и базу', () => {
    expect(run({ STUB_ORBIT_BAD: '1' }).result.steps.at(-1)).toMatchObject({ step: 'orbit', ok: false, rolled_back: true });
    expect(readFileSync(OC(), 'utf8')).toBe(old);
    expect(readFileSync(join(root, 'orbit/data/orbit.db'), 'utf8')).toBe('OLDDB');
  });
  it('откат на полном диске: снимок не скопировался, живая база цела и текст об этом честный', () => {
    put(join(stubs, 'cp'), '#!/bin/bash\n[[ "$*" != *orbit-db-back* ]] || { echo "No space left on device" >&2; exit 1; }\nexec /usr/bin/cp "$@"\n');
    chmodSync(join(stubs, 'cp'), 0o755);
    const { result } = run({ STUB_ORBIT_BAD: '1' });
    expect(result.steps.at(-1)).toMatchObject({ step: 'orbit', ok: false, rolled_back: false });
    expect(result.error).toContain('живая база не тронута');
    expect(readFileSync(join(root, 'orbit/data/orbit.db'), 'utf8')).toBe('NEWDB\n');
    expect(existsSync(join(root, 'orbit/data/orbit-db-back'))).toBe(false);
  });
  it('тег прежнего образа не вернулся: Orbit под чужим образом не запускается', () => {
    const { result, log } = run({ STUB_ORBIT_BAD: '1', STUB_OLD_ID: 'sha256:old-running', STUB_FAIL: 'tag sha256:old-running' });
    expect(result.steps.at(-1)).toMatchObject({ step: 'orbit', ok: false, rolled_back: false });
    expect(log.match(/up -d orbit/g)).toHaveLength(1);
  });
  it('итог не записался: прежний result.json не затирается пустым', () => {
    put(join(stubs, 'chmod'), '#!/bin/bash\n[[ "$*" != *result.json.tmp* || ! -e "${STUB_OC}.prev" ]] || exit 1\nexec /usr/bin/chmod "$@"\n');
    chmodSync(join(stubs, 'chmod'), 0o755);
    expect(run().result.state).toBe('running');
    expect(existsSync(join(work, 'result.json.tmp'))).toBe(false);
  });
  it('тег перевешен после обрыва: чужой образ не запускается, откат', () => {
    run({ STUB_KILL: 'up -d orbit' });
    const { result } = run({ STUB_IMG_ID: 'sha256:other' }, true);
    expect(result.steps.at(-1)).toMatchObject({ step: 'orbit', ok: false, rolled_back: true });
    expect(readFileSync(OC(), 'utf8')).toBe(old);
  });
  it('тег прежнего образа перевешен: откат возвращает его на ID работавшего Orbit', () => {
    const { log } = run({ STUB_ORBIT_BAD: '1', STUB_OLD_ID: 'sha256:old-running' });
    expect(log).toContain('tag sha256:old-running orbit:old');
  });
  it('файла нет или в нём другой образ: Orbit не останавливается', () => {
    put(join(work, 'orbit.compose.yaml'), NEW.replaceAll('orbit:new', 'orbit:else'));
    const { result, log } = run();
    expect(result.steps.at(-1)).toMatchObject({ step: 'orbit', ok: false });
    expect(log).not.toContain('stop orbit');
    expect(readFileSync(OC(), 'utf8')).toBe(old);
  });
});
