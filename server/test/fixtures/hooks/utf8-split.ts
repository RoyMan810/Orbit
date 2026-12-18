// Фикстура runner: буква «ж» (2 байта UTF-8) разрезана между двумя записями в stdout, то есть между блоками данных.
const bytes = Buffer.from(JSON.stringify({ status: 'ok', message: 'ж'.repeat(40_000) }));
const cut = bytes.indexOf(Buffer.from('ж')) + 1;
process.stdout.write(bytes.subarray(0, cut));
await new Promise((r) => setTimeout(r, 50));
process.stdout.write(bytes.subarray(cut));
