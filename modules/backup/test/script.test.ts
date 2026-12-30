import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const script = resolve(import.meta.dirname, '../orbit-backup.sh');
const have = (cmd: string) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;
const skipReason = !have('sh') ? 'нет sh' : !have('jq') ? 'нет jq (в образе он есть)' : !have('split') || !have('sha256sum') ? 'нет coreutils' : '';

// psql при восстановлении: SQL со stdin в restore.sql, «restored» только если до него дошёл commit
const psqlStub = `case "$*" in *'psql -X'*) cat > "$STUB_DIR/restore.sql"; grep -q 'commit;$' "$STUB_DIR/restore.sql" && echo restored;; esac`;
// Заглушки внешних программ образа: docker, backup (offen), curl, sleep
const stubs: Record<string, string> = {
  docker: `echo "$*" >> "$STUB_DIR/docker.log"; case "$1" in exec) case "$*" in *pg_dump*) echo "dump-$2";; *pg_restore*) cat;; esac;; esac; ${psqlStub}; exit 0`,
  backup: `head -c "\${STUB_BYTES:-100}" /dev/zero > "$ORBIT_ARCHIVE_DIR/$BACKUP_FILENAME.age"`,
  // age -d -i <ключ> <файл>: «расшифровка» = содержимое файла как есть (в тестах копия лежит как обычный tar.gz)
  age: `cat "$4"`,
  sleep: `echo "$1" >> "$STUB_DIR/sleep.log"`,
  // ответ из очереди curl.codes ("код|тело"); токен в URL приходит через -K - со stdin
  // как настоящий curl: код в stdout только с -w, с -f при коде >= 400 выход 22
  curl: `cat > "$STUB_DIR/curl.stdin"; echo "$*" | tr '\\n' ' ' >> "$STUB_DIR/curl.log"; echo >> "$STUB_DIR/curl.log"
line=$(head -n 1 "$STUB_DIR/curl.codes"); sed -i 1d "$STUB_DIR/curl.codes"
out=; w=; f=; while [ $# -gt 0 ]; do case "$1" in -o) out=$2;; -w) w=1;; -f*) f=1;; esac; shift; done
code=\${line%%|*}; echo "\${line#*|}" > "$out"; [ -n "$w" ] && printf %s "$code"
[ -n "$f" ] && [ "$code" -ge 400 ] && exit 22; exit 0`,
};

let dir: string, archive: string, bdir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-bk-'));
  archive = join(dir, 'archive');
  bdir = join(dir, 'backup');
  mkdirSync(archive);
  mkdirSync(join(dir, 'bin'));
  for (const [n, body] of Object.entries(stubs)) {
    writeFileSync(join(dir, 'bin', n), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, 'bin', n), 0o755);
  }
});

function run(job: object, env: Record<string, string> = {}, codes: string[] = []) {
  writeFileSync(join(dir, 'curl.codes'), codes.map((c) => `${c}\n`).join(''));
  const full = { version: 1, mode: 'run', server: 'main', level: 'daily', keep: 2, age_recipients: ['q', 'p'].slice((job as { scope?: string }).scope === 'ctl' ? 1 : 0).map((c) => `age1${c.repeat(58)}`), postgres: [{ name: 'a.b', container: 'db1', database: 'd', user: 'u' }], volumes: [], files: [], ...job };
  const r = spawnSync('sh', [script, 'run', Buffer.from(JSON.stringify(full)).toString('base64')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, ORBIT_ARCHIVE_DIR: archive, ORBIT_BACKUP_DIR: bdir, STUB_DIR: dir, TELEGRAM_BOT_TOKEN: '123456:SECRET-TOKEN', ...env },
  });
  const last = JSON.parse(r.stdout.trim().split('\n').pop()!);
  return { r, result: last };
}
const curlLog = () => (existsSync(join(dir, 'curl.log')) ? readFileSync(join(dir, 'curl.log'), 'utf8').trim().split('\n') : []);

