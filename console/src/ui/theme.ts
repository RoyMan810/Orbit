import { Alert, createTheme, Fieldset, Modal, NumberInput, PasswordInput, Table, Tooltip, type CSSVariablesResolver, type MantineColorsTuple, type VariantColorsResolver } from '@mantine/core';
import { text } from '../text.ts';
import classes from './theme.module.css';

// Настоящие цвета живут в tokens.css и меняются с темой; Mantine требует кортеж из десяти значений
const tuple = (name: string) => Array.from({ length: 10 }, () => `var(--${name})`) as unknown as MantineColorsTuple;

/** Кнопки: filled = главное действие, default = обычное, subtle = второстепенное. color: action или fail. */
const variantColorResolver: VariantColorsResolver = ({ variant, color }) => {
  // без color Mantine подставляет основной цвет: у обычной кнопки он значит «нейтральная»
  const own = color === 'fail' || color === 'draft';
  const c = own ? color : 'action';
  if (variant === 'filled') return { background: `var(--${c})`, hover: c === 'action' ? 'var(--action-hover)' : `color-mix(in srgb, var(--${c}) 88%, var(--ink))`, color: c === 'fail' ? 'var(--on-fail)' : c === 'draft' ? 'var(--sheet)' : 'var(--on-action)', border: '1px solid transparent' };
  if (variant === 'subtle' || variant === 'transparent') return { background: 'transparent', hover: 'color-mix(in srgb, var(--ink) 8%, transparent)', color: own ? `var(--${c})` : 'var(--ink)', border: '1px solid transparent' };
  return { background: 'var(--raised)', hover: 'var(--raised)', color: own ? `var(--${c})` : 'var(--ink)', border: `1px solid var(--${own ? c : 'edge'})` };
};

export const theme = createTheme({
  fontFamily: 'var(--font-text)',
  fontFamilyMonospace: 'var(--font-mono)',
  headings: {
    fontFamily: 'var(--font-head)', fontWeight: '700',
    sizes: { h1: { fontSize: '30px', lineHeight: '36px' }, h2: { fontSize: '21px', lineHeight: '28px' }, h3: { fontSize: '17px', lineHeight: '24px' }, h4: { fontSize: '15px', lineHeight: '20px' } },
  },
  fontSizes: { xs: '12px', sm: '14px', md: '14px', lg: '17px', xl: '21px' },
  lineHeights: { xs: '16px', sm: '20px', md: '20px', lg: '24px', xl: '28px' },
  spacing: { xs: '6px', sm: '10px', md: '16px', lg: '24px', xl: '36px' },
  radius: { xs: '3px', sm: '4px', md: '6px', lg: '8px', xl: '18px' },
  defaultRadius: 'sm',
  colors: { action: tuple('action'), fail: tuple('fail'), draft: tuple('draft') },
  primaryColor: 'action',
  variantColorResolver,
  respectReducedMotion: true,
  cursorType: 'pointer',
  components: {
    Button: { defaultProps: { variant: 'default', size: 'sm' }, classNames: { root: classes.button } },
    ActionIcon: { defaultProps: { variant: 'subtle', size: 32 } },
    Tooltip: Tooltip.extend({ defaultProps: { openDelay: 300, events: { hover: true, focus: true, touch: false } }, classNames: { tooltip: classes.tooltip } }),
    Modal: Modal.extend({ defaultProps: { centered: true, size: 560, padding: 24, radius: 'lg' }, classNames: { content: classes.modal, header: classes.modalHeader, title: classes.modalTitle } }),
    Table: Table.extend({ defaultProps: { verticalSpacing: 9, horizontalSpacing: 12 }, classNames: { table: classes.table, th: classes.th, td: classes.td } }),
    Fieldset: Fieldset.extend({ classNames: { root: classes.fieldset, legend: classes.legend } }),
    Alert: Alert.extend({ classNames: { root: classes.alert } }),
    // без поджатия к границам: значение не меняется молча, ошибку показывает проверка
    NumberInput: NumberInput.extend({ defaultProps: { hideControls: true, clampBehavior: 'none' } }),
    PasswordInput: PasswordInput.extend({ defaultProps: { visibilityToggleButtonProps: { 'aria-label': text.ui.showPassword, tabIndex: 0 } } }),
    InputWrapper: { classNames: { label: classes.label, description: classes.description, error: classes.error } },
    Checkbox: { classNames: { input: classes.check, icon: classes.checkIcon } },
    Radio: { classNames: { input: classes.check, icon: classes.checkIcon } },
    Popover: { classNames: { dropdown: classes.dropdown } },
    Combobox: { classNames: { dropdown: classes.dropdown } },
    Input: { classNames: { input: classes.input } },
  },
});

/** Переменные Mantine, которые компоненты читают мимо variantColorResolver. */
export const cssVariables: CSSVariablesResolver = () => {
  const v = {
    '--mantine-color-body': 'var(--sheet)', '--mantine-color-text': 'var(--ink)', '--mantine-color-dimmed': 'var(--ink-2)', '--mantine-color-placeholder': 'var(--ink-2)',
    '--mantine-color-anchor': 'var(--action)', '--mantine-color-error': 'var(--fail)', '--mantine-color-bright': 'var(--ink)',
    '--mantine-color-default': 'var(--raised)', '--mantine-color-default-hover': 'color-mix(in srgb, var(--ink) 6%, var(--raised))', '--mantine-color-default-color': 'var(--ink)', '--mantine-color-default-border': 'var(--edge)',
    '--mantine-color-disabled': 'var(--unknown-soft)', '--mantine-color-disabled-color': 'var(--ink-2)', '--mantine-color-disabled-border': 'var(--rule)',
    '--mantine-primary-color-filled': 'var(--action)', '--mantine-primary-color-filled-hover': 'var(--action-hover)', '--mantine-primary-color-contrast': 'var(--on-action)', '--mantine-primary-color-light': 'var(--action-soft)', '--mantine-primary-color-light-color': 'var(--action)',
    '--mantine-color-action-filled': 'var(--action)', '--mantine-color-action-light': 'var(--action-soft)', '--mantine-color-action-light-color': 'var(--action)', '--mantine-color-action-outline': 'var(--action)',
  };
  return { variables: {}, light: v, dark: v };
};
