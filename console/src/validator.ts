// Проверка форм RJSF без eval: AJV (@rjsf/validator-ajv8) компилирует схемы через new Function, а CSP Orbit это запрещает.
// @cfworker/json-schema обходит схему интерпретатором. Решающая проверка всё равно на сервере.
import { Validator, type OutputUnit, type Schema } from '@cfworker/json-schema';
import { toErrorSchema, type RJSFSchema, type RJSFValidationError, type ValidatorType } from '@rjsf/utils';

/** Обёртки над ошибками вложенных значений: сама ошибка приходит отдельно. */
const WRAPPERS = new Set(['$ref', 'allOf', 'if', 'properties', 'patternProperties', 'items', 'prefixItems', 'additionalItems', 'false']);

/** additionalProperties это обёртка, если под ней своя ошибка вложенного значения; при `additionalProperties: false` это сама ошибка. */
const isWrapper = (e: OutputUnit, next?: OutputUnit) => WRAPPERS.has(e.keyword) || (e.keyword === 'additionalProperties' && next?.keyword !== 'false');

function run(schema: RJSFSchema, data: unknown): OutputUnit[] {
  // копия: библиотека дописывает в объекты схемы служебные свойства
  // пустые поля RJSF передаёт как undefined, библиотека на них бросает: через JSON их просто нет, как у AJV
  const json = data === undefined ? null : (JSON.parse(JSON.stringify(data)) as unknown);
  return new Validator(structuredClone(schema) as Schema, '7', false).validate(json).errors;
}

function toError({ keyword, instanceLocation, keywordLocation, error }: OutputUnit): RJSFValidationError {
  const path = instanceLocation.split('/').slice(1).map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let property = path.map((p) => `.${p}`).join('');
  let message = error;
  const params: Record<string, string> = {};
  const missing = keyword === 'required' ? /property "(.*)"\.$/.exec(error)?.[1] : undefined;
  if (missing !== undefined) {
    params.missingProperty = missing;
    property = property ? `${property}.${missing}` : missing;
    message = `must have required property '${missing}'`;
  }
  return { name: keyword, property, message, params, stack: `${property} ${message}`.trim(), schemaPath: keywordLocation };
}

const validator: ValidatorType = {
  validateFormData(formData, schema, _customValidate, transformErrors, uiSchema) {
    let errors: RJSFValidationError[];
    try {
      errors = run(schema, formData).filter((e, i, all) => !isWrapper(e, all[i + 1])).map(toError);
    } catch (e) {
      errors = [{ stack: (e as Error).message }];
    }
    if (transformErrors) errors = transformErrors(errors, uiSchema);
    return { errors, errorSchema: toErrorSchema(errors) };
  },
  // выбор веток oneOf/anyOf/if; $ref на definitions корневой схемы
  isValid(schema, formData, rootSchema) {
    try {
      return run(typeof schema === 'object' ? { definitions: rootSchema.definitions, $defs: rootSchema.$defs, ...schema } : schema, formData).length === 0;
    } catch {
      return false;
    }
  },
  rawValidation<Result>(schema: RJSFSchema, formData?: unknown) {
    try {
      return { errors: run(schema, formData) as Result[] };
    } catch (e) {
      return { validationError: e as Error };
    }
  },
};

export default validator;
