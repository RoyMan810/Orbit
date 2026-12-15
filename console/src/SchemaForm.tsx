import { useEffect, useMemo, useRef, useState } from 'react';
import Form from '@rjsf/core';
import validator from '@rjsf/validator-ajv8';
import type { IconButtonProps, RJSFSchema } from '@rjsf/utils';
import { api } from './api.ts';
import { applyOptions, dropSecretErrors, hideMarkers, restoreMarkers, secretUiSchema } from './lib.ts';
import { text } from './text.ts';

/**
 * Форма параметров по JSON Schema (RJSF). Перед показом запрашивает хук options (CR-18) и подставляет значения как enum/oneOf.
 * Ошибка хука показывается текстом, форма остаётся доступной.
 */
// Кнопки темы core рисуют значки без текста (шрифта значков в Console нет), поэтому кнопка пустая: подписываем словами
const textButton = (label: string) => (p: IconButtonProps) => <button type="button" id={p.id} className={p.className} onClick={p.onClick} disabled={p.disabled} title={p.title}>{label}</button>;
const buttons = { ButtonTemplates: { AddButton: textButton('Добавить'), RemoveButton: textButton('Убрать'), MoveUpButton: textButton('Выше'), MoveDownButton: textButton('Ниже'), CopyButton: textButton('Копировать') } };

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
  // секреты (writeOnly): в форме без маркеров, при изменении маркеры возвращаются, если поле осталось пустым
  const uiSchema = useMemo(
    () => ({ ...secretUiSchema(schema, props.value, { set: text.modules.secretSet, hidden: text.modules.secretHidden }), 'ui:submitButtonOptions': { norender: true } }),
    [schema, props.value],
  );
  return (
    <div onPointerDownCapture={touch} onKeyDownCapture={touch} onInputCapture={touch} onChangeCapture={touch}>
      {optError && <p role="alert">{text.modules.optionsFailed}: {optError}</p>}
      <Form
        schema={effective}
        validator={validator}
        formData={(hideMarkers(props.value ?? {}) as Record<string, unknown>)}
        onChange={(e) => touched.current && props.onChange(restoreMarkers(e.formData ?? {}, props.value) as Record<string, unknown>)}
        transformErrors={(errors) => dropSecretErrors(errors, props.value)}
        uiSchema={uiSchema}
        liveValidate
        showErrorList={false}
        templates={buttons}
        experimental_defaultFormStateBehavior={{ constAsDefaults: 'skipOneOf' }}
      />
    </div>
  );
}
