// Бэкап контроллера (scope ctl; ТЗ 14.1, ADR 0007 «Поправки», стенд M6 S3 и S4): состав задания, шаг pre с km, снимок SQLite.
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db/index.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { placedRoles } from '../render/context.ts';
import type { Topology } from '../topology/types.ts';

/** Образ komodo-cli той же версии, что Core (installer/templates/komodo.compose.yaml; тест сверяет), digest получен с ghcr.io. */
export const KM_IMAGE = 'ghcr.io/moghtech/komodo-cli:2.3.4@sha256:921c88c4b3cb935459ac700efcb495e477ee619f299740ea1c802b0c2b23677a';
export const KOMODO_NETWORK = 'komodo_default';
export const KOMODO_KEYS_VOLUME = 'komodo_keys';
/** Пути хоста контроллера по раскладке установщика (installer/install.sh): Orbit в контейнере и своего хост-пути не знает. */
export const ORBIT_ROOT = '/opt/orbit/';
const KOMODO_DIR = '/opt/orbit/komodo';
const ORBIT_SECRETS = '/opt/orbit/orbit/secrets';
const ORBIT_CA = '/opt/orbit/orbit/ca';
export const SNAPSHOT_HOST_DIR = '/opt/orbit/orbit/data/backup-snapshot';
/** Каталог снимка внутри dataDir Orbit (на хосте это SNAPSHOT_HOST_DIR). */
export const SNAPSHOT_SUBDIR = 'backup-snapshot';
const KM_CONFIG = '/backup/files/komodo.config';

export interface ControllerParts {
  volumes: { name: string; volume: string }[];
  files: { name: string; path: string }[];
  pre: string[];
}

/** Монтируются только пути под /opt/orbit/ и только :ro; bind-путь без этого префикса или с .. отвергается. */
export function assertHostPath(p: string): string {
  if (!p.startsWith(ORBIT_ROOT) || p.split('/').includes('..')) throw new Error(`Путь хоста "${p}" вне ${ORBIT_ROOT}: монтирование отвергнуто`);
  return p;
}

/**
 * Шаг pre: km database backup разовым контейнером без тома. Дамп остаётся в слое контейнера (пароль БД из compose.env через tmpfs-файл),
 * `docker cp` кладёт его в /backup/km внутри контейнера бэкапа; контейнер и файл с паролем удаляются всегда.
 * Каталог /backups создаёт сам km (стенд S3: «каталог создаётся»); запуск без -v не проверен на стенде.
 */
export const kmBackupCommand = (): string => [
  'set -u; umask 077',
  'f=$(mktemp -p /dev/shm) || exit 1',
  `trap 'rm -f "$f"; docker rm -f orbit-km-dump >/dev/null 2>&1' EXIT`,
  `grep -E '^KOMODO_DATABASE_(USERNAME|PASSWORD)=' ${KM_CONFIG}/compose.env >"$f" || exit 1`,
  'docker rm -f orbit-km-dump >/dev/null 2>&1',
  `docker run --name orbit-km-dump --network ${KOMODO_NETWORK} --env-file "$f" -e KOMODO_DATABASE_ADDRESS=ferretdb:27017 ${KM_IMAGE} km database backup -y || exit 1`,
  'mkdir -p /backup/km && docker cp orbit-km-dump:/backups/. /backup/km || exit 1',
  '[ -n "$(ls -A /backup/km)" ]',
].join('\n');

/** Состав задания контроллера. ca: у Orbit свой корневой сертификат (установщик с --tls-ca), каталога иначе нет. */
export function controllerParts(t: Topology, registry: ModuleRegistry, server: string, ca: boolean): ControllerParts {
  const files = [
    { name: 'komodo.config', path: KOMODO_DIR }, // compose.env, *.compose.yaml и secrets (db-password, jwt-secret, webhook-secret)
    { name: 'orbit.secrets', path: ORBIT_SECRETS },
    ...(ca ? [{ name: 'orbit.ca', path: ORBIT_CA }] : []),
    { name: 'orbit.data', path: SNAPSHOT_HOST_DIR }, // только снимок VACUUM INTO, живую БД не монтируем
    // стеки ingress и Gatus контроллера: каталоги из манифестов (/opt/orbit/ingress, /opt/orbit/ingress-caddy, /opt/orbit/gatus)
    ...placedRoles(t, registry)
      .filter((p) => p.server.id === server && p.moduleId && (p.name === 'ingress' || p.name === 'monitoring') && p.role.stack)
      .map((p) => ({ name: `${p.moduleId}.${p.name}`, path: p.role.stack!.run_directory })),
  ];
  for (const f of files) assertHostPath(f.path);
  return { volumes: [{ name: 'komodo.keys', volume: KOMODO_KEYS_VOLUME }], files, pre: [kmBackupCommand()] };
}

/** Снимок SQLite для архива: VACUUM INTO в каталог внутри dataDir (на ходу копировать файл нельзя). Возвращает функцию удаления. */
export function takeSnapshot(db: Db, dataDir: string): () => void {
  const dir = join(dataDir, SNAPSHOT_SUBDIR);
  const remove = () => rmSync(dir, { recursive: true, force: true });
  remove(); // остаток прерванного запуска
  mkdirSync(dir, { mode: 0o700 });
  try {
    const file = join(dir, 'orbit.db');
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    chmodSync(file, 0o600);
  } catch (e) {
    remove();
    throw e;
  }
  return remove;
}