describe.skipIf(skipReason)(`orbit-backup.sh (${skipReason || 'заглушки docker, curl, backup, sleep'})`, () => {
  it('run: итог, дамп и manifest без telegram, ротация по числу копий своего уровня', () => {
    for (const n of ['20200101', '20200102', '20200103']) writeFileSync(join(archive, `main-svc-daily-${n}T000000Z.tar.gz.age`), 'x');
    writeFileSync(join(archive, 'main-svc-weekly-20200101T000000Z.tar.gz.age'), 'x');
    const { r, result } = run({ telegram: { enabled: false } });
    expect(r.status).toBe(0);
    expect(result).toMatchObject({ ok: true, mode: 'run', telegram: { status: 'disabled' }, pruned: ['main-svc-daily-20200102T000000Z.tar.gz.age', 'main-svc-daily-20200101T000000Z.tar.gz.age'] });
    expect(result.file).toMatch(/^main-svc-daily-\d{8}T\d{6}Z\.tar\.gz\.age$/);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(readdirSync(archive).sort()).toEqual(['main-svc-daily-20200103T000000Z.tar.gz.age', result.file, 'main-svc-weekly-20200101T000000Z.tar.gz.age'].sort());
    expect(readFileSync(join(bdir, 'dumps/a.b.dump'), 'utf8')).toBe('dump-db1\n');
    expect(JSON.parse(readFileSync(join(bdir, 'manifest.json'), 'utf8')).telegram).toBeUndefined();
  });

  it('age_recipients: склейка через запятую в AGE_PUBLIC_KEYS; неверный ключ: копии нет', () => {
    const [a, b] = [`age1${'q'.repeat(58)}`, `age1${'p'.repeat(58)}`];
    writeFileSync(join(dir, 'bin/backup'), '#!/bin/sh\necho "$AGE_PUBLIC_KEYS" > "$STUB_DIR/keys"\necho x > "$ORBIT_ARCHIVE_DIR/$BACKUP_FILENAME.age"\n');
    expect(run({ age_recipients: [a, b], telegram: { enabled: false } }).result.ok).toBe(true);
    expect(readFileSync(join(dir, 'keys'), 'utf8').trim()).toBe(`${a},${b}`);
    expect(run({ scope: 'ctl', postgres: [], age_recipients: [a], telegram: { enabled: false } }).result.ok).toBe(true);
    expect(run({ scope: 'ctl', postgres: [], age_recipients: [a, b] }).result).toMatchObject({ ok: false, error: 'не заданы или неверны age_recipients' });
    for (const bad of [[], [a], [`${a},${b}`, b], [a, b, a], a]) expect(run({ age_recipients: bad }).result).toMatchObject({ ok: false, error: 'не заданы или неверны age_recipients' });
  });

  it('pre (контроллер): вывод в pre.log, счётчики km в manifest, scope ctl в имени файла', () => {
    const { result } = run({ scope: 'ctl', postgres: [], pre: ['echo "\x1b[32m2026-12-17T16:46:45Z\x1b[0m  INFO [Server]: Backed up 12 items"; echo other'] });
    expect(result.file).toMatch(/^main-ctl-daily-/);
    expect(JSON.parse(readFileSync(join(bdir, 'manifest.json'), 'utf8'))).toMatchObject({ scope: 'ctl', km_backed_up: ["2026-12-17T16:46:45Z  INFO [Server]: Backed up 12 items"] });
    expect(JSON.parse(readFileSync(join(bdir, 'manifest.json'), 'utf8')).pre).toBeUndefined();
  });
  it('ротация не удаляет копию, из которой сейчас восстановят (file)', () => {
    const names = ['20200101', '20200102', '20200103'].map((n) => `main-svc-pre_restore-${n}T000000Z.tar.gz.age`);
    for (const n of names) writeFileSync(join(archive, n), 'x');
    const { result } = run({ level: 'pre_restore', keep: 3, file: names[0], telegram: { enabled: false } });
    expect(result.pruned).toEqual([]);
    expect(readdirSync(archive)).toContain(names[0]);
  });
  it('ротация ctl не трогает svc того же уровня', () => {
    for (const n of ['20200101', '20200102', '20200103']) writeFileSync(join(archive, `main-ctl-daily-${n}T000000Z.tar.gz.age`), 'x');
    writeFileSync(join(archive, 'main-svc-daily-20200101T000000Z.tar.gz.age'), 'x');
    const { result } = run({ scope: 'ctl', keep: 2, postgres: [] });
    expect(result.pruned).toHaveLength(2);
    expect(readdirSync(archive)).toContain('main-svc-daily-20200101T000000Z.tar.gz.age');
  });
  it('pre завершился с ошибкой: копии нет', () => {
    const { result, r } = run({ scope: 'ctl', postgres: [], pre: ['exit 1'] });
    expect(r.status).toBe(1);
    expect(result).toMatchObject({ ok: false, error: 'команда pre завершилась с ошибкой' });
    expect(readdirSync(archive)).toEqual([]);
  });
  it('pre: сбой с выводом: хвост лога в ошибке, значения password=… замаскированы', () => {
    const { result } = run({ scope: 'ctl', postgres: [], pre: ['echo boom password=hunter2\nexit 1'] });
    expect(result.error).toContain('команда pre завершилась с ошибкой: boom');
    expect(result.error).toContain('password=***');
    expect(result.error).not.toContain('hunter2');
  });
  it('pre: сбой с выводом: JSON, URL с паролем, Authorization/Bearer, password = x, любой регистр', () => {
    // в итог идут последние 3 строки лога: проверяем группами по три
    const lines = ['{"Password":"s1","user":"u"}', 'postgres://u:s2@host:5432/db', 'Authorization: Bearer s3', 'curl -H "authorization: basic s4"', 'PASSWD = s5', 'API_KEY=s6', 'token: "s7"', 'Bearer s8', 'x'];
    for (let n = 0; n < lines.length; n += 3) {
      const grp = lines.slice(n, n + 3);
      const { result } = run({ scope: 'ctl', postgres: [], pre: [`${grp.map((l) => `echo '${l}'`).join('; ')}; exit 1`] });
      for (const l of grp) for (const sec of l.match(/s\d/g) ?? []) expect(result.error).not.toContain(sec);
    }
  });
  it('pre многострочная целиком в одном sh -c', () => {
    const { result } = run({ scope: 'ctl', postgres: [], pre: ['x=3\necho "Backed up $x items"'] });
    expect(result.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(bdir, 'manifest.json'), 'utf8')).km_backed_up).toEqual(['Backed up 3 items']);
  });

  describe('verify_tables в run (pg_rows)', () => {
    const pg = [{ name: 'a.b', container: 'db1', database: 'd', user: 'u', verify_tables: ['users'] }];
    const psql = (exists: string, count: string) =>
      writeFileSync(join(dir, 'bin/docker'), `#!/bin/sh\ncase "$*" in *to_regclass*) echo '${exists}';; *'count(*)'*) echo '${count}';; *pg_dump*) echo dump;; esac\nexit 0\n`);
    const rowsOf = () => (JSON.parse(readFileSync(join(bdir, 'manifest.json'), 'utf8')) as { pg_rows: object }).pg_rows;
    it('число строк пишется в pg_rows', () => {
      psql('t', '7');
      expect(run({ postgres: pg }).result.ok).toBe(true);
      expect(rowsOf()).toEqual({ 'a.b': { users: 7 } });
    });
    it('таблицы нет: копия делается, в pg_rows null', () => {
      psql('f', '');
      expect(run({ postgres: pg }).result.ok).toBe(true);
      expect(rowsOf()).toEqual({ 'a.b': { users: null } });
    });
    it('непонятный ответ о наличии таблицы: ошибка с причиной, копии нет', () => {
      for (const e of ['', 'maybe']) {
        psql(e, '7');
        const { r, result } = run({ postgres: pg });
        expect(r.status).toBe(1);
        expect(result.error).toContain('a.b.users');
        expect(result.error).toContain('не t и не f');
      }
      expect(readdirSync(archive)).toEqual([]);
    });
    it('нечисловой или пустой счётчик существующей таблицы: ошибка, копии нет', () => {
      for (const c of ['', 'oops']) {
        psql('t', c);
        const { r, result } = run({ postgres: pg });
        expect(r.status).toBe(1);
        expect(result.error).toContain('a.b.users');
      }
      expect(readdirSync(archive)).toEqual([]);
    });
  });

  it('Telegram: части по part_mib с номерами, токен не в выводе', () => {
    const { result, r } = run({ telegram: { enabled: true, chat_id: '-100', thread_id: 7, part_mib: 1 } }, { STUB_BYTES: String(Math.floor(2.5 * 1024 * 1024)) }, ['200|{}', '200|{}', '200|{}']);
    expect(result.telegram).toEqual({ status: 'sent', parts: 3 });
    const log = curlLog();
    expect(log).toHaveLength(3);
    expect(log[0]).toContain('message_thread_id=7');
    expect(log[0]).toMatch(/\.tar\.gz\.age\.part\.000/);
    expect(log[2]).toMatch(/\.tar\.gz\.age\.part\.002/);
    expect(log[2]).toContain('<code>Часть: </code> 3 из 3');
    expect(r.stdout + r.stderr).not.toContain('SECRET-TOKEN');
    expect(log.join('')).not.toContain('SECRET-TOKEN');
  });

  it('тема отклонена: эта и следующие части идут без темы, попытка не тратится, topic_failed в итоге', () => {
    const { result } = run({ telegram: { enabled: true, chat_id: '-100', thread_id: 7, part_mib: 1, attempts: 1 } }, { STUB_BYTES: String(Math.floor(1.5 * 1024 * 1024)) }, ['400|{"description":"Bad Request: message thread not found"}', '200|{}', '200|{}']);
    expect(result.telegram).toEqual({ status: 'sent', parts: 2, topic_failed: true });
    expect(curlLog().map((l) => l.includes('message_thread_id'))).toEqual([true, false, false]);
  });

  it('429: ждёт retry_after и повторяет', () => {
    const { result } = run({ telegram: { enabled: true, chat_id: '-100' } }, {}, ['429|{"parameters":{"retry_after":3}}', '200|{}']);
    expect(result.telegram).toEqual({ status: 'sent', parts: 1 });
    expect(curlLog()).toHaveLength(2);
    expect(readFileSync(join(dir, 'sleep.log'), 'utf8').trim()).toBe('3');
  });

  it('413: без повтора, локальная копия остаётся, ok=true', () => {
    const { r, result } = run({ telegram: { enabled: true, chat_id: '-100' } }, {}, ['413|{"description":"too large"}']);
    expect(r.status).toBe(0);
    expect(result.ok).toBe(true);
    expect(result.telegram).toMatchObject({ status: 'failed', error: expect.stringContaining('413') });
    expect(curlLog()).toHaveLength(1);
    expect(existsSync(join(archive, result.file))).toBe(true);
  });

  it('5xx: пауза 5 с между попытками, после последней паузы нет, затем failed', () => {
    const { result } = run({ telegram: { enabled: true, chat_id: '-100', attempts: 2 } }, {}, ['502|{}', '502|{}']);
    expect(result.telegram.status).toBe('failed');
    expect(readFileSync(join(dir, 'sleep.log'), 'utf8').trim().split('\n')).toEqual(['5']);
  });

  it('scope ctl: свой префикс имени и ротации, копии svc не затрагиваются', () => {
    for (const n of ['20200101', '20200102', '20200103']) writeFileSync(join(archive, `main-svc-daily-${n}T000000Z.tar.gz.age`), 'x');
    const { result } = run({ scope: 'ctl', telegram: { enabled: false } });
    expect(result.file).toMatch(/^main-ctl-daily-\d{8}T\d{6}Z\.tar\.gz\.age$/);
    expect(result.pruned).toEqual([]);
  });

  it('подпись части содержит sha256 всего архива', () => {
    const { result } = run({ telegram: { enabled: true, chat_id: '-100' } }, {}, ['200|{}']);
    expect(curlLog()[0]).toContain(`архив: <code>${result.sha256}</code>`);
  });

  it('бюджет времени отправки исчерпан: telegram failed, копия остаётся, ok=true, паузы нет', () => {
    const { r, result } = run({ telegram: { enabled: true, chat_id: '-100' } }, { ORBIT_TG_BUDGET: '0' }, []);
    expect(r.status).toBe(0);
    expect(result.telegram).toMatchObject({ status: 'failed', error: expect.stringContaining('бюджет') });
    expect(curlLog()).toHaveLength(0);
    expect(existsSync(join(archive, result.file))).toBe(true);
  });

  it('архив не разрезан (кончилось место): куски не отправляются, telegram failed, копия остаётся', () => {
    writeFileSync(join(dir, 'bin/split'), '#!/bin/sh\nfor p; do :; done\necho x > "${p}000"\nexit 1\n');
    chmodSync(join(dir, 'bin/split'), 0o755);
    const { result } = run({ telegram: { enabled: true, chat_id: '-100' } }, {}, ['200|{}']);
    expect(result).toMatchObject({ ok: true, telegram: { status: 'failed', error: expect.stringContaining('разрезать') } });
    expect(curlLog()).toHaveLength(0);
    expect(existsSync(join(archive, result.file))).toBe(true);
  });

  describe('оборванная копия', () => {
    const old = ['20200101', '20200102'].map((n) => `main-svc-daily-${n}T000000Z.tar.gz.age`);
    const backup = (tail: string) => writeFileSync(join(dir, 'bin/backup'), `#!/bin/sh\nhead -c 10 /dev/zero > "$ORBIT_ARCHIVE_DIR/$BACKUP_FILENAME.age"\n${tail}\n`);
    beforeEach(() => old.forEach((n) => writeFileSync(join(archive, n), 'x')));

    it('offen упал, оставив файл: обрывок удалён, прежние копии целы', () => {
      backup('exit 1');
      expect(run({}).result).toMatchObject({ ok: false, error: expect.stringContaining('offen') });
      expect(readdirSync(archive).sort()).toEqual(old);
    });
    it('скрипт убит посреди записи: обрывок не похож на копию, следующий запуск его убирает и целые копии не вытесняет', () => {
      backup('echo "$BACKUP_FILENAME.age" > "$STUB_DIR/name"');
      const partial = 'main-svc-daily-20200103T000000Z.tar.gz.part.age'; // остался от убитого запуска
      writeFileSync(join(archive, partial), 'x');
      const { result } = run({ keep: 3, telegram: { enabled: false } });
      expect(result).toMatchObject({ ok: true, pruned: [] });
      expect(readdirSync(archive).sort()).toEqual([...old, result.file]);
      // offen пишет под именем, которого не видят шаблоны ротации и сверки (*.tar.gz.age)
      expect(readFileSync(join(dir, 'name'), 'utf8').trim()).toMatch(/\.tar\.gz\.part\.age$/);
    });
  });

  it('сбой pg_dump: ok=false, код 1', () => {
    writeFileSync(join(dir, 'bin/docker'), '#!/bin/sh\nexit 1\n');
    const { r, result } = run({});
    expect(r.status).toBe(1);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('pg_dump') });
  });

  describe('ключ по ссылке и перенос копий', () => {
    const TOKEN = 'A'.repeat(43);
    const base = 'https://ctl.example.com/api/backup';
    const file = 'main-svc-daily-20261217T030000Z.tar.gz.age';
    const runMode = (mode: string, job: object, codes: string[] = []) => {
      writeFileSync(join(dir, 'curl.codes'), codes.map((c) => `${c}\n`).join(''));
      const r = spawnSync('sh', [script, mode, Buffer.from(JSON.stringify({ version: 1, mode, server: 'main', level: 'manual', postgres: [], volumes: [], files: [], ...job })).toString('base64')], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, ORBIT_ARCHIVE_DIR: archive, ORBIT_BACKUP_DIR: bdir, STUB_DIR: dir },
      });
      return { r, result: JSON.parse(r.stdout.trim().split('\n').pop()!) };
    };

    it('verify: ссылка ключа недействительна (404): ok=false, токен не в выводе', () => {
      const { r, result } = runMode('verify', { file, key_url: `${base}/key/${TOKEN}` }, ['404|{}']);
      expect(r.status).toBe(1);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('ключ') });
      expect(r.stdout + r.stderr).not.toContain(TOKEN);
    });

    it('verify без key_url: отказ', () => {
      expect(runMode('verify', { file }).result.error).toContain('key_url');
    });

    it('get: файл появляется в /archive под итоговым именем, итог с sha256', () => {
      const { r, result } = runMode('get', { file, transfer_url: `${base}/transfer/${TOKEN}` }, ['200|ENC']);
      expect(r.status).toBe(0);
      expect(result).toMatchObject({ ok: true, mode: 'get', file, bytes: 4 });
      expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(readdirSync(archive)).toEqual([file]);
      expect(r.stdout + r.stderr).not.toContain(TOKEN);
    });

    it('get: файл с таким именем уже есть: не перезаписывается, итог exists с sha256 имеющегося', () => {
      writeFileSync(join(archive, file), 'OWN');
      const { r, result } = runMode('get', { file, transfer_url: `${base}/transfer/${TOKEN}` }, ['200|ENC']);
      expect(r.status).toBe(1);
      expect(result).toMatchObject({ ok: false, exists: true, file });
      expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(readFileSync(join(archive, file), 'utf8')).toBe('OWN');
      expect(curlLog()).toHaveLength(0);
    });

    it('put: отправка curl -T; копии нет: ok=false', () => {
      writeFileSync(join(archive, file), 'x');
      const ok = runMode('put', { file, transfer_url: `${base}/upload/${TOKEN}` }, ['200|{}']);
      expect(ok.result).toMatchObject({ ok: true, mode: 'put', file });
      expect(curlLog()[0]).toContain('-T');
      expect(runMode('put', { file: 'main-svc-daily-20200101T000000Z.tar.gz.age', transfer_url: `${base}/upload/${TOKEN}` }).result.ok).toBe(false);
    });
  });
});

