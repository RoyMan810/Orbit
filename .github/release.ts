// Файлы релиза для release.yml (ADR 0009). Без зависимостей npm: работает в задаче с правом записи.
// node .github/release.ts check-tag <тег>
// node .github/release.ts build <каталог> <коммит> <образ@sha256:…>   (в каталоге уже лежит orbit-image-<версия>.tar.gz)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

export function version(root: string): string {
  const v = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }).version ?? '';
  if (!SEMVER.test(v)) throw new Error(`package.json: версия «${v}» не в виде SemVer`);
  return v;
}

export function checkTag(root: string, tag: string): void {
  if (tag !== `v${version(root)}`) throw new Error(`тег ${tag} не равен версии package.json (ожидается v${version(root)})`);
}

export function modules(root: string): { id: string; version?: string }[] {
  const dir = join(root, 'modules');
  return readdirSync(dir).sort().filter((n) => existsSync(join(dir, n, 'module.yaml'))).map((n) => {
    const yaml = readFileSync(join(dir, n, 'module.yaml'), 'utf8');
    const field = (name: string) => new RegExp(`^${name}:[ \\t]+["']?([^\\s"'#]+)`, 'm').exec(yaml)?.[1];
    const id = field('id');
    if (!id) throw new Error(`modules/${n}/module.yaml: нет id`);
    return { id, version: field('version') };
  });
}

const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

export function build(root: string, out: string, commit: string, image: string): void {
  const v = version(root);
  if (!/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(image)) throw new Error(`образ без digest: ${image}`);
  const archive = `orbit-installer-${v}.tar.gz`;
  const imageFile = `orbit-image-${v}.tar.gz`;

  const stage = mkdtempSync(join(tmpdir(), 'orbit-release-'));
  try {
    cpSync(join(root, 'installer/install.sh'), join(stage, 'install.sh'));
    cpSync(join(root, 'installer/templates'), join(stage, 'templates'), { recursive: true });
    writeFileSync(join(stage, 'orbit-image.ref'), `${image}\n`);
    // в stdout: GNU tar принял бы «C:» в имени файла за удалённый хост (тесты на Windows)
    writeFileSync(join(out, archive), execFileSync('tar', ['-czf', '-', '--owner=0', '--group=0', '--numeric-owner', '-C', stage, 'install.sh', 'templates', 'orbit-image.ref']));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }

  const key = (name: string) => readFileSync(join(root, 'installer/keys', `${name}.pub.pem`), 'utf8').trim();
  const values: Record<string, string> = { VERSION: v, RELEASE_KEY: key('release'), BACKUP_KEY: key('backup') };
  writeFileSync(join(out, 'get.sh'), readFileSync(join(root, 'installer/get.sh'), 'utf8').replace(/@@([A-Z_]+)@@/g, (_, k: string) => {
    if (!(k in values)) throw new Error(`get.sh: неизвестное поле @@${k}@@`);
    return values[k];
  }));

  const release = { version: v, commit, image, modules: modules(root), imageFile: { name: imageFile, sha256: sha256(join(out, imageFile)) } };
  writeFileSync(join(out, 'release.json'), `${JSON.stringify(release, null, 2)}\n`);
  // формат sha256sum: два пробела между суммой и именем
  writeFileSync(join(out, 'SHA256SUMS'), ['get.sh', imageFile, archive, 'release.json'].map((f) => `${sha256(join(out, f))}  ${f}\n`).join(''));
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..');
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'check-tag' && args.length === 1) checkTag(root, args[0]);
    else if (command === 'build' && args.length === 3) build(root, resolve(args[0]), args[1], args[2]);
    else throw new Error('использование: release.ts check-tag <тег> | build <каталог> <коммит> <образ@digest>');
  } catch (e) {
    console.error(`::error::${(e as Error).message}`);
    process.exit(1);
  }
}
