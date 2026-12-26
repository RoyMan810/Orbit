import { Ajv, type ErrorObject } from 'ajv';
import addFormatsModule from 'ajv-formats';

// CJS-пакет: под NodeNext тип default-импорта оборачивает функцию, во время работы это сама функция
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;

/** Ajv с форматами (ipv4, ipv6, hostname, uri...). lenient: strict выключен, нужен схемам модулей (в них ключи ui:*). */
/** useDefaults: подставляет `default` из схемы в проверяемые данные (меняет их на месте: передавайте копию). */
export function createAjv(lenient = false, useDefaults = false): Ajv {
  const ajv = new Ajv({ allErrors: true, allowUnionTypes: true, ...(lenient ? { strict: false } : {}), ...(useDefaults ? { useDefaults: true } : {}) });
  addFormats(ajv);
  return ajv;
}

/** Ошибка ajv по-русски; незнакомое правило остаётся текстом ajv. */
export function ajvText(e: Pick<ErrorObject, 'keyword' | 'params' | 'message'>): string {
  const p = e.params as Record<string, unknown>;
  switch (e.keyword) {
    case 'additionalProperties': return `лишнее поле "${p.additionalProperty}"`;
    case 'required': return `нет обязательного поля "${p.missingProperty}"`;
    case 'pattern': return `значение не подходит под формат ${p.pattern}`;
    case 'minimum': return `значение должно быть не меньше ${p.limit}`;
    case 'maximum': return `значение должно быть не больше ${p.limit}`;
    case 'minLength': return `нужно символов не меньше ${p.limit}`;
    case 'maxLength': return `нужно символов не больше ${p.limit}`;
    case 'maxItems': return `нужно элементов не больше ${p.limit}`;
    case 'minItems': return `нужно элементов не меньше ${p.limit}`;
    case 'minProperties': return `нужно записей не меньше ${p.limit}`;
    case 'uniqueItems': return 'значения не должны повторяться';
    case 'type': return `неверный тип значения, нужен ${p.type}`;
    case 'enum': return `допустимы только значения: ${(p.allowedValues as unknown[]).join(', ')}`;
    default: return e.message ?? 'ошибка';
  }
}