const restoreSkip = skipReason || (!have('tar') || !have('awk') || !have('comm') ? 'нет tar/awk/comm' : !existsSync('/dev/shm') ? 'нет /dev/shm' : '');
describe.skipIf(restoreSkip)(`orbit-backup.sh restore (${restoreSkip || 'заглушки docker, curl, age'})`, () => {
  const file = 'main-svc-daily-20261217T030000Z.tar.gz.age';
  const KEY = 'AGE-SECRET-KEY-1TESTTESTTEST';
  const manifest = { postgres: [{ name: 'a.b.db' }], volumes: ['a.b.vol'], files: ['a.b.data'], compare_files: ['a.b.env'] };
  // копия: backup/{manifest.json,dumps,volumes,files}; «age» в тестах прозрачен, поэтому файл копии просто tar.gz
  function pack(m: object = manifest, skip: string[] = []) {
    const root = join(dir, 'pack/backup');
    mkdirSync(join(root, 'dumps'), { recursive: true });
    mkdirSync(join(root, 'volumes/a.b.vol'), { recursive: true });
    mkdirSync(join(root, 'files/a.b.data/sub'), { recursive: true });
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(m));
    writeFileSync(join(root, 'dumps/a.b.db.dump'), 'DUMP');
    writeFileSync(join(root, 'volumes/a.b.vol/v.txt'), 'vol-new');
    writeFileSync(join(root, 'files/a.b.data/sub/new.txt'), 'data-new');
    writeFileSync(join(root, 'files/a.b.env'), 'SECRET=old');
    for (const s of skip) rmSync(join(root, s), { recursive: true, force: true });
    spawnSync('tar', ['-czf', join(archive, file), '-C', join(dir, 'pack'), 'backup']);
  }
  function target() {
    mkdirSync(join(bdir, 'volumes/a.b.vol'), { recursive: true });
    mkdirSync(join(bdir, 'files/a.b.data'), { recursive: true });
    writeFileSync(join(bdir, 'volumes/a.b.vol/old.txt'), 'x');
    writeFileSync(join(bdir, 'files/a.b.data/stale.txt'), 'stale');
    writeFileSync(join(bdir, 'files/a.b.env'), 'SECRET=current');
  }
  const restore = (job: object = {}) => {
    writeFileSync(join(dir, 'curl.codes'), `200|${KEY}\n`);
    const full = { version: 1, mode: 'restore', server: 'main', level: 'manual', file, key_url: 'https://c.example.com/api/backup/key/' + 'A'.repeat(43), stop: ['app'],
      postgres: [{ name: 'a.b.db', container: 'db1', database: 'd', user: 'u' }], volumes: ['a.b.vol'], files: ['a.b.data'], compare_files: ['a.b.env'], ...job };
    const r = spawnSync('sh', [script, 'restore', Buffer.from(JSON.stringify(full)).toString('base64')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, ORBIT_ARCHIVE_DIR: archive, ORBIT_BACKUP_DIR: bdir, STUB_DIR: dir },
    });
    return { r, result: JSON.parse(r.stdout.trim().split('\n').pop()!), docker: existsSync(join(dir, 'docker.log')) ? readFileSync(join(dir, 'docker.log'), 'utf8') : '' };
  };

  it('каталоги данных заменяются целиком, .env не перезаписывается, итог сравнения; приложение запущено', () => {
    pack(); target();
    const { r, result, docker } = restore();
    expect(r.status).toBe(0);
    expect(result).toMatchObject({ ok: true, files: [{ name: 'a.b.env', same: false }] });
    expect(existsSync(join(bdir, 'files/a.b.data/stale.txt'))).toBe(false);
    expect(readFileSync(join(bdir, 'files/a.b.data/sub/new.txt'), 'utf8')).toBe('data-new');
    expect(readFileSync(join(bdir, 'volumes/a.b.vol/v.txt'), 'utf8')).toBe('vol-new');
    expect(readFileSync(join(bdir, 'files/a.b.env'), 'utf8')).toBe('SECRET=current');
    expect(docker).toContain('stop app');
    expect(docker).toContain('start app');
  });
  it('контейнеры запускаются по возрастанию прежних адресов общей сети; сменившийся адрес попадает в итог', () => {
    pack(); target();
    // inspect: до остановки web .4, app .10, solo в своей сети; после запуска app получил .5
    writeFileSync(join(dir, 'bin/docker'), `#!/bin/sh
echo "$*" >> "$STUB_DIR/docker.log"
${psqlStub}
[ "$1" = inspect ] || exit 0
app=10; grep -q '^start' "$STUB_DIR/docker.log" && app=5
c() { printf '{"Name":"/%s","NetworkSettings":{"Networks":{"%s":{"IPAddress":"%s"}}}}' "$1" "$2" "$3"; }
echo "[$(c app net 172.19.0.$app),$(c web net 172.19.0.4),$(c solo own 172.20.0.2),$(c hosted host '')]"
`);
    const { result, docker } = restore({ stop: ['solo', 'app', 'web'] });
    expect(docker.split('\n').filter((l) => l.startsWith('start'))).toEqual(['start web', 'start app', 'start solo']);
    expect(result).toMatchObject({ ok: true, moved: ['app'] });
  });
  it('база заменяется целиком одной транзакцией; сбой pg_restore: commit не отправлен, данные не тронуты, приложение запущено', () => {
    pack(); target();
    expect(restore().result.ok).toBe(true);
    const sql = readFileSync(join(dir, 'restore.sql'), 'utf8');
    expect(sql).toMatch(/^begin;\n[^]*drop schema[^]*create schema public;[^]*DUMPcommit;/);
    writeFileSync(join(dir, 'bin/docker'), `#!/bin/sh\necho "$*" >> "$STUB_DIR/docker.log"\ncase "$*" in *pg_restore*) echo part; exit 1;; esac\n${psqlStub}\nexit 0\n`);
    rmSync(join(dir, 'pack'), { recursive: true, force: true });
    pack(); target();
    const { r, result, docker } = restore();
    expect(r.status).toBe(1);
    expect(result.error).toContain('прежние данные этой БД сохранены');
    expect(readFileSync(join(dir, 'restore.sql'), 'utf8')).not.toContain('commit;');
    expect(existsSync(join(bdir, 'files/a.b.data/stale.txt'))).toBe(true);
    expect(docker.trim().split('\n').at(-1)).toBe('start app');
  });
  it('контейнер не остановлен: отказ до pg_restore', () => {
    pack(); target();
    writeFileSync(join(dir, 'bin/docker'), `#!/bin/sh\necho "$*" >> "$STUB_DIR/docker.log"\n[ "$1" = stop ] && exit 1\nexit 0\n`);
    const { r, result, docker } = restore();
    expect(r.status).toBe(1);
    expect(result.error).toContain('не удалось остановить контейнер app');
    expect(docker).not.toContain('pg_restore');
    expect(existsSync(join(bdir, 'files/a.b.data/stale.txt'))).toBe(true);
  });
  it('no_start: приложение остаётся остановленным', () => {
    pack(); target();
    const { result, docker } = restore({ no_start: true });
    expect(result.ok).toBe(true);
    expect(docker).toContain('stop app');
    expect(docker).not.toContain('start app');
  });
  it('неполная копия (нет дампа, нет каталога данных): отказ до остановки контейнеров, данные не тронуты', () => {
    for (const skip of ['dumps/a.b.db.dump', 'files/a.b.data']) {
      rmSync(join(dir, 'pack'), { recursive: true, force: true });
      pack(manifest, [skip]); target();
      const { r, result, docker } = restore();
      expect(r.status).toBe(1);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('не начато') });
      expect(docker).not.toContain('stop');
      expect(existsSync(join(bdir, 'files/a.b.data/stale.txt'))).toBe(true);
    }
  });
  it('роль в копии шире задания или задание шире манифеста: отказ до остановки', () => {
    pack({ ...manifest, volumes: ['a.b.vol', 'a.b.extra'] }); target();
    expect(restore().result.error).toContain('a.b.extra');
    rmSync(join(dir, 'pack'), { recursive: true, force: true });
    pack({ ...manifest, volumes: [] }); target();
    const wide = restore();
    expect(wide.result.error).toContain('a.b.vol');
    expect(wide.docker).not.toContain('stop');
  });
});

