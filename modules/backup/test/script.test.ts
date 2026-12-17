import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const script = resolve(import.meta.dirname, '../orbit-backup.sh');
const have = (cmd: string) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;
const skipReason = !have('sh') ? 'нет sh' : !have('jq') ? 'нет jq (в образе он есть)' : !have('split') || !have('sha256sum') ? 'нет coreutils' : '';

// Заглушки внешних программ образа: docker, backup (offen), curl, sleep
const stubs: Record<string, string> = {
  docker: `case "$1" in exec) case "$*" in *pg_dump*) echo "dump-$2";; esac;; esac; exit 0`,
  backup: `head -c "\${STUB_BYTES:-100}" /dev/zero > "$ORBIT_ARCHIVE_DIR/$BACKUP_FILENAME.age"`,
  sleep: `echo "$1" >> "$STUB_DIR/sleep.log"`,
  // ответ из очереди curl.codes ("код|тело"); токен в URL приходит через -K - со stdin
  curl: `cat > "$STUB_DIR/curl.stdin"; echo "$*" >> "$STUB_DIR/curl.log"
line=$(head -n 1 "$STUB_DIR/curl.codes"); sed -i 1d "$STUB_DIR/curl.codes"
out=; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done
echo "\${line#*|}" > "$out"; printf %s "\${line%%|*}"`,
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
  const full = { version: 1, mode: 'run', server: 'main', level: 'daily', keep: 2, age_recipient: `age1${'q'.repeat(58)}`, postgres: [{ name: 'a.b', container: 'db1', database: 'd', user: 'u' }], volumes: [], files: [], ...job };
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

  it('pre (контроллер): вывод в pre.log, счётчики km в manifest, scope ctl в имени файла', () => {
    const { result } = run({ scope: 'ctl', postgres: [], pre: ['echo "\x1b[32mBacked up 12 items\x1b[0m [Server]"; echo other'] });
    expect(result.file).toMatch(/^main-ctl-daily-/);
    expect(JSON.parse(readFileSync(join(bdir, 'manifest.json'), 'utf8'))).toMatchObject({ scope: 'ctl', km_backed_up: ['Backed up 12 items [Server]'] });
    expect(JSON.parse(readFileSync(join(bdir, 'manifest.json'), 'utf8')).pre).toBeUndefined();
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

  it('Telegram: части по part_mib с номерами, токен не в выводе', () => {
    const { result, r } = run({ telegram: { enabled: true, chat_id: '-100', thread_id: 7, part_mib: 1 } }, { STUB_BYTES: String(Math.floor(2.5 * 1024 * 1024)) }, ['200|{}', '200|{}', '200|{}']);
    expect(result.telegram).toEqual({ status: 'sent', parts: 3 });
    const log = curlLog();
    expect(log).toHaveLength(3);
    expect(log[0]).toContain('message_thread_id=7');
    expect(log[0]).toMatch(/\.tar\.gz\.age\.part\.000/);
    expect(log[2]).toMatch(/\.tar\.gz\.age\.part\.002/);
    expect(log[2]).toContain('часть 3/3 sha256 ');
    expect(r.stdout + r.stderr).not.toContain('SECRET-TOKEN');
    expect(log.join('')).not.toContain('SECRET-TOKEN');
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
    expect(curlLog()[0]).toContain(`архив sha256 ${result.sha256}`);
  });

  it('бюджет времени отправки исчерпан: telegram failed, копия остаётся, ok=true, паузы нет', () => {
    const { r, result } = run({ telegram: { enabled: true, chat_id: '-100' } }, { ORBIT_TG_BUDGET: '0' }, []);
    expect(r.status).toBe(0);
    expect(result.telegram).toMatchObject({ status: 'failed', error: expect.stringContaining('бюджет') });
    expect(curlLog()).toHaveLength(0);
    expect(existsSync(join(archive, result.file))).toBe(true);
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

    it('put: отправка curl -T; копии нет: ok=false', () => {
      writeFileSync(join(archive, file), 'x');
      const ok = runMode('put', { file, transfer_url: `${base}/upload/${TOKEN}` }, ['200|{}']);
      expect(ok.result).toMatchObject({ ok: true, mode: 'put', file });
      expect(curlLog()[0]).toContain('-T');
      expect(runMode('put', { file: 'main-svc-daily-20200101T000000Z.tar.gz.age', transfer_url: `${base}/upload/${TOKEN}` }).result.ok).toBe(false);
    });
  });
});

describe('orbit-backup.sh: синтаксис', () => {
  it('sh -n проходит', () => {
    const r = spawnSync('sh', ['-n', script], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});
