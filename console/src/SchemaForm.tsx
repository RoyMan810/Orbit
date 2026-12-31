import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type CoreForm from '@rjsf/core';
import { Form, Templates } from '@rjsf/mantine';
import { Button } from '@mantine/core';
import validator from './validator.ts';
import { englishStringTranslator, TranslatableString, type BaseInputTemplateProps, type FieldErrorProps, type IconButtonProps, type ObjectFieldTemplateProps, type RJSFSchema } from '@rjsf/utils';
import { api } from './api.ts';
import { applyOptions, dropSecretErrors, hideMarkers, restoreMarkers, ruFormError, secretUiSchema } from './lib.ts';
import { text } from './text.ts';
import type { IconName } from './ui/icons.ts';
import { Hint, Ic, IconButton, Notice } from './ui/ui.tsx';
import c from './SchemaForm.module.css';

const t = text.form;

type ButtonProps = Pick<IconButtonProps, 'onClick' | 'disabled'>;
// свои кнопки: у темы другой набор иконок, а подписи английские
const icon = (name: IconName, label: string) => ({ onClick, disabled }: ButtonProps) => <IconButton icon={name} label={label} disabled={disabled} onClick={onClick as () => void} />;
const AddButton = ({ onClick, disabled }: ButtonProps) => <Button type="button" leftSection={<Ic name="add" />} disabled={disabled} onClick={onClick}>{t.add}</Button>;

/** Очищенное числовое поле Mantine отдаёт пустой строкой, схема ждёт отсутствие значения. */
const ThemeInput = Templates.BaseInputTemplate!;
const BaseInput = (p: BaseInputTemplateProps) => <ThemeInput {...p} onChange={(v: unknown) => p.onChange(v === '' ? p.options.emptyValue : v)} />;

/** Ошибку поля показывает сам ввод; у объектов и списков ввода нет, тема их ошибки прячет. */
function FieldErrors({ errors, schema }: FieldErrorProps) {
  const items = schema.items as RJSFSchema | undefined;
  const container = schema.type === 'object' || (schema.type === 'array' && !(schema.uniqueItems && items?.enum));
  return errors?.length && container ? <ul role="alert" className={c.errors}>{errors.map((e, i) => <li key={i}>{e}</li>)}</ul> : null;
}
/** Поля схемы в колонках; всё, кроме обязательного без значения по умолчанию, под «Редкие параметры». */
function Fields(p: ObjectFieldTemplateProps) {
  const { primary, folded } = p.registry.formContext as { primary?: string[]; folded?: boolean };
  const [open, setOpen] = useState(!folded);
  const id = useId();
  if (!primary || p.fieldPathId.path.length) return <ThemeObject {...p} />;
  const shown = p.properties.filter((x) => !x.hidden);
  const rare = shown.filter((x) => !primary.includes(x.name));
  // в скрытом блоке ошибка не была бы видна
  const wrong = rare.some((x) => Object.keys((p.errorSchema as Record<string, object> | undefined)?.[x.name] ?? {}).length > 0);
  if (wrong && !open) setOpen(true); // и после исправления блок не закроется под руками
  const grid = (list: typeof shown) => <div className={c.grid}>{list.map((x) => <div key={x.name}>{x.content}</div>)}</div>;
  return (
    <>
      {rare.length < shown.length && grid(shown.filter((x) => primary.includes(x.name)))}
      {rare.length > 0 && <>
        <Button type="button" variant="subtle" className={c.toggle} leftSection={<Ic name={open ? 'up' : 'down'} />} disabled={wrong} aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>{text.server.rare}</Button>{wrong && <Hint>{text.server.rareLocked}</Hint>}
        <div id={id} className={c.rare} data-open={open || undefined} inert={!open}><div>{grid(rare)}</div></div>
      </>}
    </>
  );
}
const ThemeObject = Templates.ObjectFieldTemplate!;
const templates = {
  ObjectFieldTemplate: Fields,
  BaseInputTemplate: BaseInput, FieldErrorTemplate: FieldErrors,
  ButtonTemplates: { AddButton, RemoveButton: icon('remove', t.remove), MoveUpButton: icon('up', t.up), MoveDownButton: icon('down', t.down), CopyButton: icon('copy', t.copy), ClearButton: icon('remove', t.clear) },
};
const translate = (s: TranslatableString, params?: string[]) => {
  if (s === TranslatableString.KeyLabel) return t.key;
  if (s === TranslatableString.NewStringDefault) return t.newValue;
  if (s === TranslatableString.YesLabel) return t.yes;
  if (s === TranslatableString.NoLabel) return t.no;
  if (s === TranslatableString.ArrayItemTitle) return t.item;
  if (s === TranslatableString.EmptyArray) return t.emptyArray;
  return englishStringTranslator(s, params);
};

/**
 * Форма параметров по JSON Schema (RJSF). Перед показом запрашивает хук options и подставляет значения как enum/oneOf.
 * Ошибка хука показывается текстом, форма остаётся доступной.
 */
export function SchemaForm(props: { /** Поля, видимые сразу; остальные под «Редкие параметры». Не задано: обычный вид в один столбец */ primary?: string[]; /** «Редкие параметры» сначала свёрнуты. */ folded?: boolean; schema: Record<string, unknown>; module: string; role?: string; server?: string; value: Record<string, unknown> | undefined; onChange: (v: Record<string, unknown>) => void }) {
  const { schema, module, role = '', server = '', primary, folded } = props;
  const id = useId(); // форм на экране несколько: без своего id подписи ведут в поля первой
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
  // RJSF 6.11 при смене схемы без смены данных сбрасывает ошибки и не проверяет заново: неверное значение выглядело бы верным
  const form = useRef<CoreForm>(null);
  useEffect(() => { form.current?.validateForm(); }, [effective]);
  // секреты (writeOnly): в форме без маркеров, при изменении маркеры возвращаются, если поле осталось пустым
  const uiSchema = useMemo(
    () => ({ ...secretUiSchema(schema, props.value, { set: text.form.secretSet, hidden: text.form.secretHidden }), 'ui:submitButtonOptions': { norender: true } }),
    [schema, props.value],
  );
  return (
    <div className={c.form} data-wide={!!primary || undefined} onPointerDownCapture={touch} onKeyDownCapture={touch} onInputCapture={touch} onChangeCapture={touch}>
      {optError && <Notice kind="warn" title={text.form.optionsFailed}>{optError}</Notice>}
      <Form
        ref={form}
        onError={() => {}} // ошибки уже у полей, без обработчика RJSF пишет их в консоль браузера
        idPrefix={id}
        schema={effective}
        formContext={{ primary, folded }}
        validator={validator}
        formData={(hideMarkers(props.value ?? {}) as Record<string, unknown>)}
        onChange={(e) => touched.current && props.onChange(restoreMarkers(e.formData ?? {}, props.value) as Record<string, unknown>)}
        transformErrors={(errors) => dropSecretErrors(errors, props.value).map(ruFormError)}
        uiSchema={uiSchema}
        liveValidate
        showErrorList={false}
        templates={templates}
        translateString={translate}
        tagName="div"
        experimental_defaultFormStateBehavior={{ constAsDefaults: 'skipOneOf' }}
      />
    </div>
  );
}
