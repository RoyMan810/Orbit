import { describe, expect, it } from 'vitest';
import { scanSource, textProblems } from './message-check.ts';

describe('проверка текстов замечаний', () => {
  it.each([
    'add(`Неверный параметр modules.${id}.config.port.`)',
    'add(`Смените порт (servers[${si}].role_config.${id}.node_port).`)',
    "add('Укажите bridge_port или allow_from.')",
    'add(`Правило R${n}: смотрите links[${i}].to.`)',
  ])('ловит в исходнике: %s', (code) => expect(scanSource(code)).toHaveLength(1));
  it('пути-аргументы и обычные тексты не трогает', () => expect(scanSource("add(`servers[${si}].address`, `Порт ${port} занят.`, 'Откройте /opt/app на сервере.')")).toEqual([]));
  it('ловит имя поля в готовом тексте', () => expect(textProblems([{ message: 'm', hint: 'Укажите bridge_port.' }], [])).toHaveLength(1));
});
