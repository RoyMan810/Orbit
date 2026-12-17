// Проверенные версии компонентов контроллера: installer/compat.yaml (в образе Orbit лежит /app/installer/compat.yaml, Dockerfile).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import type { Db } from '../db/index.ts';
import { getSetting } from '../setup/index.ts';

export const COMPAT_FILE = resolve(import.meta.dirname, '../../../installer/compat.yaml');
export const CONTROLLER_MODULE = 'controller';
const stripV = (t: string) => t.replace(/^v/, '');

export interface ControllerCompat {
  installer_komodo: string;
  verified: { komodo?: string; images?: { core?: string; periphery?: string; cli?: string } }[];
  sources: { komodo: { github: string; images: { core: string; periphery: string; cli: string } } };
}

export const loadControllerCompat = (file = COMPAT_FILE): ControllerCompat => parse(readFileSync(file, 'utf8')) as ControllerCompat;

/** Версия Komodo проверена (стенд): есть в verified. Непроверенная ставится только явным флагом. */
export const isKomodoVerified = (tag: string, c = loadControllerCompat()): boolean => c.verified.some((v) => v.komodo !== undefined && stripV(String(v.komodo)) === stripV(tag));

/** Та же major.minor, что у какой-либо проверенной версии: только такую непроверенную версию можно поставить с подтверждением. */
export const isKomodoSameMinor = (tag: string, c = loadControllerCompat()): boolean => {
  const mm = (v: string) => stripV(String(v)).split('.').slice(0, 2).join('.');
  return c.verified.some((v) => v.komodo !== undefined && mm(String(v.komodo)) === mm(tag));
};

/** Версия Komodo, которую ставит установщик. */
export const installerKomodoTag = (c = loadControllerCompat()): string => stripV(String(c.installer_komodo));

/** Образ km (komodo-cli) версии Core по digest из compat.yaml; null: версии или digest cli там нет. */
export function komodoCliImage(version: string, c = loadControllerCompat()): string | null {
  const digest = c.verified.find((v) => v.komodo !== undefined && stripV(String(v.komodo)) === stripV(version))?.images?.cli;
  return digest ? `${c.sources.komodo.images.cli}:${stripV(version)}@${digest}` : null;
}

/** То же, но с понятным отказом: нужно для копии и восстановления контроллера. */
export function requireKomodoCliImage(version: string, c = loadControllerCompat()): string {
  const img = komodoCliImage(version, c);
  if (!img) throw new Error(`Версии Komodo ${version} нет в installer/compat.yaml (или у неё нет digest образа cli): копия и восстановление контроллера утилитой km этой версии невозможны. Добавьте версию в compat.yaml.`);
  return img;
}

/** Записанная версия Komodo контроллера: после обновления из настройки (её ставит процедура), иначе версия установщика. Фактическую даёт GetVersion. */
export const controllerKomodoTag = (db: Db): string => getSetting(db, 'controller.komodo_tag') ?? installerKomodoTag();

/**
 * Образ km под фактическую версию Core: GetVersion служебным ключом; если запрос не удался (права ключа на GetVersion на стенде не проверены) —
 * записанная версия. Версии нет в compat — Error с причиной.
 */
export async function resolveKmImage(db: Db, client: { getVersion(): Promise<{ version: string }> }): Promise<{ image: string; version: string; source: 'api' | 'recorded' }> {
  let version: string;
  let source: 'api' | 'recorded' = 'api';
  try {
    version = stripV((await client.getVersion()).version);
  } catch {
    version = controllerKomodoTag(db);
    source = 'recorded';
  }
  return { image: requireKomodoCliImage(version), version, source };
}
