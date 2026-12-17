// Проверенные версии компонентов контроллера: installer/compat.yaml (в образе Orbit лежит /app/installer/compat.yaml, Dockerfile).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

export const COMPAT_FILE = resolve(import.meta.dirname, '../../../installer/compat.yaml');
export const CONTROLLER_MODULE = 'controller';
const stripV = (t: string) => t.replace(/^v/, '');

export interface ControllerCompat {
  verified: { komodo?: string }[];
  sources: { komodo: { github: string; images: { core: string; periphery: string } } };
}

export const loadControllerCompat = (file = COMPAT_FILE): ControllerCompat => parse(readFileSync(file, 'utf8')) as ControllerCompat;

/** Версия Komodo проверена (стенд): есть в verified. Непроверенная ставится только явным флагом. */
export const isKomodoVerified = (tag: string, c = loadControllerCompat()): boolean => c.verified.some((v) => v.komodo !== undefined && stripV(String(v.komodo)) === stripV(tag));
