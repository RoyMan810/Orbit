import { Ajv } from 'ajv';
import addFormatsModule from 'ajv-formats';

// CJS-пакет: под NodeNext тип default-импорта оборачивает функцию, во время работы это сама функция
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;

/** Ajv с форматами (ipv4, ipv6, hostname, uri...). lenient: strict выключен, нужен схемам модулей (в них ключи ui:*). */
export function createAjv(lenient = false): Ajv {
  const ajv = new Ajv({ allErrors: true, ...(lenient ? { strict: false } : {}) });
  addFormats(ajv);
  return ajv;
}
