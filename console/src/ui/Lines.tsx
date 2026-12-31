import { useState } from 'react';
import { Textarea } from '@mantine/core';
import { parseLines } from '../lib.ts';

/** Список по строке на значение. Набранный текст хранится как есть (пустая строка после Enter не пропадает), наружу идёт разобранный список. */
export function Lines({ value, onChange, label, description }: { value: string[]; onChange: (v: string[]) => void; label: string; description?: string }) {
  const [raw, setRaw] = useState('');
  const shown = parseLines(raw).join('\n') === value.join('\n') ? raw : value.join('\n');
  return <Textarea maw={560} rows={3} label={label} description={description} value={shown} onChange={(e) => { setRaw(e.target.value); onChange(parseLines(e.target.value)); }} />;
}
