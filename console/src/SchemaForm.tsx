import { useEffect, useMemo, useRef, useState } from 'react';
import Form from '@rjsf/core';
import validator from '@rjsf/validator-ajv8';
import type { RJSFSchema } from '@rjsf/utils';
import { api } from './api.ts';
import { applyOptions } from './lib.ts';
import { text } from './text.ts';

/**
 * Форма параметров по JSON Schema (RJSF). Перед показом запрашивает хук options (CR-18) и подставляет значения как enum/oneOf.
 * Ошибка хука показывается текстом, форма остаётся доступной.
 */
export function SchemaForm(props: { schema: Record<string, unknown>; module: string; role?: string; server?: string; value: Record<string, unknown> | undefined; onChange: (v: Record<string, unknown>) => void }) {
  const { schema, module, role = '', server = '' } = props;
  const [options, setOptions] = useState<Record<string, unknown>>({});
  const [optError, setOptError] = useState<string | null>(null);
  // RJSF сообщает onChange уже при показе (подставляет default из схемы); до действия пользователя черновик не трогаем, иначе он «изменён» без правок.
  const touched = useRef(false);
  const touch = () => {
    touched.current = true;
  };

  useEffect(() => {
    let alive = true;
    api<{ options: Record<string, unknown> }>(`/api/modules/${encodeURIComponent(module)}/options?role=${encodeURIComponent(role)}&server=${encodeURIComponent(server)}`).then(
      (d) => alive && setOptions(d.options),
      (e: Error) => alive && setOptError(e.message),
    );
    return () => {
      alive = false;
    };
  }, [module, role, server]);

  const effective = useMemo(() => applyOptions(schema, options) as RJSFSchema, [schema, options]);
  return (
    <div onPointerDownCapture={touch} onKeyDownCapture={touch} onInputCapture={touch} onChangeCapture={touch}>
      {optError && <p role="alert">{text.modules.optionsFailed}: {optError}</p>}
      <Form
        schema={effective}
        validator={validator}
        formData={props.value ?? {}}
        onChange={(e) => touched.current && props.onChange((e.formData ?? {}) as Record<string, unknown>)}
        uiSchema={{ 'ui:submitButtonOptions': { norender: true } }}
        liveValidate
        showErrorList={false}
      />
    </div>
  );
}