describe.skipIf(restoreSkip)(`orbit-backup.sh verify таблиц (${restoreSkip || 'заглушки docker, curl, age'})`, () => {
  const file = 'main-svc-daily-20261217T030000Z.tar.gz.age';
  const verify = (pgRows: object | undefined, exists: string, count: string) => {
    const root = join(dir, 'pack/backup');
    mkdirSync(join(root, 'dumps'), { recursive: true });
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(pgRows ? { pg_rows: pgRows } : {}));
    writeFileSync(join(root, 'dumps/a.b.dump'), 'DUMP');
    spawnSync('tar', ['-czf', join(archive, file), '-C', join(dir, 'pack'), 'backup']);
    writeFileSync(join(dir, 'bin/docker'), `#!/bin/sh\ncase "$*" in *to_regclass*) echo "$STUB_EX";; *'count(*)'*) echo "$STUB_COUNT";; esac\nexit 0\n`);
    writeFileSync(join(dir, 'curl.codes'), '200|AGE-SECRET-KEY-1TESTTESTTEST\n');
    const job = { version: 1, mode: 'verify', server: 'main', level: 'manual', file, key_url: 'https://c.example.com/api/backup/key/' + 'A'.repeat(43), volumes: [], files: [],
      postgres: [{ name: 'a.b', container: 'db1', database: 'd', user: 'u', verify_image: 'postgres:17', verify_tables: ['users'] }] };
    const r = spawnSync('sh', [script, 'verify', Buffer.from(JSON.stringify(job)).toString('base64')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, ORBIT_ARCHIVE_DIR: archive, ORBIT_BACKUP_DIR: bdir, STUB_DIR: dir, STUB_EX: exists, STUB_COUNT: count },
    });
    return JSON.parse(r.stdout.trim().split('\n').pop()!).checks[0];
  };
  it('таблица с данными: ok, число строк', () => {
    expect(verify({ 'a.b': { users: 3 } }, 't', '3')).toMatchObject({ ok: true, rows: { users: 3 } });
  });
  it('таблицы не было при копии: ok, сообщается missing_tables', () => {
    expect(verify({ 'a.b': { users: null } }, 'f', '')).toMatchObject({ ok: true, rows: {}, missing_tables: ['users'] });
  });
  it('таблица была, в копии её нет: ошибка «таблицы … нет»', () => {
    expect(verify({ 'a.b': { users: 3 } }, 'f', '')).toMatchObject({ ok: false, error: 'таблицы users нет' });
  });
  it('пустая при копии допустима, пустая при ненулевом при копии нет', () => {
    expect(verify({ 'a.b': { users: 0 } }, 't', '0').ok).toBe(true);
    expect(verify({ 'a.b': { users: 3 } }, 't', '0')).toMatchObject({ ok: false, error: 'таблица users пуста' });
  });
  it('сбой запроса (пустой вывод) не равен пустой таблице', () => {
    expect(verify({ 'a.b': { users: 0 } }, 't', '')).toMatchObject({ ok: false, error: expect.stringContaining('не удалось посчитать') });
  });
});

describe('orbit-backup.sh: синтаксис', () => {
  it('sh -n проходит', () => {
    const r = spawnSync('sh', ['-n', script], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});
