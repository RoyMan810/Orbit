import { expect, test, type Page, type Route } from '@playwright/test';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
// у пункта может быть отметка: «Мониторинг, открытых сбоев: 1»
const sections = (page: Page) => page.getByRole('navigation', { name: 'Разделы' });
const menu = (page: Page, name: string) => sections(page).getByRole('link', { name: new RegExp(`^${name}( |$)`) });

/** Обещание, которое тест выполняет сам: держит ответ сервера. */
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function enterPassword(page: Page) {
  await page.getByRole('textbox', { name: 'Имя' }).fill('admin');
  await page.getByLabel('Пароль', { exact: true }).fill('password');
  await button(page, 'Войти').click();
}
async function enterCode(page: Page, code: string) {
  await page.getByLabel('Код из приложения').fill(code);
  await button(page, 'Подтвердить').click();
}
async function login(page: Page) {
  await page.goto('/');
  await enterPassword(page);
  await enterCode(page, '123456');
  await expect(page.getByRole('navigation')).toBeVisible();
}

const REVIEW = 'Проверить и применить';
const bar = (page: Page) => page.getByRole('region', { name: 'Изменения' });
const planWindow = (page: Page) => page.getByRole('dialog').filter({ hasNot: page.getByRole('button', { name: 'Подтверждаю, применить' }) });
const confirm = (page: Page) => page.getByRole('button', { name: 'Подтверждаю, применить' });
const panelField = (page: Page) => card(page, 'test-panel').getByLabel('Домен');
const panelDomain = async (page: Page) => ((await (await page.request.get('/api/draft')).json()) as { topology: { domains: Record<string, string> } }).topology.domains.panel;

const card = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const strip = (page: Page) => page.getByRole('navigation', { name: 'Серверы', exact: true });
/** Страница сервера main без перезагрузки: черновик в памяти цел. */
async function openMain(page: Page) {
  await menu(page, 'Серверы').click();
  await strip(page).getByRole('link', { name: /^main/ }).click();
  await expect(page).toHaveURL(/\/servers\/main$/);
}
/** Черновик без правок, что бы ни сохранили тесты до этого. */
const noEdits = (page: Page) => page.route('**/api/draft', async (route) => {
  if (route.request().method() !== 'GET') return route.continue();
  const d = (await (await route.fetch()).json()) as { applied: unknown };
  await route.fulfill({ json: { ...d, topology: d.applied, issues: [] } });
});
/** План без правок: полосы нет, его открывает «Журнал». */
async function checkServers(page: Page) {
  await menu(page, 'Журнал').click();
  await button(page, 'Проверить серверы').click();
}

/** Заглушка Komodo применяет мгновенно: процедура в журнале остаётся идущей, а её ход держит gate, как на настоящих серверах. */
async function holdApply(page: Page) {
  const held = gate();
  await page.route('**/api/journal', async (route) => {
    const j = (await (await route.fetch()).json()) as { procedures: { kind: string; status: string }[] };
    j.procedures.find((p) => p.kind === 'apply')!.status = 'running';
    await route.fulfill({ json: j });
  });
  await page.route('**/api/procedures/*/events', async (route) => { await held.promise; await route.continue(); });
  return { resolve: async () => { held.resolve(); await page.unroute('**/api/journal'); } };
}

/** У фикстур нет сервисов с входом: test-panel получает его подменой ответов. broken: имя пока не читается. */
async function withLogin(page: Page, broken: () => boolean = () => false) {
  await page.route('**/api/modules', async (route) => {
    const list = (await (await route.fetch()).json()) as { id: string; roles: { has_login: boolean }[] }[];
    list.find((m) => m.id === 'test-panel')!.roles[0].has_login = true;
    await route.fulfill({ json: list });
  });
  await page.route('**/api/servers/main/login/test-panel', (route) => {
    if (route.request().method() === 'POST') return route.fulfill({ json: { username: 'orbit-admin', password: 'example-password' } });
    return broken() ? route.fulfill({ status: 502, json: { message: 'Komodo не ответил' } }) : route.fulfill({ json: { username: 'orbit-admin' } });
  });
}
/** Черновик перечитывают после применения: до ответа «блока нет» ничего не доказывает. */
const reread = (page: Page) => page.waitForResponse((r) => r.url().endsWith('/api/draft') && r.request().method() === 'GET');
/** «Обновить план» и ответ про домены: до него предупреждения нет само собой. */
async function recheck(page: Page) {
  const answer = page.waitForResponse('**/api/domain/check');
  await button(page, 'Обновить план').click();
  await answer;
  await expect(planWindow(page).getByText('Проверяю, куда указывает')).toHaveCount(0);
}
const ready = (page: Page) => planWindow(page).getByRole('heading', { name: 'Готово: test-panel' });

test('вход с паролем и кодом, неверный код показывает ошибку', async ({ page }) => {
  await page.goto('/');
  await enterPassword(page);
  await enterCode(page, '000000');
  await expect(page.getByRole('alert')).toContainText('Код не принят');
  await enterPassword(page);
  await enterCode(page, '123456');
  await expect(page.getByRole('button', { name: 'Выйти' })).toBeVisible();
});

test('домен панели: правка, план с различиями, подтверждение, применение, итог', async ({ page }) => {
  await withLogin(page);
  let dns: { status?: number; json: unknown } = { json: { state: 'ok', found: ['203.0.113.10'] } };
  await page.route('**/api/domain/check', (route) => route.fulfill(dns));
  await login(page);
  const result = planWindow(page).getByRole('status').filter({ hasText: 'Применено' });

  // первое развёртывание засеянного черновика: ничего не перезапускает, подтверждения нет
  await expect(bar(page)).toContainText('Добавлен сервер: main');
  await button(page, REVIEW).click();
  // окно закрыто во время применения: итог открывается с полосы, и блок входа в нём есть
  const held = gate();
  await page.route('**/api/procedures/*/events', async (route) => { await held.promise; await route.continue(); });
  await button(page, 'Применить').click();
  await expect(planWindow(page)).toContainText('Жду первый шаг');
  await page.keyboard.press('Escape');
  held.resolve();
  await button(page, 'Показать итог').click();
  await page.unroute('**/api/procedures/*/events');
  await expect(result).toBeVisible();
  await expect(ready(page)).toBeVisible();
  await expect(planWindow(page)).toContainText('orbit-admin');
  await expect(planWindow(page).getByRole('link', { name: 'Открыть' })).toHaveAttribute('href', /^https:\/\/.+/);
  await expect(planWindow(page)).not.toContainText('example-password');
  await planWindow(page).getByRole('button', { name: 'Показать', exact: true }).click();
  await expect(planWindow(page)).toContainText('example-password');
  await planWindow(page).getByRole('button', { name: 'Скрыть', exact: true }).click();
  await expect(planWindow(page)).not.toContainText('example-password');
  await expect(planWindow(page)).toContainText('Смена пароля в самой панели');
  // закрытие одно: крестик и Esc
  await expect(button(page, 'Закрыть')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(planWindow(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
  await expect(bar(page)).toHaveCount(0);

  await openMain(page);
  await panelField(page).fill('p2.example.com');
  await expect(bar(page)).toContainText('Не применено: 1');
  dns = { json: { state: 'other', found: ['198.51.100.9'] } };
  await button(page, REVIEW).click();
  const warning = planWindow(page).getByRole('alert').filter({ hasText: 'p2.example.com' });
  await expect(warning).toContainText('Указывает на другой адрес: 198.51.100.9');
  await expect(warning).toContainText('исправьте запись у регистратора домена');
  // предупреждение не запрет
  await expect(button(page, 'Применить')).toBeEnabled();
  await page.keyboard.press('Escape');
  // не проверенный домен тоже не считается хорошим
  dns = { status: 502, json: { message: 'DNS не ответил' } };
  await button(page, REVIEW).click();
  await expect(warning).toContainText('узнать не удалось');
  // запись исправили: «Обновить план» проверяет заново и после сбоя, и после «другого адреса»
  dns = { json: { state: 'ok', found: ['203.0.113.10'] } };
  await recheck(page);
  await expect(warning).toHaveCount(0);
  dns = { json: { state: 'other', found: ['198.51.100.9'] } };
  await button(page, 'Обновить план').click();
  await expect(warning).toContainText('198.51.100.9');
  dns = { json: { state: 'ok', found: ['203.0.113.10'] } };
  await recheck(page);
  await expect(warning).toHaveCount(0);
  // раскрываем первое различие, где есть новый домен
  await page.locator('details', { hasText: '+domain: p2.example.com' }).first().getByText('Что изменится', { exact: true }).click();
  await expect(page.getByText('+domain: p2.example.com', { exact: true })).toBeVisible();
  await button(page, 'Применить').click();
  await expect(page.getByRole('dialog', { name: 'Применить план с опасными шагами?' })).toContainText('main-test-panel');
  // Esc относится к вопросу, а не к окну под ним
  await page.keyboard.press('Escape');
  await expect(confirm(page)).toHaveCount(0);
  await expect(button(page, 'Применить')).toBeVisible();
  await button(page, 'Применить').click();
  await confirm(page).click();
  await expect(result).toBeVisible();
  // обычная правка ничего нового не поставила
  await expect(ready(page)).toHaveCount(0);
  // «Применить» исчезла вместе с фокусом: он на итоге, а не на странице
  await expect(planWindow(page).locator(':focus')).toContainText('Применено успешно');
  await button(page, 'Закрыть').click();
  // окно закрылось на том же экране
  await expect(page).toHaveURL(/\/servers\/main$/);
  await expect(panelField(page)).toHaveValue('p2.example.com');
});

test('ввод не принимается, пока черновик сохраняется', async ({ page }) => {
  await login(page);
  await openMain(page);
  await panelField(page).fill('p4.example.com');
  const held = gate();
  await page.route('**/api/draft?*', async (route) => {
    if (route.request().method() === 'PUT') await held.promise;
    await route.continue();
  });
  await button(page, REVIEW).click();
  await expect(page.locator('main')).toHaveAttribute('inert', '');
  // фокус внутри окна
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[role=dialog]'))).toBe(true);
  await page.keyboard.type('x');
  held.resolve();
  await expect(button(page, 'Применить')).toBeVisible();
  await expect(page.locator('main')).not.toHaveAttribute('inert', '');
  await page.keyboard.press('Escape');
  await expect(panelField(page)).toHaveValue('p4.example.com');
  await expect(button(page, REVIEW)).toBeFocused();
});

test('оборванный ответ на применение: исход неизвестен и виден ход', async ({ page }) => {
  await login(page);
  // /plan открывает окно поверх Обзора
  await page.goto('/plan');
  await expect(button(page, 'Применить')).toBeVisible();
  await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toBeVisible();
  // сервер принял запрос, ответ не дошёл
  await page.route('**/api/apply', async (route) => { await route.fetch(); await route.abort('connectionreset'); });
  const held = await holdApply(page);
  await button(page, 'Применить').click();
  await confirm(page).click();
  await expect(page.getByText('Ответ на запуск не получен: исход неизвестен')).toBeVisible();
  await expect(page.getByText('Жду первый шаг…')).toBeVisible();
  await expect(button(page, 'Применить')).toHaveCount(0);
  await held.resolve();
  await expect(planWindow(page).getByRole('status').filter({ hasText: 'Применено' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(planWindow(page)).toHaveCount(0);
  await expect(page).toHaveURL(/8899\/$/);
});

test('правка переживает переход между экранами, «Отменить» после вопроса возвращает прежнее', async ({ page }) => {
  await login(page);
  await openMain(page);
  const before = await panelField(page).inputValue();
  await panelField(page).fill('kept.example.com');
  await menu(page, 'Обновления').click();
  await expect(bar(page)).toContainText('Не применено: 1');
  await openMain(page);
  await expect(panelField(page)).toHaveValue('kept.example.com');
  await button(page, 'Отменить').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Оставить' }).click();
  await expect(panelField(page)).toHaveValue('kept.example.com');
  await button(page, 'Отменить').click();
  await button(page, 'Отменить изменения').click();
  await expect(panelField(page)).toHaveValue(before);
  await expect(bar(page)).toHaveCount(0);
  // уже сохранённое, но не применённое, отменяется так же
  await panelField(page).fill('kept.example.com');
  await button(page, REVIEW).click();
  await expect(button(page, 'Применить')).toBeVisible();
  await page.keyboard.press('Escape');
  expect(await panelDomain(page)).toBe('kept.example.com');
  await button(page, 'Отменить').click();
  await button(page, 'Отменить изменения').click();
  await expect(panelField(page)).toHaveValue(before);
  await expect(bar(page)).toHaveCount(0);
  expect(await panelDomain(page)).toBe(before);
});

test('ошибка проверки: список в окне со ссылкой на экран поля', async ({ page }) => {
  await login(page);
  await openMain(page);
  await panelField(page).fill('sub.example.com');
  await menu(page, 'Журнал').click();
  await button(page, REVIEW).click();
  await expect(planWindow(page).getByText('План не построен')).toBeVisible();
  await expect(planWindow(page).getByRole('button', { name: 'Применить', exact: true })).toHaveCount(0);
  await planWindow(page).getByRole('link', { name: 'Перейти к полю' }).first().click();
  await expect(planWindow(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/servers\/main#service-test-(panel|sub)$/);
  await expect(card(page, 'test-panel').getByLabel('Домен')).toHaveValue('sub.example.com');
});

test('черновик сменили в другой вкладке: план не строится, чужое цело, «Перечитать» после вопроса', async ({ page }) => {
  await login(page);
  await openMain(page);
  await expect(panelField(page)).toBeVisible();
  const mine = await panelField(page).inputValue();
  const { topology } = (await (await page.request.get('/api/draft')).json()) as { topology: { domains: Record<string, string> } };
  const other = { ...topology, domains: { ...topology.domains, panel: 'other-tab.example.com' } };
  expect((await page.request.put('/api/draft', { data: other })).ok()).toBe(true);
  // своих правок нет: план по невиданному черновику всё равно не показывается
  await checkServers(page);
  await expect(bar(page)).toContainText('Черновик изменили в другой вкладке');
  await expect(planWindow(page)).toHaveCount(0);
  await openMain(page);
  await panelField(page).fill('mine.example.com');
  await expect(button(page, REVIEW)).toHaveCount(0);
  await button(page, 'Перечитать').click();
  await button(page, 'Оставить').click();
  await expect(panelField(page)).toHaveValue('mine.example.com');
  await button(page, 'Перечитать').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Перечитать' }).click();
  await expect(panelField(page)).toHaveValue('other-tab.example.com');
  // свои правки против чужого сохранения: запись отклонена
  await panelField(page).fill('mine.example.com');
  expect((await page.request.put('/api/draft', { data: topology })).ok()).toBe(true);
  await button(page, REVIEW).click();
  await expect(bar(page)).toContainText('Черновик изменили в другой вкладке');
  await expect(planWindow(page)).toHaveCount(0);
  expect(await panelDomain(page)).toBe(mine);
  await expect(panelField(page)).toHaveValue('mine.example.com');
});

test('применение идёт без окна: ход в полосе, после F5 тоже; новые правки не теряются', async ({ page }) => {
  await login(page);
  await openMain(page);
  await panelField(page).fill('run.example.com');
  await button(page, REVIEW).click();
  await expect(button(page, 'Применить')).toBeVisible();
  const held = await holdApply(page);
  await button(page, 'Применить').click();
  await confirm(page).click();
  await expect(planWindow(page).getByText('Можно закрыть, работа продолжится')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bar(page)).toContainText('Применяется');
  await expect(button(page, REVIEW)).toHaveCount(0);
  await button(page, 'Показать ход').click();
  await expect(planWindow(page).getByRole('listitem').first()).toBeVisible();
  await page.keyboard.press('Escape');

  await page.reload();
  await expect(bar(page)).toContainText('Применяется');
  await button(page, 'Показать ход').click();
  await expect(planWindow(page).getByRole('listitem').first()).toBeVisible();
  await expect(button(page, 'Применить')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await panelField(page).fill('next.example.com');
  await expect(bar(page)).toContainText('Новые правки останутся');

  await held.resolve();
  await expect(bar(page)).toContainText('Применено успешно');
  await expect(panelField(page)).toHaveValue('next.example.com');
  expect(await panelDomain(page)).toBe('run.example.com');
  await button(page, 'Показать итог').click();
  await expect(planWindow(page).getByRole('status').filter({ hasText: 'Применено' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bar(page)).toContainText('Не применено: 1');
  await expect(panelField(page)).toHaveValue('next.example.com');
});

test('коды восстановления в мастере не пропадают по F5 без вопроса', async ({ page }) => {
  const state = { steps: { admin: false, telegram: false, backupKey: false }, backupKeyCreated: false, orbitDomain: 'orbit.example.com', komodoHost: 'komodo.example.com', adminUsername: null, telegram: { chat_id: null } };
  await page.route('**/api/setup/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = path.endsWith('/state') ? state : path.endsWith('/admin') ? { uri: 'otpauth://totp/x', png: '' }
      : path.endsWith('/totp') ? { recoveryCodes: ['code-1', 'code-2'] } : { result: null };
    return route.fulfill({ json });
  });
  await page.goto('/setup');
  await button(page, 'Начать новую установку').click();
  await page.getByRole('textbox', { name: 'Имя' }).fill('admin');
  await page.getByLabel('Пароль', { exact: true }).fill('long-enough-password');
  await page.locator('form button[type=submit]').click();
  await page.locator('form input[autocomplete=one-time-code]').fill('123456');
  await page.locator('form button[type=submit]').click();
  await expect(page.getByText('code-1')).toBeVisible();
  const asked = page.waitForEvent('dialog');
  void page.evaluate(() => location.reload()).catch(() => undefined);
  const dialog = await asked;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();
  await expect(page.getByText('code-1')).toBeVisible();
});

test('связь с ходом применения потеряна: исход неизвестен, «Сверить» подключается снова', async ({ page }) => {
  await login(page);
  await openMain(page);
  await panelField(page).fill('lost.example.com');
  await button(page, REVIEW).click();
  await expect(button(page, 'Применить')).toBeVisible();
  await page.route('**/api/procedures/*/events', (route) => route.abort('connectionreset'));
  await button(page, 'Применить').click();
  await confirm(page).click();
  await expect(planWindow(page).getByText('Связь с ходом применения потеряна')).toBeVisible();
  await expect(button(page, 'Применить')).toHaveCount(0);
  await page.unroute('**/api/procedures/*/events');
  await button(page, 'Сверить').click();
  await expect(planWindow(page).getByRole('status').filter({ hasText: 'Применено' })).toBeVisible();
});

test('применение уже запустили в другой вкладке: второе не начинается, виден ход первого', async ({ page }) => {
  await login(page);
  await openMain(page);
  await panelField(page).fill('second.example.com');
  await button(page, REVIEW).click();
  await expect(button(page, 'Применить')).toBeVisible();
  const held = await holdApply(page);
  await page.route('**/api/apply', (route) => route.fulfill({ status: 409, json: { error: 'apply_running', message: 'Уже идёт применение' } }));
  await button(page, 'Применить').click();
  await confirm(page).click();
  await expect(planWindow(page).getByText('Можно закрыть, работа продолжится')).toBeVisible();
  await held.resolve();
  await expect(planWindow(page).getByRole('status').filter({ hasText: 'Применено' })).toBeVisible();
  await page.unroute('**/api/apply');
  await page.keyboard.press('Escape');
  await button(page, 'Отменить').click();
  await button(page, 'Отменить изменения').click();
  await expect(bar(page)).toHaveCount(0);
});

/** Возвращает черновик к применённому, чтобы следующий тест начал с чистого. */
async function toApplied(page: Page) {
  await page.request.post('/api/draft/discard');
  await expect.poll(async () => { const d = await (await page.request.get('/api/draft')).json(); return JSON.stringify(d.topology.domains) === JSON.stringify(d.applied.domains); }).toBe(true);
}
/** Держит ответ на запрос черновика с этим методом. */
async function holdDraft(page: Page, method: string, url = '**/api/draft**') {
  const held = gate();
  await page.route(url, async (route) => { if (route.request().method() !== method) return route.fallback(); const response = await route.fetch(); await held.promise; await route.fulfill({ response }); });
  return held;
}
const screenLocked = (page: Page) => expect(page.locator('main')).toHaveAttribute('inert', '');
const screenFree = (page: Page) => expect(page.locator('main')).not.toHaveAttribute('inert', '');

test('перечитывание и отмена с долгим ответом: ввод закрыт, новая правка под ответ не попадает', async ({ page }) => {
  await login(page);
  await openMain(page);
  const before = await panelField(page).inputValue();
  await panelField(page).fill('slow.example.com');
  await button(page, REVIEW).click();
  await expect(button(page, 'Применить')).toBeVisible();
  await page.keyboard.press('Escape');
  const discarding = await holdDraft(page, 'POST', '**/api/draft/discard*');
  await button(page, 'Отменить').click();
  await button(page, 'Отменить изменения').click();
  await screenLocked(page);
  discarding.resolve();
  await screenFree(page);
  await expect(panelField(page)).toHaveValue(before);

  const { topology } = await (await page.request.get('/api/draft')).json();
  expect((await page.request.put('/api/draft', { data: { ...topology, domains: { ...topology.domains, panel: 'other-tab.example.com' } } })).ok()).toBe(true);
  await checkServers(page);
  await expect(bar(page)).toContainText('Черновик изменили в другой вкладке');
  await openMain(page);
  // сбой перечитывания виден рядом с предупреждением
  await page.route('**/api/modules', (r) => r.fulfill({ status: 500, json: { message: 'Модули не прочитаны' } }));
  await button(page, 'Перечитать').click();
  await expect(bar(page)).toContainText('Модули не прочитаны');
  await page.unroute('**/api/modules');
  const reading = await holdDraft(page, 'GET');
  await button(page, 'Перечитать').click();
  await screenLocked(page);
  reading.resolve();
  await screenFree(page);
  await expect(panelField(page)).toHaveValue('other-tab.example.com');
  await toApplied(page);
});

test('окно закрыли, пока черновик сохраняется: «Отменить» ждёт сохранения и отменяет его', async ({ page }) => {
  await login(page);
  await openMain(page);
  const before = await panelField(page).inputValue();
  await panelField(page).fill('saving.example.com');
  const saving = await holdDraft(page, 'PUT');
  await button(page, REVIEW).click();
  await screenLocked(page);
  await page.keyboard.press('Escape');
  await expect(planWindow(page)).toHaveCount(0);
  await expect(button(page, 'Отменить')).toBeDisabled();
  await menu(page, 'Журнал').click();
  await screenLocked(page);
  // черновик отличается от применённого: план открывает полоса, второй кнопки нет
  await expect(button(page, 'Проверить серверы')).toHaveCount(0);
  saving.resolve();
  await screenFree(page);
  await button(page, 'Отменить').click();
  await button(page, 'Отменить изменения').click();
  await expect(bar(page)).toHaveCount(0);
  expect(await panelDomain(page)).toBe(before);
});

test('откат сохраняется долго: на другом экране ничего не начать, пока черновик не заменён', async ({ page }) => {
  await login(page);
  const { revisions } = (await (await page.request.get('/api/journal')).json()) as { revisions: { id: number; can_rollback: boolean }[] };
  await page.goto(`/rollback/${revisions.findLast((r) => r.can_rollback)!.id}`);
  const saving = await holdDraft(page, 'PUT');
  await button(page, 'Поместить в черновик').click();
  await screenLocked(page);
  await menu(page, 'Серверы').click();
  await screenLocked(page);
  saving.resolve();
  await screenFree(page);
  await expect(planWindow(page)).toHaveCount(0);
  await openMain(page);
  await expect(panelField(page)).toHaveValue(await panelDomain(page));
  await toApplied(page);
});

test('часть секретов не записана: вместо «ошибок нет» замечания сервера', async ({ page }) => {
  await login(page);
  await openMain(page);
  await panelField(page).fill('partial.example.com');
  await page.route('**/api/draft?*', (route) => route.fulfill({ status: 502, json: {
    error: 'komodo_partial', message: 'Komodo не принял секреты', topology: route.request().postDataJSON(), updated_at: 'x',
    issues: [{ rule: 'schema', severity: 'error', path: 'modules.test-panel.config', message: 'не задано «Токен бота»' }],
  } }));
  await button(page, REVIEW).click();
  await expect(planWindow(page).getByText('Komodo не принял секреты')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('main').getByText('не задано «Токен бота»')).toBeVisible();
});

test('поздний ответ проверки не заменяет более новые замечания', async ({ page }) => {
  await login(page);
  await openMain(page);
  await panelField(page).fill('late.example.com');
  const checking = gate();
  await page.route('**/api/draft/validate', async (route) => { await checking.promise; await route.fulfill({ json: { issues: [] } }); });
  await button(page, 'Отменить').click();
  // ничего не сохранялось: о секретах вопрос не говорит
  await expect(page.getByRole('dialog')).not.toContainText('секрет');
  await button(page, 'Отменить изменения').click();
  await panelField(page).fill('sub.example.com');
  await button(page, REVIEW).click();
  await expect(planWindow(page).getByText('План не построен')).toBeVisible();
  await page.keyboard.press('Escape');
  const issues = page.getByRole('main').getByRole('alert');
  await expect(issues.first()).toBeVisible();
  const answered = page.waitForResponse('**/api/draft/validate');
  checking.resolve();
  await (await answered).finished();
  await page.waitForTimeout(300); // ответ успевает дойти до экрана
  await expect(issues.first()).toBeVisible();
});

test('вопрос об отмене говорит о секретах только после сохранения', async ({ page }) => {
  await login(page);
  await openMain(page);
  await panelField(page).fill('kept.example.com');
  await button(page, REVIEW).click();
  await expect(button(page, 'Применить')).toBeVisible();
  await page.keyboard.press('Escape');
  await button(page, 'Отменить').click();
  await expect(page.getByRole('dialog')).toContainText('секретов');
  await button(page, 'Отменить изменения').click();
  await expect(bar(page)).toHaveCount(0);
});

test('ссылка на поле другого экрана закрывает окно, открывает экран и прокручивает к разделу', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 300 });
  await login(page);
  await menu(page, 'Настройки').click();
  await expect(page.locator('#deadman')).toHaveCount(0);
  await page.route('**/api/plan', (r) => r.fulfill({ status: 422, json: { issues: [{ rule: 'schema', severity: 'error', path: 'notifications.deadman_url', message: 'Адрес не подходит' }] } }));
  await page.locator('#access').getByLabel('Адреса администратора').fill('192.0.2.44');
  await button(page, REVIEW).click();
  await planWindow(page).getByRole('link', { name: 'Перейти к полю' }).click();
  await expect(planWindow(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/monitoring#deadman$/);
  await expect(page.locator('#deadman')).toBeInViewport();
  await page.request.post('/api/draft/discard');
});

test('ответ на запуск и журнал недоступны: «исход неизвестен» переживает закрытие окна и неудачную сверку', async ({ page }) => {
  await login(page);
  await openMain(page);
  await panelField(page).fill('unknown.example.com');
  await button(page, REVIEW).click();
  await expect(button(page, 'Применить')).toBeVisible();
  await page.route('**/api/apply', (r) => r.abort('connectionreset'));
  await page.route('**/api/journal', (r) => r.abort('connectionreset'));
  await button(page, 'Применить').click();
  await confirm(page).click();
  const unknown = planWindow(page).getByText('Ответ на запуск не получен: исход неизвестен');
  await expect(unknown).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bar(page)).toContainText('Связь с ходом применения потеряна');
  await button(page, 'Показать итог').click();
  await expect(unknown).toBeVisible();
  await button(page, 'Сверить').click();
  await expect(planWindow(page).getByText('Журнал не прочитан')).toBeVisible();
  await expect(unknown).toBeVisible();
  await expect(button(page, 'Применить')).toHaveCount(0);
  await page.unroute('**/api/journal');
  await page.unroute('**/api/apply');
  await button(page, 'Сверить').click();
  await expect(button(page, 'Применить')).toBeVisible();
  await expect(unknown).toHaveCount(0);
  await page.keyboard.press('Escape');
  await toApplied(page);
});

test('после F5 журнал сначала не прочитан: идущее применение всё равно находится', async ({ page }) => {
  await login(page);
  const held = await holdApply(page);
  let failed = 0;
  await page.route('**/api/journal', (r) => (failed++ ? r.fallback() : r.abort('connectionreset')));
  await page.reload();
  await expect(bar(page)).toContainText('Применяется', { timeout: 10_000 });
  expect(failed).toBeGreaterThan(1);
  await held.resolve();
  await expect(bar(page)).toContainText('Применено успешно');
});

test('«назад» и «вперёд» с несохранённой формой: вопрос, отказ оставляет ввод, согласие уводит; черновик переход не теряет', async ({ page }) => {
  await login(page);
  await openMain(page);
  await panelField(page).fill('back.example.com');
  await menu(page, 'Настройки').click();
  const chat = page.getByRole('textbox', { name: 'Chat ID' });
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeHidden();
  await chat.fill('-100500');

  await page.goBack();
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/settings$/);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(chat).toHaveValue('-100500');

  // окно плана экран не меняет: форма под ним цела, вопроса нет
  await button(page, REVIEW).click();
  await expect(button(page, 'Применить')).toBeVisible();
  await page.goBack();
  await expect(dialog).toHaveCount(0);
  await expect(chat).toHaveValue('-100500');

  await page.goBack();
  await dialog.getByRole('button').last().click();
  await expect(page).toHaveURL(/\/servers\/main$/);
  await expect(panelField(page)).toHaveValue('back.example.com');
  // без несохранённой формы вопросов нет, история цела
  await page.goForward();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(chat).not.toHaveValue('-100500');
  await expect(dialog).toBeHidden();
});

test('«назад» через запись с якорем настроек тоже спрашивает и не путает историю', async ({ page }) => {
  await login(page);
  await menu(page, 'Журнал').click();
  await menu(page, 'Настройки').click();
  await page.locator('a[href="#telegram"]').first().click();
  await expect(page).toHaveURL(/\/settings#telegram$/);
  const chat = page.getByRole('textbox', { name: 'Chat ID' });
  await chat.fill('-100500');
  const dialog = page.getByRole('dialog');
  // через якорную запись сразу на две назад: возврат приводит на то же место
  await page.evaluate(() => history.go(-2));
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/settings#telegram$/);
  await page.keyboard.press('Escape');
  await expect(chat).toHaveValue('-100500');
  await page.evaluate(() => history.go(-2));
  await dialog.getByRole('button').last().click();
  await expect(page).toHaveURL(/\/journal$/);
});

test('форма модуля строится из схемы и проверяет значение', async ({ page }) => {
  await login(page);
  await page.goto('/servers/a');
  await page.getByRole('checkbox', { name: 'dummy-agent' }).check();
  await button(page, 'Добавить').click();
  const module = card(page, 'dummy-agent');
  const replicas = module.getByRole('textbox', { name: 'replicas' });
  await expect(replicas).toBeVisible();
  await replicas.fill('0');
  await expect(module.getByText('Не меньше 1')).toBeVisible();
});

test('варианты полей пришли после ввода: ошибка значения не пропадает', async ({ page }) => {
  await login(page);
  const held = gate();
  await page.route('**/api/modules/*/options*', async (route) => { await held.promise; await route.continue(); });
  await page.goto('/servers/a');
  await page.getByRole('checkbox', { name: 'dummy-agent' }).check();
  await button(page, 'Добавить').click();
  const module = card(page, 'dummy-agent');
  await module.getByRole('textbox', { name: 'replicas' }).fill('0');
  await expect(module.getByText('Не меньше 1')).toBeVisible();
  const answered = page.waitForResponse('**/api/modules/*/options*');
  held.resolve();
  await (await answered).finished();
  await page.waitForTimeout(300); // форма успевает принять новую схему
  await expect(module.getByText('Не меньше 1')).toBeVisible();
});

test('экраны меню открываются без ошибок в консоли браузера', async ({ page }) => {
  await login(page);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${page.url()}: ${m.text()} ${m.location().url}`); });
  const links = sections(page).getByRole('link');
  await expect(links).toHaveText(['Обзор', 'Серверы', 'Каскады', /^Мониторинг/, 'Журнал', 'Обновления', 'Бэкапы', 'Настройки']);
  const count = await links.count();
  for (let i = 0; i < count; i++) {
    await links.nth(i).click();
    await expect(page.getByRole('main').getByRole('heading').first()).toBeVisible();
    await page.waitForLoadState('networkidle');
  }
  expect(errors).toEqual([]);
});

test('прежние адреса из закладок открывают новые места', async ({ page }) => {
  await login(page);
  for (const [old, now] of [['topology', 'servers'], ['modules', 'servers'], ['firewall', 'servers'], ['adopt', 'servers'], ['welcome', ''], ['incidents', 'monitoring'], ['settings#monitoring', 'monitoring#checks'], ['settings#ports', 'monitoring#ports'], ['settings#deadman', 'monitoring#deadman']]) {
    await page.goto(`/${old}`);
    await expect(page).toHaveURL(new RegExp(`:\\d+/${now}$`));
    await expect(menu(page, now.startsWith('monitoring') ? 'Мониторинг' : now ? 'Серверы' : 'Обзор')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toBeVisible();
  }
  for (const [url, section] of [['/import', 'Настройки'], ['/rollback/1', 'Журнал'], ['/incidents/1', 'Мониторинг']]) {
    await page.goto(url);
    await expect(menu(page, section)).toHaveAttribute('aria-current', 'page');
    await expect(page.getByText('Такой страницы нет')).toHaveCount(0);
  }
});

test('план без правок: кнопка в «Журнале», пока полосы нет', async ({ page }) => {
  await noEdits(page);
  await login(page);
  await expect(bar(page)).toHaveCount(0);
  await checkServers(page);
  await expect(button(page, 'Обновить план')).toBeEnabled();
  await expect(page).toHaveURL(/\/plan$/);
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/journal$/);
  await expect(button(page, 'Проверить серверы')).toBeVisible();
  await openMain(page);
  await panelField(page).fill('p9.example.com');
  await menu(page, 'Журнал').click();
  await expect(button(page, REVIEW)).toBeVisible();
  await expect(button(page, 'Проверить серверы')).toHaveCount(0);
});

test('меню сверху: на всех экранах доходит до низа окна и ничего не перекрывает', async ({ page }) => {
  await noEdits(page);
  await login(page);
  for (const [width, height] of [[1920, 869], [1366, 768], [1280, 720]]) {
    await page.setViewportSize({ width, height });
    for (const name of ['Обзор', 'Серверы', 'Каскады', 'Мониторинг', 'Журнал', 'Обновления', 'Бэкапы', 'Настройки']) {
      await menu(page, name).click();
      await expect(page.getByRole('main').getByRole('heading').first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      const at = await page.evaluate(() => {
        const box = (e: Element) => e.getBoundingClientRect();
        const top = document.querySelector('header')!;
        const items = [...top.querySelectorAll('nav a, button')].map(box);
        const [head, main] = [box(top), box(document.querySelector('main')!)];
        return {
          overlap: items.some((a, i) => i > 0 && a.left < items[i - 1].right - 0.5), rows: new Set(items.slice(0, 8).map((b) => Math.round(b.top))).size, right: items.at(-1)!.right,
          under: main.top >= head.bottom - 0.5, bottom: main.bottom + scrollY >= innerHeight - 0.5, wide: document.documentElement.scrollWidth, full: main.width,
        };
      });
      expect({ name, width, ...at }).toMatchObject({ overlap: false, rows: 1, under: true, bottom: true, wide: width, full: width });
      expect(at.right).toBeLessThanOrEqual(width);
    }
  }
  // полоса изменений стоит под экраном, а не поверх него
  await openMain(page);
  await panelField(page).fill('p8.example.com');
  await menu(page, 'Обзор').click();
  await expect(bar(page)).toBeVisible();
  const [main, below] = [await page.locator('main').boundingBox(), await bar(page).boundingBox()];
  expect(main!.y + main!.height).toBeLessThanOrEqual(below!.y + 0.5);
  expect(below!.y + below!.height).toBeCloseTo(720, 0);
});

test('домен без сервиса: видно и убирается в «Сайтах» сервера Orbit', async ({ page }) => {
  await page.route('**/api/draft', async (route) => {
    const d = (await (await route.fetch()).json()) as { topology: { domains: object } };
    await route.fulfill({ json: { ...d, topology: { ...d.topology, domains: { ...d.topology.domains, lost: 'old.example.com' } } } });
  });
  await login(page);
  await openMain(page);
  const sites = card(page, 'Сайты');
  await expect(sites).toContainText('Домен old.example.com не относится ни к одному сервису Orbit');
  await expect(sites).toContainText('может отключить проверку каскада');
  await button(page, 'Убрать домен old.example.com').click();
  await expect(sites).not.toContainText('old.example.com');
  await expect(sites).not.toContainText('проверку каскада');
});

test('схема на Обзоре: много проверок каскада не выходят за карточку', async ({ page }) => {
  await login(page);
  const draft = (await (await page.request.get('/api/draft')).json()) as { topology: { servers: object[] } };
  const applied = {
    ...draft.topology,
    servers: ['in', 'out'].map((id) => ({ id, address: '203.0.113.1', roles: [] })),
    links: [{ id: 'in-out', kind: 'cascade', from: 'in', to: 'out', outbound: 'vless', bridge_port: 1, expected_exit_ip: '' }],
  };
  await page.route('**/api/draft', (r) => r.fulfill({ json: { ...draft, topology: applied, applied } }));
  const checks = ['c1', 'c2', 'c3', 'c3', 'c3'].map((kind, i) => ({ kind, check_id: `${i}`, title: '', points: [{ point: 'in', state: 'ok', message: '', at: null }] }));
  await page.route('**/api/monitoring/state', (r) => r.fulfill({ json: { checks: [], links: [{ link: 'in-out', checks }] } }));
  await page.goto('/');
  const pill = page.locator('[data-node="link:in-out"]');
  await expect(pill.locator('[aria-label]')).toHaveCount(5);
  const right = async (l: ReturnType<typeof page.locator>) => { const b = (await l.boundingBox())!; return b.x + b.width; };
  for (const x of await pill.locator('[aria-label]').all()) expect(await right(x)).toBeLessThanOrEqual(await right(pill));
});

type Servers = Record<string, string[]>;
/** Схема на «Обзоре» с подменой топологии: у фикстур нет ноды, которой нужен адрес. */
async function showMap(page: Page, applied: Servers, o: { draft?: Servers; links?: [string, string][]; komodo?: false } = {}) {
  const role = (name: string, p: object = {}) => ({ name, title: name, optional: false, config_schema: null, requires: [], provides: [], ...p });
  const topology = (servers: Servers) => ({
    version: 1, servers: Object.entries(servers).map(([id, roles]) => ({ id, roles })), modules: { test: {} }, domains: {}, firewall: { admin_allow_from: [] },
    links: (o.links ?? []).map(([from, to]) => ({ id: `${from}-${to}`, kind: 'cascade', from, to, outbound: 'vless', bridge_port: 1, expected_exit_ip: '' })),
  });
  await page.route('**/api/modules', (route) => route.fulfill({ json: [{ id: 'test', title: 'test', version: '1', config_schema: null, roles: [
    role('Панель', { provides: ['api'] }), role('Нода', { requires: ['api'], requires_address: true }), role('Подписка', { requires: ['api'] }), role('Бот', { requires: ['api'], provides: ['bot'] }), role('Кабинет', { requires: ['bot'] }),
  ] }] }));
  await page.route('**/api/draft', async (route) => route.fulfill({ json: { ...((await (await route.fetch()).json()) as object), topology: topology(o.draft ?? applied), applied: topology(applied), issues: [] } }));
  await page.route('**/api/servers', (route) => (o.komodo === false ? route.fulfill({ status: 502, json: { message: 'Komodo не ответил' } }) : route.fulfill({ json: serverList(...Object.keys(applied)) })));
  await page.goto('/');
  await expect(page.locator('article').first()).toBeVisible();
}
const node = (page: Page, id: string) => page.locator(`[data-node="${id}"]`);
const TEN: Servers = { ctl: ['controller'], main: ['Панель', 'Подписка'], shop: ['Бот', 'Кабинет'], ru1: ['Нода'], ru2: ['Нода'], de1: ['Нода'], nl1: ['Нода'], fi1: ['Нода'], se1: ['Нода'], pl1: ['Нода'] };
const TEN_LINKS: [string, string][] = [['ru1', 'de1'], ['ru1', 'nl1'], ['ru2', 'de1'], ['ru2', 'fi1'], ['ru2', 'se1']];

test('схема: наведение и фокус выделяют связи сервиса и приглушают остальное, нажатие открывает сервис', async ({ page }) => {
  await login(page);
  await showMap(page, TEN, { links: TEN_LINKS });
  const dimmed = () => page.locator('article [data-node][data-dim]').evaluateAll((l) => l.map((x) => (x as HTMLElement).dataset.node));
  await node(page, 'shop/Бот').hover();
  await expect(node(page, 'main/Панель')).toHaveAttribute('data-lit');
  await expect(node(page, 'shop/Кабинет')).toHaveAttribute('data-lit');
  await expect(node(page, 'server:ru1')).toHaveAttribute('data-dim');
  await expect(node(page, 'link:ru1-de1')).toHaveAttribute('data-dim');
  await expect(page.locator('[data-line]:not([data-dim])')).toHaveCount(2 + 3); // две связи бота и три образца под схемой
  const hovered = await dimmed();
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-dim]')).toHaveCount(0);
  await page.getByRole('link', { name: 'Бот на shop' }).focus();
  await expect(node(page, 'server:ru1')).toHaveAttribute('data-dim');
  expect(await dimmed()).toEqual(hovered);
  // мышь осталась на другом сервисе: действует последнее событие
  await node(page, 'pl1/Нода').hover();
  await expect(node(page, 'server:shop')).toHaveAttribute('data-dim');
  await page.getByRole('link', { name: 'Кабинет на shop' }).focus();
  await expect(node(page, 'shop/Кабинет')).toHaveAttribute('data-lit');
  await expect(node(page, 'server:pl1')).toHaveAttribute('data-dim');
  await page.getByRole('link', { name: 'Бот на shop' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/servers\/shop#/);
  await expect(card(page, 'Бот')).toBeInViewport();
  await page.goBack();
  await page.getByRole('link', { name: /^ru1 / }).first().click();
  await expect(page).toHaveURL(/\/servers\/ru1$/);
});

for (const [width, height] of [[1366, 768], [1280, 800], [1920, 869]]) test(`схема: 10 серверов на ${width}×${height} без наложений, линии не идут по тексту`, async ({ page }) => {
  await page.setViewportSize({ width, height });
  await login(page);
  await showMap(page, { ...TEN, pl1: ['Нода', 'Подписка'] }, { links: [...TEN_LINKS, ['de1', 'pl1'], ['ru1', 'pl1']] });
  await expect(page.locator('g[data-line="cascade"]')).toHaveCount(14 + 1);
  const bad = await page.evaluate(() => {
    const map = document.querySelector<HTMLElement>('main [data-stage]')!.parentElement!;
    const o = map.getBoundingClientRect();
    const boxes = (s: string) => [...map.querySelectorAll<HTMLElement>(s)].map((e) => { const r = e.getBoundingClientRect(); return { name: e.dataset.node ?? e.textContent, l: r.left - o.left, r: r.right - o.left, t: r.top - o.top, b: r.bottom - o.top }; });
    const out: string[] = [];
    const blocks = boxes('article, [data-node^="link:"], h3');
    blocks.forEach((a, i) => blocks.slice(i + 1).forEach((b) => { if (a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b) out.push(`${a.name} на ${b.name}`); }));
    for (const x of boxes('article *, [data-node^="link:"], [data-node^="link:"] *')) if (x.l < 0 || x.r > o.width || x.b > o.height) out.push(`${x.name} за краем`);
    const texts = boxes('[data-node]:not(article), article a > strong, article [data-kind], h3');
    for (const p of map.querySelectorAll<SVGPathElement>('g[data-line] path:first-child')) for (let at = 0, n = p.getTotalLength(); at < n; at += 3) {
      const { x, y } = p.getPointAtLength(at);
      const hit = texts.find((b) => x > b.l + 1 && x < b.r - 1 && y > b.t + 1 && y < b.b - 1);
      if (hit) { out.push(`линия ${p.getAttribute('d')} по ${hit.name}`); break; }
    }
    return out;
  });
  expect(bad).toEqual([]);
  // не помещается: прокручивается схема, а не экран
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('схема: неприменённое и уходящее пунктиром и словами, связи есть текстом', async ({ page }) => {
  await login(page);
  const live = { main: ['Панель'], de1: ['Нода'], fi1: ['Нода'] };
  await showMap(page, live, { draft: { main: ['Панель', 'Бот'], de1: ['Нода'] } });
  await expect(node(page, 'main/Бот')).toContainText('ещё не применено');
  await expect(node(page, 'main/Бот')).toHaveCSS('border-top-style', 'dashed');
  await expect(node(page, 'fi1/Нода')).toContainText('убирается');
  await expect(node(page, 'server:fi1')).toContainText('уходит из настроек');
  const dash = (change: string) => page.locator(`article ~ svg, [data-stage] ~ svg`).locator(`[data-change="${change}"] path`).first();
  for (const change of ['new', 'leaving']) await expect(dash(change)).not.toHaveCSS('stroke-dasharray', 'none');
  await expect(page.getByRole('list', { name: 'Связи на схеме' }).getByRole('listitem')).toHaveText(['Панель на main управляет: Нода на de1', 'Панель на main управляет: Нода на fi1 (убирается)', 'Бот на main работает через: Панель на main (ещё не применено)']);
});

test('схема: Komodo не ответил, серверы неизвестны; один сервер: ссылка на «Серверы», а не вторая кнопка', async ({ page }) => {
  await login(page);
  await showMap(page, { ctl: ['controller'] }, { komodo: false });
  await expect(node(page, 'server:ctl')).toHaveAttribute('data-kind', 'unknown');
  const map = page.getByRole('region', { name: 'Серверы, сервисы и связи', exact: true });
  await expect(map.getByRole('button')).toHaveCount(0);
  await map.getByRole('link', { name: 'Серверы', exact: true }).click();
  await expect(page).toHaveURL(/\/servers$/);
});

/** Где стоят «События»: под схемой или в правом столбце. */
const eventsPlace = (page: Page) => page.evaluate(() => {
  const box = (name: string) => document.querySelector(`main section[aria-label="${name}"]`)!.getBoundingClientRect();
  const [map, events] = [box('Серверы, сервисы и связи'), box('События')];
  return events.top >= map.bottom ? 'below' : events.left >= map.right ? 'right' : 'overlap';
});
const FOUR: Servers = { ctl: ['controller', 'monitoring'], main: ['Панель', 'Подписка', 'Бот', 'Кабинет'], ru1: ['Нода'], de1: ['Нода'] };

test('«Обзор»: два сервера, «События» под схемой; четыре и десять, справа; при опросе и изменении окна не прыгает', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await login(page);
  const widths = () => page.evaluate(() => [...document.querySelectorAll('main section')].map((s) => Math.round(s.getBoundingClientRect().width)));
  for (const [servers, links] of [[FOUR, [['ru1', 'de1']]], [TEN, TEN_LINKS]] as [Servers, [string, string][]][]) {
    await showMap(page, servers, { links });
    expect(await eventsPlace(page)).toBe('right');
  }
  await showMap(page, { ctl: ['controller'], main: ['Панель', 'Нода'] });
  await expect.poll(() => eventsPlace(page)).toBe('below');
  const [map] = await widths();
  expect(await page.evaluate(() => Math.round(document.querySelector('main section[aria-label="События"]')!.getBoundingClientRect().width))).toBe(map);
  // панели доходят до низа, экран не прокручивается
  expect(await page.evaluate(() => { const b = document.querySelector('main section[aria-label="События"]')!.getBoundingClientRect().bottom; return innerHeight - b < 40 && document.documentElement.scrollHeight <= innerHeight; })).toBe(true);
  // каждый кадр: где «События»
  await page.evaluate(() => {
    const seen: string[] = ((window as unknown as { seen: string[] }).seen = []);
    const box = (name: string) => document.querySelector(`main section[aria-label="${name}"]`)!.getBoundingClientRect();
    const tick = () => { const at = box('События').top >= box('Серверы, сервисы и связи').bottom ? 'below' : 'right'; if (seen.at(-1) !== at) seen.push(at); requestAnimationFrame(tick); };
    tick();
  });
  const seen = () => page.evaluate(() => (window as unknown as { seen: string[] }).seen);
  for (let i = 0; i < 3; i++) { await button(page, 'Обновить').click(); await expect(button(page, 'Обновить')).toBeEnabled(); }
  expect(await seen()).toEqual(['below']);
  // окно сжимают и растягивают: у порога одна перестановка в каждую сторону
  for (let h = 768; h >= 480; h -= 8) await page.setViewportSize({ width: 1366, height: h });
  for (let h = 480; h <= 768; h += 8) await page.setViewportSize({ width: 1366, height: h });
  await expect.poll(() => eventsPlace(page)).toBe('below');
  expect((await seen()).length).toBeLessThanOrEqual(3);
});

test('«Обзор» на 1280 px: столбец справа прокручивается один, и видно, что ниже есть ещё', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await page.route('**/api/backups/warnings', (route) => route.fulfill({ json: { warnings: Array.from({ length: 12 }, (_, i) => ({ code: 'x', message: `Что-то не так с копией номер ${i}` })) } }));
  await page.route('**/api/adoption/drift', (route) => route.fulfill({ json: { servers: [{ server: 'main', at: new Date().toISOString(), error: null, items: [], risks: [] }] } }));
  await showMap(page, TEN, { links: TEN_LINKS });
  const side = card(page, 'Принятые установки: расхождения и риски').locator('..');
  await expect(side).toHaveCount(1);
  expect(await side.evaluate((s) => [s, ...s.querySelectorAll('*')].filter((e) => /auto|scroll/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight).length)).toBe(1);
  const shade = () => side.evaluate((s) => Number(getComputedStyle(s, '::after').opacity));
  await expect.poll(shade).toBe(1);
  await side.evaluate((s) => s.scrollTo(0, s.scrollHeight));
  await expect.poll(shade).toBe(0);
  // последняя панель видна целиком
  expect(await side.evaluate((s) => s.querySelector('section:last-of-type')!.getBoundingClientRect().bottom <= s.getBoundingClientRect().bottom + 1)).toBe(true);
});

test('«Обзор»: в списке дел отказ, затем «Срочно», затем «Предупредить»; пункт меню называет и сбои, и нагрузку', async ({ page }) => {
  const at = new Date().toISOString();
  const open = (id: number, object: string, title: string, more: object = {}) => ({ id, object, state: 'open', cause_check: '', title, message: '', started_at: at, opened_at: at, closed_at: null, parent_id: null, reopen_count: 0, ...more });
  await page.route('**/api/incidents?state=open', (route) => route.fulfill({ json: [
    open(3, 'resource:main:mem', '', { level: 'warning', message: 'занято 81%' }), open(2, 'resource:main:disk', '', { level: 'critical', message: 'занято 96% на /data' }), open(1, 'server:main', 'Сервер не отвечает'),
  ] }));
  await login(page);
  await showMap(page, { main: ['Панель'] });
  const items = card(page, 'Что сделать').getByRole('listitem');
  await expect(items.nth(0)).toContainText('Сервер не отвечает');
  await expect(items.nth(1)).toContainText('Срочно: Диск /data на main заполнен на 96%');
  await expect(items.nth(2)).toContainText('Память main заполнена на 81%');
  await expect(sections(page).getByLabel('открытых сбоев: 1, замечаний по нагрузке: 2')).toHaveText('3');
});

test('«Обзор»: одно изменение, один набор запросов событий; поглощённый сбой в «Событиях»; чужая правка черновика видна', async ({ page }) => {
  await login(page);
  await page.clock.install();
  await page.route('**/api/incidents?state=open', (route) => route.fulfill({ json: [{ id: 77, object: 'server:main', state: 'absorbed', cause_check: '', title: 'Не отвечает', message: '', started_at: new Date().toISOString(), opened_at: new Date().toISOString(), closed_at: null, parent_id: 1, reopen_count: 0 }] }));
  await page.waitForLoadState('networkidle');
  let reads = 0; // этот список на «Обзоре» читают только «События»
  await page.route('**/api/backups', (route) => { reads++; return route.continue(); });
  await showMap(page, { main: ['Панель'], de1: ['Нода'] });
  await expect(card(page, 'События').getByRole('link', { name: /Не отвечает/ })).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(reads).toBe(1);
  // применили: опрос черновика видит новое применённое
  await page.unroute('**/api/draft');
  await page.route('**/api/draft', async (route) => {
    const d = (await (await route.fetch()).json()) as { updated_at: string };
    const at = (servers: Servers) => ({ version: 1, servers: Object.entries(servers).map(([id, roles]) => ({ id, roles })), modules: { test: {} }, domains: {}, firewall: { admin_allow_from: [] }, links: [] });
    await route.fulfill({ json: { ...d, updated_at: '2999-01-01T00:00:00.000Z', topology: at({ main: ['Панель', 'Бот'], de1: ['Нода'] }), applied: at({ main: ['Панель'], de1: ['Нода'], fi1: ['Нода'] }), issues: [] } });
  });
  await page.clock.runFor(31_000);
  await expect(node(page, 'server:fi1')).toBeVisible();
  // чужая правка: своих нет, показана свежая
  await expect(node(page, 'main/Бот')).toContainText('ещё не применено');
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(500);
  expect(reads).toBe(2);
  await expect(page.getByRole('article', { name: 'main', exact: true })).toBeVisible();
});

test('после конца сессии экран просит войти заново', async ({ page, context }) => {
  const loginForm = page.getByRole('heading', { name: 'Вход' });
  // действие на открытом экране
  await login(page);
  await page.goto('/plan');
  await expect(button(page, 'Обновить план')).toBeEnabled();
  await context.clearCookies();
  await button(page, 'Обновить план').click();
  await expect(loginForm).toBeVisible();
  // несохранённая форма не пропадает: вместо входа ошибка
  await login(page);
  await openMain(page);
  await panelField(page).fill('p3.example.com');
  await context.clearCookies();
  await button(page, REVIEW).click();
  await expect(page.getByText('Сессия закончилась').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panelField(page)).toHaveValue('p3.example.com');
  page.once('dialog', (d) => void d.accept());
  // переход на другой экран
  await login(page);
  // «Обзор» дочитал своё: иначе конец сессии заметит он, а не переход
  await expect(card(page, 'События')).toBeVisible();
  await expect(card(page, 'События').getByRole('status')).toHaveCount(0);
  await context.clearCookies();
  await menu(page, 'Журнал').click();
  await expect(loginForm).toBeVisible();
  await expect(page.getByText('Сессия закончилась. Войдите снова')).toBeVisible();
});

test('Komodo недоступен после F5: вместо формы входа ошибка с повтором, сессия цела', async ({ page }) => {
  await login(page);
  await page.route('**/api/auth/me', (r) => r.fulfill({ status: 502, json: { error: 'komodo_unavailable', message: 'Komodo недоступен или отклонил запрос' } }));
  await page.reload();
  await expect(page.getByText('Komodo недоступен или отклонил запрос')).toBeVisible();
  await expect(page.getByLabel('Пароль', { exact: true })).toHaveCount(0);
  await page.unroute('**/api/auth/me');
  await button(page, 'Повторить').click();
  await expect(page.getByRole('navigation')).toBeVisible();
});

test('latest ставится с экрана «Обновления» только при разрешении модуля и после подтверждения риска', async ({ page }) => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const mod = (module: string, allow_latest: boolean) => ({
    module, auto_update: false, allow_latest, updating: false, auto_refusal: null, last_update: null, pending: [],
    roles: [{ role: 'web', migrates_on_start: false, auto_update_risk: false, images: [{
      adopted: [], image: `example/${module}`, role: 'web', current_tag: '1.0.0', current_digest: digest, pin_id: null, available_tag: '1.0.0', available_digest: digest,
      verified: true, checked_at: new Date().toISOString(), error: null, status: 'current',
    }] }],
  });
  let sent: unknown;
  await page.route('**/api/updates', async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { window_default: 30, modules: [mod('allowed', true), mod('denied', false)] } });
    sent = route.request().postDataJSON();
    return route.fulfill({ status: 409, json: { error: 'digest_unknown', message: 'Digest тега latest не получен' } });
  });
  await login(page);
  await menu(page, 'Обновления').click();
  await expect(button(page, 'Поставить latest: example/denied')).toHaveCount(0);
  await button(page, 'Поставить latest: example/allowed').click();
  await expect(button(page, 'Показать план')).toBeDisabled();
  await page.getByLabel('Понимаю риск, ставлю непроверенную версию').check();
  await button(page, 'Показать план').click();
  await expect(page.getByText('Digest тега latest не получен')).toBeVisible();
  expect(sent).toEqual({ module: 'allowed', image: 'example/allowed', tag: 'latest', confirm_unverified: true });
});

test('страница сервера: сервис с доменом, «Orbit сделает сам», адрес, применение, удаление с вопросом', async ({ page }) => {
  await page.route('**/api/domain/check', (route) => route.fulfill({ json: { state: 'other', found: ['198.51.100.9'] } }));
  await login(page);
  await menu(page, 'Серверы').click();
  await expect(strip(page).getByRole('link', { name: /^sub/ })).toContainText('не настроен');
  await strip(page).getByRole('link', { name: /^sub/ }).click();
  await expect(page).toHaveURL(/\/servers\/sub$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('sub');
  await page.getByRole('checkbox', { name: 'dummy-web' }).check();
  const auto = page.getByRole('status').filter({ hasText: 'Orbit сделает сам' });
  await expect(auto).toContainText('Добавит «Веб-сервер nginx»');
  await expect(auto).toContainText('Подставит адрес сервера 203.0.113.12');
  await button(page, 'Добавить').click();
  await expect(page.getByLabel('IP-адрес сервера')).toHaveValue('203.0.113.12');
  await expect(card(page, 'dummy-web')).toContainText('ещё не применено');
  const domain = card(page, 'dummy-web').getByLabel('Домен');
  await domain.fill('dummy.example.com');
  await domain.blur();
  await expect(card(page, 'dummy-web')).toContainText('Указывает на другой адрес: 198.51.100.9');
  await card(page, 'dummy-web').getByLabel('title').fill('Тест'); // без него шаблон фикстуры не собирается
  await button(page, REVIEW).click();
  await planWindow(page).getByRole('button', { name: 'Применить', exact: true }).click();
  // опасные шаги спрашивают отдельно, а здесь их может и не быть
  const done = planWindow(page).getByText('Применено успешно');
  await expect(confirm(page).or(done)).toBeVisible();
  if (await confirm(page).isVisible()) await confirm(page).click();
  await expect(done).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card(page, 'dummy-web')).not.toContainText('ещё не применено');

  await button(page, 'Убрать сервис «dummy-web»').click();
  const question = page.getByRole('dialog');
  await expect(question).toContainText('Домен dummy.example.com');
  await expect(question).toContainText('«Веб-сервер nginx»: других сайтов на сервере нет');
  await expect(question).toContainText('данные на диске сервера останутся');
  await question.getByRole('button', { name: 'Убрать сервис' }).click();
  await expect(page.getByRole('heading', { name: 'Что поставить на этот сервер' })).toBeVisible();
  await button(page, 'Отменить').click();
  await button(page, 'Отменить изменения').click();
  await expect(card(page, 'dummy-web')).toBeVisible();
});

test('Komodo не отвечает: страница сервера открывается из черновика, состояние неизвестно, домен правится', async ({ page }) => {
  await login(page);
  await page.route('**/api/servers', (route) => route.fulfill({ status: 502, json: { message: 'Komodo не ответил' } }));
  await page.goto('/servers/main');
  await expect(page.getByRole('navigation', { name: 'Серверы', exact: true }).getByRole('link', { name: /^main/ })).toContainText('неизвестно');
  await expect(page.getByText('Komodo не ответил')).toBeVisible();
  const domain = card(page, 'test-panel').getByLabel('Домен');
  await domain.fill('new-panel.example.com');
  await expect(bar(page)).toBeVisible();
  await expect(domain).toHaveValue('new-panel.example.com');
});

test('пароль сервиса: после «Скрыть» его нет на странице, фокус остаётся на кнопке', async ({ page }) => {
  await login(page);
  let broken = true;
  await withLogin(page, () => broken);
  await page.goto('/servers/main');
  const panel = card(page, 'test-panel');
  await expect(panel.getByRole('alert')).toContainText('Komodo не ответил');
  broken = false;
  await panel.getByRole('button', { name: 'Повторить' }).click();
  await panel.getByRole('button', { name: 'Показать' }).click();
  await expect(panel).toContainText('example-password');
  await expect(panel.getByRole('button', { name: 'Скрыть' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel).not.toContainText('example-password');
  await expect(panel.getByRole('button', { name: 'Показать' })).toBeFocused();
});

test('неудачное применение: блока входа нет', async ({ page }) => {
  await withLogin(page);
  // как до первой установки: всё в черновике новое; сервер заглушки не трогаем
  await page.route('**/api/draft', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({ json: { ...((await (await route.fetch()).json()) as object), applied: null } });
  });
  await page.route('**/api/plan', (route) => route.fulfill({ json: { hash: 'h', steps: [{ id: '1', server: 'main', stack: 'main-test-panel', kind: 'stack.deploy', summary: 'Поставить панель', restarts: [], dangerous: false }] } }));
  await page.route('**/api/apply', (route) => route.fulfill({ json: { procedure_id: 999 } }));
  await page.route('**/api/procedures/999/events', (route) => route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"done","status":"failed","error":"Стек не поднялся"}\n\n' }));
  await login(page);
  await page.goto('/plan');
  const read = reread(page);
  await button(page, 'Применить').click();
  await expect(planWindow(page)).toContainText('Применение не удалось');
  await read;
  await expect(ready(page)).toHaveCount(0);
});

interface FakeTopology { domains: Record<string, string>; servers: { id: string; roles: string[]; adopted?: unknown[] }[] }
/** Успешное применение поверх подмен: сервер заглушки не трогается. edit правит черновик, before это применённое до запуска (после него применён черновик). */
async function fakeInstall(page: Page, p: { step?: string; edit?: (t: FakeTopology) => void; before: (t: FakeTopology) => FakeTopology | null }) {
  let done = false;
  await page.route('**/api/draft', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const body = (await (await route.fetch()).json()) as { topology: FakeTopology };
    p.edit?.(body.topology);
    await route.fulfill({ json: { ...body, applied: done ? body.topology : p.before(structuredClone(body.topology)) } });
  });
  await page.route('**/api/plan', (route) => route.fulfill({ json: { hash: 'h', steps: [{ id: '1', server: p.step ?? 'main', stack: 'main-test-panel', kind: 'stack.deploy', summary: 'Поставить панель', restarts: [], dangerous: false }] } }));
  await page.route('**/api/apply', (route) => { done = true; return route.fulfill({ json: { procedure_id: 999 } }); });
  await page.route('**/api/procedures/999/events', (route) => route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"done","status":"succeeded"}\n\n' }));
}

for (const { name, blocks, ...fake } of [
  { name: 'новый сервис: блок входа есть', blocks: 1, before: () => null },
  { name: 'сервер без шагов (недоступен): блока входа нет', blocks: 0, step: 'other', before: () => null },
  { name: 'принятая установка: блока входа нет', blocks: 0, before: () => null, edit: (t: FakeTopology) => { t.servers[0].adopted = [{ project: 'old-panel', roles: { 'test-panel': {} } }]; } },
]) {
  test(name, async ({ page }) => {
    await withLogin(page);
    await fakeInstall(page, fake);
    await login(page);
    await page.goto('/plan');
    const read = reread(page);
    await button(page, 'Применить').click();
    await expect(planWindow(page)).toContainText('Применено успешно');
    await read;
    await expect(ready(page)).toHaveCount(blocks);
  });
}

test('сервис с прежним доменом переехал на другой сервер: домен проверяется', async ({ page }) => {
  await page.route('**/api/domain/check', (route) => route.fulfill({ json: { state: 'other', found: ['198.51.100.9'] } }));
  // применено: панель стояла на другом сервере, домены те же
  await fakeInstall(page, { before: (t) => ({ ...t, servers: [{ ...t.servers[0], roles: t.servers[0].roles.filter((r) => r !== 'test-panel') }, { ...t.servers[0], id: 'old', roles: ['test-panel'] }] }) });
  await login(page);
  await page.goto('/plan');
  await expect(planWindow(page).getByRole('alert').filter({ hasText: 'main: ' })).toContainText('198.51.100.9');
});

test('у сервера сменили адрес: его домены проверяются, хотя сами прежние', async ({ page }) => {
  await page.route('**/api/domain/check', (route) => route.fulfill({ json: { state: 'other', found: ['198.51.100.9'] } }));
  await fakeInstall(page, { before: (t) => ({ ...t, servers: t.servers.map((s) => ({ ...s, address: '192.0.2.77' })) }) });
  await login(page);
  await page.goto('/plan');
  await expect(planWindow(page).getByRole('alert').filter({ hasText: 'main: ' }).first()).toContainText('198.51.100.9');
});

const serverList = (...names: string[]) => names.map((name) => ({ id: `id-${name}`, name, status: 'online', version: '2.4.0', err: null }));

test('сбой опроса Komodo: страница ненастроенного сервера и отмеченное остаются', async ({ page }) => {
  await login(page);
  await page.goto('/servers/a');
  await page.getByRole('checkbox', { name: 'dummy-agent' }).check();
  await page.route('**/api/servers', (route) => route.fulfill({ status: 502, json: { message: 'Komodo не ответил' } }));
  await expect(page.getByText('Komodo не ответил')).toBeVisible({ timeout: 12_000 });
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('a');
  await expect(page.getByRole('checkbox', { name: 'dummy-agent' })).toBeChecked();
  await expect(page.locator('header').filter({ has: page.getByRole('heading', { level: 1 }) })).toContainText('неизвестно');
  // список не прочитан: утверждать, что сервера нет, нельзя
  await page.goto('/servers/other');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByText('Сервера other нет')).toHaveCount(0);
});

test('открытый сам собой сервер исчез из списка: открывается другой', async ({ page }) => {
  await login(page);
  let names = ['main', 'sub', 'fresh'];
  await page.route('**/api/servers', (route) => route.fulfill({ json: serverList(...names) }));
  await page.goto('/servers');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('fresh');
  names = ['main', 'sub'];
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^(main|sub)$/, { timeout: 12_000 });
});

test('после удаления сервиса замечание остаётся у своей карточки', async ({ page }) => {
  await login(page);
  type T = { servers: { id: string; roles: string[] }[] };
  const issues = (t: T) => { const at = t.servers.findIndex((s) => s.id === 'main'); return [{ rule: 'R1', severity: 'warning', path: `servers[${at}].roles[${t.servers[at].roles.indexOf('test-sub')}]`, message: 'Замечание подписки', hint: '' }]; };
  await page.route('**/api/draft', async (route) => { const d = (await (await route.fetch()).json()) as { topology: T }; await route.fulfill({ json: { ...d, issues: issues(d.topology) } }); });
  await page.route('**/api/draft/validate', (route) => route.fulfill({ json: { issues: issues(route.request().postDataJSON() as T) } }));
  await page.goto('/servers/main');
  await expect(card(page, 'test-sub')).toContainText('Замечание подписки');
  await button(page, 'Убрать сервис «test-panel»').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Убрать сервис' }).click();
  await expect(card(page, 'test-panel')).toHaveCount(0);
  await expect(card(page, 'test-sub')).toContainText('Замечание подписки');
});

test('адрес прочитан позже: подставляется к добавленному сервису, введённое вручную остаётся', async ({ page }) => {
  await login(page);
  let held = gate();
  await page.route('**/api/servers/a/address', async (route) => { await held.promise; await route.fulfill({ json: { address: '203.0.113.5', public: true } }); });
  const add = async () => { await page.getByRole('checkbox', { name: 'dummy-agent' }).check(); await button(page, 'Добавить').click(); };
  const address = page.getByLabel('IP-адрес сервера');
  await page.goto('/servers/a');
  await add();
  await expect(address).toHaveValue('');
  held.resolve();
  await expect(address).toHaveValue('203.0.113.5');
  page.on('dialog', (d) => void d.accept());
  held = gate();
  await page.reload();
  await add();
  await address.fill('198.51.100.1');
  held.resolve();
  await expect(page.getByText('Введён вручную. На сервере прочитан 203.0.113.5')).toBeVisible();
  await expect(address).toHaveValue('198.51.100.1');
});

test('адрес прочитан позже: после «Отменить» не подставляется, при открытом вопросе об удалении не затирается', async ({ page }) => {
  await login(page);
  const held = gate();
  await page.route('**/api/servers/a/address', async (route) => { await held.promise; await route.fulfill({ json: { address: '203.0.113.5', public: true } }); });
  await page.route('**/api/draft', async (route) => {
    const d = (await (await route.fetch()).json()) as { topology: { servers: object[]; modules: object } };
    const t = { ...d.topology, servers: [...d.topology.servers, { id: 'a', roles: ['dummy-agent'] }], modules: { 'test-dummy': {}, ...d.topology.modules } };
    await route.fulfill({ json: { ...d, topology: t, applied: t } });
  });
  await page.goto('/servers/a');
  const address = page.getByLabel('IP-адрес сервера');
  const add = async () => { await button(page, 'Добавить сервис').click(); await page.getByRole('checkbox', { name: 'test-node' }).check(); await button(page, 'Добавить').click(); };
  await add();
  await button(page, 'Отменить').click();
  await button(page, 'Отменить изменения').click();
  await expect(card(page, 'test-node')).toHaveCount(0);
  await add();
  await button(page, 'Убрать сервис «dummy-agent»').click();
  held.resolve();
  await expect(address).toHaveValue('203.0.113.5');
  await page.getByRole('dialog').getByRole('button', { name: 'Убрать сервис' }).click();
  await expect(card(page, 'dummy-agent')).toHaveCount(0);
  await expect(address).toHaveValue('203.0.113.5');
});

test('адрес сервера читается один раз, хотя связь пропадала', async ({ page }) => {
  await login(page);
  let reads = 0, down = false;
  await page.route('**/api/servers/a/address', (route) => { reads++; return route.fulfill({ json: { address: '203.0.113.5', public: true } }); });
  await page.route('**/api/servers', (route) => route.fulfill({ json: serverList('main', 'a').map((s) => (down ? { ...s, status: 'offline' } : s)) }));
  await page.clock.install();
  await page.goto('/servers/a');
  await expect(page.getByRole('main').getByText('в сети').first()).toBeVisible();
  await expect.poll(() => reads).toBeGreaterThan(0);
  const before = reads;
  down = true;
  await page.clock.runFor(10_500);
  await expect(page.getByRole('main').getByText('недоступен').first()).toBeVisible();
  down = false;
  await page.clock.runFor(10_500);
  await expect(page.getByRole('main').getByText('недоступен')).toHaveCount(0);
  await page.clock.runFor(1000);
  expect(reads).toBe(before);
});

test('ответ проверки домена после правки не показывается у нового значения', async ({ page }) => {
  await login(page);
  const held = gate();
  await page.route('**/api/domain/check', async (route) => { await held.promise; await route.fulfill({ json: { state: 'ok', found: [] } }); });
  await page.goto('/servers/main');
  const domain = card(page, 'test-panel').getByLabel('Домен');
  await domain.fill('one.example.com');
  await domain.blur();
  await expect(card(page, 'test-panel')).toContainText('Проверяю');
  await domain.fill('two.example.com');
  const answered = page.waitForResponse('**/api/domain/check');
  held.resolve();
  await (await answered).finished();
  await page.waitForTimeout(200);
  await expect(card(page, 'test-panel')).not.toContainText('Указывает на этот сервер');
  await domain.blur();
  await expect(card(page, 'test-panel')).toContainText('Указывает на этот сервер');
});

test('ошибка в редком параметре: блок не сворачивается ни с ней, ни после исправления', async ({ page }) => {
  await login(page);
  await page.goto('/servers/sub');
  const web = card(page, 'dummy-web');
  const toggle = web.getByRole('button', { name: 'Редкие параметры' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await web.getByLabel('replicas').fill('0');
  await expect(toggle).toBeDisabled();
  await expect(web).toContainText('Свернуть нельзя');
  await web.getByLabel('replicas').fill('2');
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});

test('отмеченный сервис стал недоступен: отметка снята, добавить его нельзя', async ({ page }) => {
  await login(page);
  const schema = { type: 'object', required: ['profile'], properties: { profile: { type: 'string', title: 'Профиль' } } };
  await page.route('**/api/modules', async (route) => {
    const list = (await (await route.fetch()).json()) as { roles: { name: string; config_schema: object | null }[] }[];
    for (const role of list.flatMap((m) => m.roles)) if (['test-node', 'dummy-agent'].includes(role.name)) role.config_schema = schema;
    await route.fulfill({ json: list });
  });
  let later = false;
  await page.route('**/api/modules/*/options**', (route) => (route.request().url().includes('dummy-agent')
    ? route.fulfill({ status: 502, json: { message: 'нет связи' } })
    : route.fulfill({ json: { options: { profile: later ? [] : ['p'] } } })));
  await page.goto('/servers/a');
  await page.getByRole('checkbox', { name: 'test-node' }).check();
  await expect(button(page, 'Добавить')).toBeEnabled();
  later = true;
  await card(page, 'Что поставить на этот сервер').getByRole('button', { name: 'Повторить' }).click();
  await expect(page.getByText('список «Профиль» пуст')).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'test-node' })).not.toBeChecked();
  await expect(button(page, 'Добавить')).toBeDisabled();
});

test('раскладка сервера: на 1920 px два столбца сервисов и служебный, на 1366 px один', async ({ page }) => {
  await page.route('**/api/domain/check', (route) => route.fulfill({ json: { state: 'other', found: ['198.51.100.9'] } }));
  await login(page);
  await page.goto('/servers/main');
  // карточка создаётся заново при смене столбца: домен проверяется сам, предупреждение не пропадает
  await expect(card(page, 'test-panel')).toContainText('Указывает на другой адрес: 198.51.100.9');
  const lefts = async () => new Set(await page.locator('section[id^="service-"]').evaluateAll((l) => l.map((x) => Math.round(x.getBoundingClientRect().left)))).size;
  await page.setViewportSize({ width: 1920, height: 869 });
  expect(await lefts()).toBe(2);
  for (const width of [1501, 1536]) {
    await page.setViewportSize({ width, height: 730 });
    expect(await page.locator('section[id^="service-"]').evaluateAll((l) => l.filter((x) => x.scrollWidth > x.clientWidth).length)).toBe(0);
  }
  await page.setViewportSize({ width: 1366, height: 768 });
  expect(await lefts()).toBe(1);
});

/** Ответ /api/firewall одного сервера: у фикстур нет модуля файрвола. */
const firewallOf = (id: string, manage: boolean) => ({
  id, address: null, manage, observed_error: null, warnings: [], drift: [], foreign: [], check: null, diff: { add: [], remove: [] },
  desired: manage ? [{ port: 22, proto: 'tcp', from: '198.51.100.7', tag: 'ssh' }, { port: 443, proto: 'tcp', from: null, tag: 'test-panel.test-panel' }] : [],
  observed: { installed: true, enabled: true, ipv6: false, defaults: { incoming: 'deny', outgoing: 'allow', routed: 'deny' }, sshd_ports: [22], rollback_armed: false, rules: [{ port: 22, proto: 'tcp', from: '198.51.100.9', comment: null, v6: false, raw: '22/tcp ALLOW IN 198.51.100.9' }], docker: null },
});

test('файрвол на странице сервера: видно, откуда SSH; предупреждение одно, «только мой адрес» меняет черновик', async ({ page }) => {
  await login(page);
  const asked: (string | null)[] = [];
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: { username: 'admin', address: '198.51.100.20' } })); // локальный адрес Orbit не предлагает
  await page.route('**/api/firewall?**', (route) => { const id = new URL(route.request().url()).searchParams.get('server'); asked.push(id); return route.fulfill({ json: { servers: [firewallOf(id!, false)] } }); });
  await page.goto('/firewall');
  await expect(menu(page, 'Файрвол')).toHaveCount(0);
  await page.goto('/servers/main');
  const fw = card(page, 'Файрвол');
  await expect(fw).toContainText('22/tcp ALLOW IN 198.51.100.9');
  expect(asked.at(-1)).toBe('main');
  await fw.getByRole('checkbox', { name: 'Под управлением Orbit' }).check();
  await expect(fw.getByRole('radiogroup', { name: 'Откуда разрешён SSH' })).toBeVisible();
  await expect(fw).toContainText('198.51.100.7'); // адрес администратора из общих настроек
  await expect(fw.getByText(/SSH открыт/)).toHaveCount(0);
  await fw.getByRole('radio', { name: 'С любого адреса' }).check();
  await expect(fw.getByText(/SSH открыт/)).toHaveCount(1);
  await button(page, REVIEW).click();
  await expect(planWindow(page).getByText('Строю план')).toHaveCount(0);
  await page.keyboard.press('Escape');
  // замечание проверки с сервера то же самое: второй раз не показано
  await expect(fw.getByText(/SSH открыт/)).toHaveCount(1);
  await fw.getByRole('button', { name: 'Разрешить только мой адрес' }).click();
  await expect(fw.getByText(/SSH открыт/)).toHaveCount(0);
  await expect(fw.getByLabel(/^Адреса/)).toHaveValue('198.51.100.20');
  await button(page, 'Отменить').click();
  await button(page, 'Отменить изменения').click();
  await expect(fw.getByRole('checkbox', { name: 'Под управлением Orbit' })).not.toBeChecked();
});

test('принятие на странице сервера: найти, отметить, доступ не подтверждён сказано до применения', async ({ page }) => {
  await login(page);
  const entry = { project: 'legacy', run_directory: '/opt/legacy', files: ['docker-compose.yml'], level: 'observe', roles: { 'test-node': { service: 'node', containers: ['legacy-node'] } } };
  await page.route('**/api/adoption', (route) => route.fulfill({ json: { applied: null, secrets: [{ module: 'test-node', title: 'Токен узла', description: '', set: false }, { module: 'other', title: 'Чужой токен', description: '', set: false }], servers: {} } }));
  await page.route('**/api/adoption/drift', (route) => route.fulfill({ json: { servers: [] } }));
  await page.route('**/api/adoption/discover', (route) => {
    expect(route.request().postDataJSON()).toEqual({ servers: ['a'] });
    return route.fulfill({ json: { servers: [{ server: 'a', projects: [{ project: 'legacy', run_directory: '/opt/legacy', status: 'recognized', reasons: [], containers: ['legacy-node'], roles: [{ role: 'test-node', version: '1.0', differences: [] }], state: 'new', entry, refusal: null, domains: {} }], static_installs: [], published: [], ingress: { listeners: [], sites: [] }, firewall: { state: null, error: null } }] } });
  });
  await page.route('**/api/adoption/check', (route) => route.fulfill({ json: { checks: [{ server: 'a', role: 'test-node', status: 'fail', message: 'токен не подходит' }, { server: 'other', role: 'x', status: 'ok', message: '' }] } }));
  await page.route('**/api/draft?**', async (route) => (route.request().method() === 'PUT' ? route.fulfill({ json: { topology: route.request().postDataJSON() as object, issues: [], updated_at: 'e2e' } }) : route.continue()));
  await page.goto('/servers/a');
  await expect(button(page, 'Принять существующую установку')).toHaveCount(1);
  await button(page, 'Принять существующую установку').click();
  await page.getByRole('checkbox', { name: 'Принять legacy' }).check();
  await expect(page.getByLabel('Токен узла')).toBeVisible();
  await expect(page.getByLabel('Чужой токен')).toHaveCount(0);
  await expect(card(page, 'Принятые установки')).toContainText('Наблюдение');
  await expect(button(page, 'Принять существующую установку')).toHaveCount(1);
  await button(page, 'Проверить доступ').click();
  await expect(page.getByText('токен не подходит')).toBeVisible();
  await expect(page.getByText('Сначала исправьте причину')).toBeVisible();
  // терять нечего: без вопроса
  await page.getByRole('checkbox', { name: 'Принять legacy' }).uncheck();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

/** Черновик и применённое заданы тестом целиком, на сервере Orbit ничего не меняется. */
const draftIs = (page: Page, topology: object, applied: object | null) => page.route('**/api/draft', async (route) => {
  if (route.request().method() !== 'GET') return route.continue();
  const d = (await (await route.fetch()).json()) as object;
  await route.fulfill({ json: { ...d, topology, applied, issues: [] } });
});
const bare = { version: 1, modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] } };
const legacy = { project: 'legacy', run_directory: '/opt/legacy', files: ['docker-compose.yml'], level: 'observe', roles: { 'test-panel': { service: 'panel', containers: ['legacy-panel'] } } };

test('снять принятую установку: вопрос называет потери, замену веб-сервера и занятые порты', async ({ page }) => {
  const applied = { ...bare, servers: [{ id: 'a', roles: ['test-panel', 'test-sub'], ingress: 'external', adopted: [legacy], role_config: { 'test-panel': { title: 'x' } } }], modules: { 'test-panel': {}, 'test-sub': {} }, domains: { panel: 'legacy.example.com', subscription: 'sub.example.com' } };
  await draftIs(page, applied, applied);
  await page.route('**/api/adoption', (route) => route.fulfill({ json: { applied, secrets: [], servers: {} } }));
  await login(page);
  await page.goto('/servers/a');
  await button(page, 'Снять с управления').click();
  const q = page.getByRole('dialog');
  await expect(q).toContainText('Из настроек уйдут:');
  await expect(q).toContainText('и параметры этого сервиса');
  await expect(q).toContainText('Домен legacy.example.com');
  await expect(q).toContainText('Вместо этого Orbit сделает сам:');
  await expect(q).toContainText('занимает порты 80 и 443');
  await expect(q).toContainText('Orbit перестанет следить за установкой');
  await q.getByRole('button', { name: 'Отмена' }).click();
  await expect(bar(page)).toHaveCount(0);
  // снято: сервис Orbit остался, веб-сервер стал nginx
  const [a] = applied.servers;
  await draftIs(page, { ...applied, servers: [{ id: a.id, roles: ['ingress', 'test-sub'], ingress: 'nginx', adopted: [] }], domains: { subscription: 'sub.example.com' } }, applied);
  await page.reload();
  await button(page, 'Отменить снятие').click();
  await expect(q).toContainText('Веб-сервер nginx, который сейчас в черновике этого сервера, сменится на чужой');
});

test('ответ сервера обрезан: сказано словами, технический текст свёрнут', async ({ page }) => {
  await draftIs(page, { ...bare, servers: [{ id: 'a', roles: [] }] }, null);
  const cut = 'Ответ сервера пришёл не полностью, прочитайте ещё раз';
  await page.route('**/api/firewall?**', (route) => route.fulfill({ json: { servers: [{ ...firewallOf('a', false), observed: null, observed_error: `${cut}\nнет «### orbit:end»` }] } }));
  await login(page);
  await page.goto('/servers/a');
  const fw = card(page, 'Файрвол');
  await expect(fw.getByText(cut)).toBeVisible();
  await expect(fw.getByText('orbit:end')).toBeHidden();
  await fw.getByText('Подробности').click();
  await expect(fw.getByText('orbit:end')).toBeVisible();
});

test('сервер только в черновике: убран без слов об агенте; черновик не сохранился: «убран» не сказано', async ({ page }) => {
  const one = { ...bare, servers: [{ id: 'main', roles: [] }] };
  await draftIs(page, { ...one, servers: [...one.servers, { id: 'plan-only', roles: [] }] }, one);
  await page.route('**/api/servers', (route) => route.fulfill({ json: serverList('main') }));
  let fail = true;
  await page.route('**/api/draft?**', (route) => (fail ? route.fulfill({ status: 500, json: { message: 'диск заполнен' } }) : route.fulfill({ json: { topology: one, updated_at: new Date().toISOString(), issues: [] } })));
  await login(page);
  const drop = async () => {
    await page.goto('/servers/plan-only');
    await removeButton(page).click();
    await typeName(page, 'plan-only', 'Убрать сервер');
  };
  await drop();
  await expect(bar(page)).toContainText('диск заполнен');
  await expect(page.getByText('Сервер plan-only убран')).toHaveCount(0);
  fail = false;
  await drop();
  await expect(page.getByText('Сервер plan-only убран')).toBeVisible();
  await expect(page.getByText('Агент Komodo на нём остаётся')).toHaveCount(0);
});

test('сервер Orbit на 1920 px: «Ставит Orbit» справа; файрвол под управлением высокий, тогда слева', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 869 });
  await login(page);
  const x = async (name: string) => (await card(page, name).boundingBox())!.x;
  for (const manage of [false, true]) {
    const t = { ...bare, modules: { 'test-backup': {} }, servers: [{ id: 'ctl', roles: ['controller'] }], firewall: { admin_allow_from: [], per_server: { ctl: { manage } } } };
    await draftIs(page, t, t);
    await page.goto('/servers/ctl');
    await expect(card(page, 'Ставит Orbit')).toBeVisible();
    expect(await x('Ставит Orbit')).toBe(await x(manage ? 'Сайты' : 'Файрвол'));
  }
});

test('снять отметку «Принять» после правки домена: сначала вопрос, отказ оставляет введённое', async ({ page }) => {
  await draftIs(page, { ...bare, servers: [{ id: 'a', roles: [] }] }, null);
  await page.route('**/api/adoption', (route) => route.fulfill({ json: { applied: null, secrets: [], servers: {} } }));
  await page.route('**/api/adoption/discover', (route) => route.fulfill({ json: { servers: [{ server: 'a', projects: [{ project: 'legacy', run_directory: '/opt/legacy', status: 'recognized', reasons: [], containers: ['legacy-panel'], roles: [{ role: 'test-panel', version: '1.0', differences: [] }], state: 'new', entry: legacy, refusal: null, domains: { 'test-panel': ['found.example.com'] } }], static_installs: [], published: [], ingress: { listeners: [], sites: [] }, firewall: { state: null, error: null } }] } }));
  await login(page);
  await page.goto('/servers/a');
  await button(page, 'Принять существующую установку').first().click();
  const take = page.getByRole('checkbox', { name: 'Принять legacy' });
  await take.check();
  const domain = card(page, 'test-panel').getByLabel('Домен');
  await expect(domain).toHaveValue('found.example.com');
  await domain.fill('mine.example.com');
  await take.click();
  const q = page.getByRole('dialog');
  await expect(q).toContainText('Домен mine.example.com');
  await q.getByRole('button', { name: 'Отмена' }).click();
  await expect(take).toBeChecked();
  await expect(domain).toHaveValue('mine.example.com');
  await take.click();
  await q.getByRole('button', { name: 'Снять отметку' }).click();
  await expect(take).not.toBeChecked();
  await expect(card(page, 'test-panel')).toHaveCount(0);
});

test('правка вернула черновик к применённому, но не сохранена: план открывает полоса, в «Журнале» второй кнопки нет', async ({ page }) => {
  const at = (address: string) => ({ ...bare, servers: [{ id: 'a', address, roles: [] }] });
  await draftIs(page, at('203.0.113.10'), at('203.0.113.9'));
  await login(page);
  await page.goto('/servers/a');
  await page.getByLabel('IP-адрес сервера').fill('203.0.113.9');
  await menu(page, 'Журнал').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Журнал' })).toBeVisible();
  await expect(bar(page)).toBeVisible();
  await expect(button(page, 'Проверить серверы')).toHaveCount(0);
});

test('«Порты и проба» есть в «Мониторинге», только когда есть параметры; в «Настройках» мониторинга нет', async ({ page }) => {
  let on = true;
  await page.route('**/api/modules', async (route) => {
    const mods = (await (await route.fetch()).json()) as { id: string }[];
    await route.fulfill({ json: mods.map((m) => (m.id === 'test-monitoring' ? { ...m, config_schema: { type: 'object', properties: { port: { type: 'integer', title: 'Порт' } } } } : m)) });
  });
  await page.route('**/api/draft', async (route) => {
    const d = (await (await route.fetch()).json()) as object;
    await route.fulfill({ json: { ...d, topology: { ...bare, servers: [], modules: on ? { 'test-monitoring': {} } : {} } } });
  });
  await login(page);
  await page.goto('/monitoring');
  await expect(page.getByRole('heading', { name: 'Порты и проба' })).toBeVisible();
  on = false;
  await page.goto('/monitoring');
  await expect(page.getByRole('heading', { name: 'Внешний контроль Orbit' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Порты и проба' })).toHaveCount(0);
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Доступ' })).toBeVisible();
  for (const gone of ['Порты и проба', 'Внешний контроль Orbit', 'Мониторинг']) await expect(page.getByRole('main').getByRole('heading', { name: gone })).toHaveCount(0);
});

const LIMITS = { cpu: { warning: 90, critical: 99 }, mem: { warning: 75, critical: 95 }, disk: { warning: 75, critical: 95 } };
const loadOf = (name: string, more: object = {}) => ({ name, limits: LIMITS, state: 'fresh', at: new Date().toISOString(), cpu: 12, mem: 41, disk: 34, disks: [{ mount: '/', percent: 34 }], ...more });
const limitField = (page: Page, name: string) => page.locator('#limits').getByLabel(name, { exact: true });

test('«Мониторинг»: действующие пороги показаны, правка одного записывает все шесть и уходит через полосу', async ({ page }) => {
  await login(page);
  await page.route('**/api/monitoring/load', (route) => route.fulfill({ json: { servers: [loadOf('main'), loadOf('sub', { limits: { ...LIMITS, mem: { warning: 60, critical: 80 } } })] } }));
  await page.goto('/monitoring');
  const memory = limitField(page, 'Память, %: Предупредить');
  await expect(memory).toHaveValue('75');
  await expect(page.locator('#limits')).toContainText('У серверов разные пороги, показаны пороги main');
  await expect(page.locator('#limits')).not.toContainText('Если убрать пороги');
  await expect(bar(page)).toHaveCount(0);
  await memory.fill('70');
  await expect(bar(page)).toBeVisible();
  await expect(page.locator('#limits')).not.toContainText('разные пороги');
  await limitField(page, 'Диск, %: Срочно').fill('70');
  await button(page, REVIEW).click();
  await planWindow(page).getByRole('link', { name: 'Перейти к полю' }).first().click();
  await expect(page).toHaveURL(/\/monitoring#limits$/);
  await expect(page.locator('#limits').getByRole('alert')).toContainText('порог «Срочно» не больше');
  await limitField(page, 'Диск, %: Срочно').fill('96');
  await button(page, REVIEW).click();
  await expect(planWindow(page)).toBeVisible();
  await expect.poll(async () => ((await (await page.request.get('/api/draft')).json()) as { topology: { monitoring?: { resources?: object } } }).topology.monitoring?.resources)
    .toEqual({ ...LIMITS, mem: { warning: 70, critical: 95 }, disk: { warning: 75, critical: 96 } });
  await page.keyboard.press('Escape');
  await expect(page.locator('#limits')).toContainText('Если убрать пороги');
  await button(page, 'Убрать пороги из Orbit').click();
  await expect(memory).toHaveValue('75');
  await page.request.post('/api/draft/discard');
});

test('«Мониторинг»: Komodo не ответил, пороги не выдуманы', async ({ page }) => {
  await login(page);
  await showLoad(page, () => []);
  await page.route('**/api/monitoring/load', (route) => route.fulfill({ status: 502, json: { message: 'Komodo не ответил, нагрузка серверов недоступна' } }));
  await page.goto('/monitoring');
  await expect(card(page, 'Нагрузка серверов').getByRole('alert')).toContainText('Komodo не ответил');
  await expect(page.locator('#limits').getByRole('alert')).toContainText('Действующие пороги неизвестны');
  await expect(limitField(page, 'Память, %: Предупредить')).toHaveCount(0);
});

/** Применены серверы main и sub; нагрузку и историю отдаёт тест. */
async function showLoad(page: Page, load: () => object[], history: (name: string, period: string) => { step_ms: number; points: object[] } | null = () => ({ step_ms: 600_000, points: [] }), more: object = {}) {
  await page.route('**/api/draft', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const d = (await (await route.fetch()).json()) as object;
    const applied = { ...bare, servers: ['main', 'sub'].map((id) => ({ id, roles: [] })), modules: {}, ...more };
    await route.fulfill({ json: { ...d, topology: applied, applied, issues: [] } });
  });
  const asked = { load: 0, history: [] as string[] };
  await page.route('**/api/monitoring/load', (route) => { asked.load++; return route.fulfill({ json: { servers: load() } }); });
  await page.route(/\/api\/monitoring\/load\/[^/]+\?period=/, (route) => {
    const u = new URL(route.request().url());
    const [name, period] = [u.pathname.split('/').pop()!, u.searchParams.get('period')!];
    asked.history.push(`${name} ${period}`);
    const h = history(name, period);
    return h ? route.fulfill({ json: h }) : route.fulfill({ status: 404, json: { error: 'not_found', message: 'Такого сервера нет' } });
  });
  return asked;
}
const loadRow = (page: Page, name: string) => card(page, 'Нагрузка серверов').getByRole('row').filter({ has: page.getByRole('button', { name, exact: true }) });

test('нагрузка: старый замер и отсутствующий сервер не зелёные, выше порога «внимание», открыт первый проблемный', async ({ page }) => {
  await login(page);
  let servers: object[] = [loadOf('main'), loadOf('sub', { mem: 81, disks: [{ mount: '/', percent: 34 }, { mount: '/boot/efi', percent: 3 }] })];
  await showLoad(page, () => servers, (name) => (name === 'sub' ? { step_ms: 600_000, points: [] } : null));
  await page.goto('/monitoring');
  await expect(loadRow(page, 'main').locator('[data-kind=ok]')).toHaveText('в норме');
  await expect(loadRow(page, 'sub').locator('[data-kind=warn]')).toHaveText('внимание');
  await expect(card(page, 'История sub')).toContainText('81%, порог 75%');
  await expect(card(page, 'История sub')).toContainText('Нет данных за этот период');
  // остальные диски доступны и с клавиатуры
  await loadRow(page, 'sub').locator('[tabindex="0"]').focus();
  await expect(page.getByRole('tooltip')).toContainText('/boot/efi: 3%');
  servers = [loadOf('sub', { state: 'stale', mem: 99 })];
  await page.reload();
  await expect(loadRow(page, 'main').locator('[data-kind]')).toHaveText('неизвестно');
  await expect(loadRow(page, 'sub').locator('[data-kind]')).toHaveText('устарело');
  await expect(card(page, 'История main').getByRole('alert')).toContainText('Komodo не знает этот сервер');
});

test('«Мониторинг»: в применённых настройках нет серверов, экран работает', async ({ page }) => {
  await login(page);
  await showLoad(page, () => [], undefined, { servers: [] });
  await page.goto('/monitoring');
  await expect(card(page, 'Сервисы и каскады')).toContainText('Ещё ничего не развёрнуто');
  await expect(card(page, 'Нагрузка серверов')).toHaveCount(0);
  await expect(button(page, 'Начать обслуживание')).toBeVisible();
});

test('нагрузка: один сервер, между таблицей и графиками нет пустоты', async ({ page }) => {
  await login(page);
  await showLoad(page, () => [loadOf('main')], undefined, { servers: [{ id: 'main', roles: [] }] });
  await page.goto('/monitoring');
  await expect(loadRow(page, 'main')).toBeVisible();
  const [load, past] = [(await card(page, 'Нагрузка серверов').boundingBox())!, (await card(page, 'История main').boundingBox())!];
  expect(past.y - load.y - load.height).toBeLessThan(20);
});

test('нагрузка: число не округлено до порога, пока он не достигнут', async ({ page }) => {
  await login(page);
  await showLoad(page, () => [loadOf('main', { mem: 74.9 }), loadOf('sub', { mem: 75 })]);
  await page.goto('/monitoring');
  await expect(loadRow(page, 'main')).toContainText('74%');
  await expect(loadRow(page, 'main')).toContainText('в норме');
  await expect(loadRow(page, 'sub')).toContainText('75%');
  await expect(loadRow(page, 'sub')).toContainText('внимание');
});

test('нагрузка: серверов много, сказано, сколько ниже, выбранный сам прокручен на вид', async ({ page }) => {
  await login(page);
  const names = Array.from({ length: 12 }, (_, n) => `node-${n + 1}`);
  await showLoad(page, () => names.map((n) => loadOf(n, n === 'node-9' ? { mem: 81 } : {})), undefined, { servers: names.map((id) => ({ id, roles: [] })) });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/monitoring');
  await expect(card(page, 'История node-9')).toBeVisible();
  const below = page.getByText(/^Ниже ещё серверов: \d+$/);
  await expect(below).toHaveText('Ниже ещё серверов: 3');
  // название и заголовки столбцов не уехали вместе со строками
  await expect(card(page, 'Нагрузка серверов').getByRole('heading')).toBeInViewport({ ratio: 1 });
  await expect(card(page, 'Нагрузка серверов').getByRole('columnheader', { name: 'Память' })).toBeInViewport({ ratio: 0.9 });
  await expect(loadRow(page, 'node-9')).toBeInViewport({ ratio: 1 });
  const [row, bar] = [(await loadRow(page, 'node-9').boundingBox())!, (await below.boundingBox())!];
  expect(row.y + row.height).toBeLessThanOrEqual(bar.y + 1);
  await loadRow(page, 'node-12').scrollIntoViewIfNeeded();
  await page.mouse.move(row.x + 40, row.y);
  await page.mouse.wheel(0, 2000);
  await expect(below).toHaveCount(0);
  await expect(loadRow(page, 'node-12')).toBeInViewport({ ratio: 1 });
});

test('графики: пока история читается, об этом сказано; часы браузера спешат, линия не выходит за край', async ({ page }) => {
  await login(page);
  const point = (minutesAgo: number) => ({ at: new Date(Date.now() - minutesAgo * 60_000).toISOString(), cpu: 11, mem: 50, disk: 60 });
  await showLoad(page, () => [loadOf('main'), loadOf('sub')], () => ({ step_ms: 600_000, points: [1430, 1420, 1410, 20, 10].map(point) }));
  await page.clock.setFixedTime(Date.now() + 15 * 60_000);
  let answer = () => {};
  const held = new Promise<void>((r) => { answer = r; });
  await page.route(/\/api\/monitoring\/load\/main\?/, async (route) => { await held; await route.fallback(); });
  await page.goto('/monitoring');
  const cpu = card(page, 'История main').locator('figure').first();
  await expect(cpu).toContainText('Загрузка');
  await button(page, 'Таблицей').click();
  await expect(card(page, 'История main')).toContainText('Загрузка');
  await button(page, 'Графиками').click();
  answer();
  await expect(page.getByRole('slider', { name: 'Процессор, main' })).toHaveAttribute('aria-valuemax', '3');
  await expect(cpu).not.toContainText('Загрузка');
  expect(await cpu.locator('path').nth(2).getAttribute('d')).not.toContain('-');
});

test('нагрузка читается раз в 15 секунд и только пока вкладка видна', async ({ page }) => {
  await login(page);
  const asked = await showLoad(page, () => [loadOf('main'), loadOf('sub')]);
  await page.clock.install();
  await page.goto('/monitoring');
  await expect(loadRow(page, 'main')).toBeVisible();
  const before = asked.load;
  await page.clock.runFor(15_000);
  await expect.poll(() => asked.load).toBe(before + 1);
  const show = (state: string) => page.evaluate((s) => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: s }); document.dispatchEvent(new Event('visibilitychange')); }, state);
  await show('hidden');
  await page.clock.runFor(120_000);
  expect(asked.load).toBe(before + 1);
  await show('visible');
  await expect.poll(() => asked.load).toBe(before + 2);
});

test('графики: пропуск это разрыв, значение видно под указателем и с клавиатуры, те же данные таблицей', async ({ page }) => {
  await login(page);
  const end = Date.now();
  const point = (minutesAgo: number, cpu: number) => ({ at: new Date(end - minutesAgo * 60_000).toISOString(), cpu, mem: 50, disk: 60 });
  const asked = await showLoad(page, () => [loadOf('main'), loadOf('sub')], (_, period) => ({ step_ms: 600_000, points: period === 'day' ? [point(720, 11), point(710, 22), point(20, 33), point(10, 44)] : [point(10, 77)] }));
  await page.goto('/monitoring');
  const cpu = page.getByRole('slider', { name: 'Процессор, main' });
  await expect(cpu.locator('path').nth(2)).toHaveAttribute('d', /^M[^M]+M[^M]+$/);
  const box = (await cpu.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2 - 20, box.y + 10);
  await expect(cpu).toContainText(': 11%');
  await expect(page.getByRole('slider', { name: 'Память, main' })).toContainText(': 50%');
  await page.mouse.move(0, 0);
  await expect(cpu).not.toContainText(': 11%');
  await cpu.focus();
  await expect(cpu).toHaveAttribute('aria-valuetext', /: 44%$/);
  await cpu.press('ArrowLeft');
  await expect(cpu).toHaveAttribute('aria-valuetext', /: 33%$/);
  await cpu.press('Home');
  await expect(cpu).toHaveAttribute('aria-valuetext', /: 11%$/);
  await button(page, 'Таблицей').click();
  await expect(card(page, 'История main').getByRole('row')).toHaveCount(5);
  await expect(card(page, 'История main').getByRole('row').nth(1)).toContainText('44%');
  await page.getByText('14 дней', { exact: true }).click();
  await expect(card(page, 'История main').getByRole('row').nth(1)).toContainText('77%');
  await button(page, 'sub').click();
  await expect(card(page, 'История sub')).toBeVisible();
  await expect.poll(() => asked.history).toEqual(['main day', 'main fortnight', 'sub fortnight']);
});

test('«Мониторинг»: на рабочих размерах главное видно без прокрутки, внешний контроль досягаем', async ({ page }) => {
  await login(page);
  await showLoad(page, () => [loadOf('main'), loadOf('sub')]);
  for (const [width, height] of [[1920, 869], [1366, 768], [1280, 720]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto('/monitoring');
    await expect(loadRow(page, 'sub')).toBeInViewport({ ratio: 1 });
    await expect(card(page, 'История main').locator('figure').nth(2)).toBeInViewport({ ratio: 1 });
    await expect(button(page, 'Начать обслуживание')).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => [document.documentElement.scrollHeight <= innerHeight, document.documentElement.scrollWidth <= innerWidth])).toEqual([true, true]);
    const outside = page.getByLabel('Адрес внешнего контроля (https)');
    await outside.scrollIntoViewIfNeeded();
    await expect(outside).toBeInViewport({ ratio: 1 });
  }
});

test('«Открытых сбоев нет» зелёное, только когда проверки известны; иначе то же, что на «Обзоре»', async ({ page }) => {
  await login(page);
  await showLoad(page, () => [loadOf('main'), loadOf('sub')], undefined, { servers: [{ id: 'main', roles: ['panel'] }] });
  await page.route('**/api/incidents?state=**', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/servers', (route) => route.fulfill({ json: serverList('main') }));
  let state = 'unknown';
  await page.route('**/api/monitoring/state', (route) => route.fulfill({ json: { checks: [{ id: 'p', object: 'service:main:test-panel.panel', title: 'Панель', state, observation_warning: false, signals: [] }], links: [], observed: [] } }));
  await page.goto('/');
  await expect(page.getByText('Сбоев не видно, но данные есть не обо всём')).toBeVisible();
  await page.goto('/monitoring');
  await expect(card(page, 'Открытые сбои').locator('[data-kind=unknown]')).toHaveText('Сбоев не видно, но данные есть не обо всём');
  await expect(card(page, 'Открытые сбои')).not.toContainText('Открытых сбоев нет');
  state = 'ok';
  await page.reload();
  await expect(card(page, 'Открытые сбои').locator('[data-kind=ok]')).toHaveText('Открытых сбоев нет');
  // источник не ответил: зелёного нет
  await page.route('**/api/servers', (route) => route.fulfill({ status: 502, json: { message: 'Komodo не ответил' } }));
  await page.reload();
  await expect(card(page, 'Сервисы и каскады').getByRole('alert')).toBeVisible();
  await expect(card(page, 'Открытые сбои').locator('[data-kind=unknown]')).toBeVisible();
  await expect(card(page, 'Открытые сбои').locator('[data-kind=ok]')).toHaveCount(0);
});

test('каскады названы одинаково в списке, полосе и сбоях; два между теми же серверами различимы', async ({ page }) => {
  await login(page);
  const link = (id: string) => ({ id, kind: 'cascade', from: 'main', to: 'sub', outbound: 'vless', bridge_port: 10443, expected_exit_ip: '203.0.113.5' });
  await showLoad(page, () => [loadOf('main'), loadOf('sub')], undefined, { links: [link('one'), link('two')] });
  const at = new Date().toISOString();
  await page.route('**/api/incidents?state=open', (route) => route.fulfill({ json: [{ id: 1, object: 'link:one', state: 'open', cause_check: '', title: 'Трафик не проходит', message: '', started_at: at, opened_at: at, closed_at: null, parent_id: null, reopen_count: 0 }] }));
  await page.goto('/monitoring');
  await expect(card(page, 'Открытые сбои')).toContainText('Каскад one');
  for (const name of ['Каскад one', 'Каскад two']) {
    await expect(card(page, 'Сервисы и каскады').getByRole('link', { name, exact: true })).toHaveCount(1);
    await expect(card(page, 'Прошлые сбои').getByText(name, { exact: true })).toHaveCount(1);
  }
  await expect(card(page, 'Сервисы и каскады')).toContainText('main › sub');
});

test('список объектов обслуживания не загрузился: начать нельзя, причина и повтор видны', async ({ page }) => {
  await login(page);
  let broken = true;
  await page.route('**/api/maintenance/objects', (route) => (broken ? route.fulfill({ status: 500, json: { message: 'Список не прочитан' } }) : route.fulfill({ json: ['server:main'] })));
  await page.goto('/monitoring');
  const panel = card(page, 'Обслуживание');
  await expect(panel.getByRole('alert')).toContainText('Список не прочитан');
  await expect(button(page, 'Начать обслуживание')).toBeDisabled();
  broken = false;
  await panel.getByRole('button', { name: 'Повторить' }).click();
  await expect(button(page, 'Начать обслуживание')).toBeEnabled();
});

test('прежняя закладка открывает «Мониторинг» на нужном разделе; редкие параметры свёрнуты', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await login(page);
  await showLoad(page, () => [loadOf('main'), loadOf('sub')], undefined, { modules: { 'test-monitoring': {} } });
  await page.route('**/api/modules', async (route) => {
    const mods = (await (await route.fetch()).json()) as { id: string }[];
    await route.fulfill({ json: mods.map((m) => (m.id === 'test-monitoring' ? { ...m, config_schema: { type: 'object', properties: { port: { type: 'integer', title: 'Порт' } } } } : m)) });
  });
  // пороги приходят позже остального и раздвигают панель
  await page.route('**/api/monitoring/load', async (route) => { await new Promise((r) => setTimeout(r, 500)); await route.fulfill({ json: { servers: [loadOf('main'), loadOf('sub')] } }); });
  for (const [old, id] of [['deadman', 'deadman'], ['monitoring', 'checks']]) {
    await page.goto('about:blank');
    await page.goto(`/settings#${old}`);
    await expect(page.locator('#limits input').first()).toBeVisible();
    await expect(page.locator(`#${id} h3`)).toBeInViewport({ ratio: 1 });
  }
  const rare = page.locator('#ports').getByRole('button', { name: 'Редкие параметры' });
  await expect(rare).toHaveAttribute('aria-expanded', 'false');
  await rare.click();
  await expect(page.locator('#ports').getByLabel('Порт')).toBeVisible();
});

test('старая ссылка из Telegram открывает нужный сбой, даже если он не среди последних; удалённый назван', async ({ page }) => {
  const at = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
  const inc = (id: number, days: number, more: object = {}) => ({ id, object: 'server:main', state: 'closed', cause_check: '', title: `Не отвечает ${id}`, message: '', started_at: at(days), opened_at: at(days), closed_at: at(days - 0.01), parent_id: null, reopen_count: 0, ...more });
  await page.route('**/api/incidents?state=closed**', (route) => route.fulfill({ json: Array.from({ length: 30 }, (_, n) => inc(100 - n, n + 1)) }));
  await page.route(/\/api\/incidents\/\d+$/, (route) => {
    const id = Number(route.request().url().split('/').pop());
    return id === 5 ? route.fulfill({ status: 404, json: { error: 'not_found' } }) : route.fulfill({ json: { incident: inc(id, id === 7 ? 200 : 100 - id + 1), signals: [{ check_id: 'x', point: 'main', role: 'cause', at: at(1), title: 'Проверка связи' }], absorbed: [] } });
  });
  await login(page);
  for (const id of [100, 72, 7]) {
    await page.goto(`/incidents/${id}`);
    await expect(page.locator(`#incident-${id}`)).toBeInViewport();
    await expect(page.locator(`#incident-${id}`)).toContainText('Проверка связи');
    await expect(page.locator('[id^=incident-][data-open]')).toHaveCount(1);
  }
  await page.goto('/incidents/5');
  await expect(card(page, 'Открытые сбои')).toContainText('Сбоя #5 нет');
});

test('обслуживание: объект выбирается по названию, уходит идентификатор; окно с пропавшим объектом видно и отменяется', async ({ page }) => {
  await login(page);
  let sent: { scope?: string[]; starts_at?: string } = {};
  let list = [{ id: 1, title: 'Старое', starts_at: new Date().toISOString(), duration_minutes: 90, repeat: 'daily', scope: ['server:gone'] }];
  await page.route('**/api/maintenance/objects', (route) => route.fulfill({ json: ['server:main', 'link:a-b'] }));
  await page.route('**/api/maintenance/windows**', (route) => {
    const r = route.request();
    if (r.method() === 'POST') { sent = r.postDataJSON() as typeof sent; return route.fulfill({ status: 201, json: { id: 2 } }); }
    if (r.method() === 'DELETE') { list = []; return route.fulfill({ json: { ok: true } }); }
    return route.fulfill({ json: list });
  });
  await page.goto('/monitoring');
  const panel = card(page, 'Обслуживание');
  await expect(panel).toContainText('сервер gone (уже нет)');
  await panel.getByRole('combobox', { name: 'Что обслуживаете' }).or(panel.getByRole('textbox', { name: 'Что обслуживаете' })).first().click();
  await page.getByRole('option', { name: 'Каскад a-b' }).click();
  await page.keyboard.press('Escape');
  await button(page, 'Начать обслуживание').click();
  await expect.poll(() => sent.scope).toEqual(['link:a-b']);
  expect(Math.abs(Date.parse(sent.starts_at!) - Date.now())).toBeLessThan(60_000);
  await panel.getByRole('button', { name: 'Отменить', exact: true }).click();
  await button(page, 'Отменить обслуживание').click();
  await expect(panel).not.toContainText('Старое');
});

const removeButton = (page: Page) => button(page, 'Убрать сервер');
const typeName = async (page: Page, name: string, ok: string) => {
  const q = page.getByRole('dialog');
  await expect(q.getByRole('button', { name: ok, exact: true })).toBeDisabled();
  await q.getByLabel(/^Введите имя/).fill(name);
  await q.getByRole('button', { name: ok, exact: true }).click();
};

test('убрать сервер: у сервера Orbit кнопки нет, при других изменениях сказано почему, отказ в плане возвращает черновик', async ({ page }) => {
  await login(page);
  await page.goto('/servers/main');
  await expect(card(page, 'test-panel')).toBeVisible();
  await expect(removeButton(page)).toHaveCount(0);
  await page.goto('/servers/sub');
  const title = card(page, 'dummy-web').getByLabel('title');
  const was = await title.inputValue();
  await title.fill('Другое');
  await removeButton(page).click();
  await expect(page.getByRole('main').getByRole('alert').filter({ hasText: 'Сейчас убрать нельзя' })).toContainText('примените или отмените');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await title.fill(was);
  await expect(page.getByText('примените или отмените')).toHaveCount(0);
  await title.fill('Другое');
  await expect(bar(page)).toBeVisible();
  await expect(page.getByText('примените или отмените')).toHaveCount(0);
  await title.fill(was);

  await removeButton(page).click();
  const q = page.getByRole('dialog');
  await expect(q).toContainText('dummy-web');
  await expect(q).toContainText('правила файрвола');
  await expect(q).toContainText('агент Komodo');
  await typeName(page, 'sub', 'Перейти к плану');
  await expect(planWindow(page).getByRole('button', { name: 'Применить', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card(page, 'dummy-web')).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
});

test('сервер недоступен: «Забыть» с предупреждением; состояние неизвестно: сказано почему нельзя', async ({ page }) => {
  await login(page);
  let status = 'offline';
  await page.route('**/api/servers', (route) => route.fulfill({ json: serverList('main', 'sub').map((s) => (s.name === 'sub' ? { ...s, status } : s)) }));
  let sent: unknown;
  await page.route('**/api/servers/id-sub', (route) => { sent = route.request().postDataJSON(); return route.fulfill({ status: 403, json: { error: 'relogin_required', message: 'Выйдите из Orbit, войдите снова и повторите.' } }); });
  await page.goto('/servers/sub');
  await button(page, 'Забыть сервер').click();
  await expect(page.getByRole('dialog')).toContainText('могут ещё работать');
  await typeName(page, 'sub', 'Забыть сервер');
  await expect(page.getByRole('main').getByText('войдите снова')).toBeVisible();
  expect(sent).toEqual({ confirm: 'sub', forget: true });
  status = 'unknown';
  await page.reload();
  await removeButton(page).click();
  await expect(page.getByRole('main').getByRole('alert').filter({ hasText: 'Сейчас убрать нельзя' })).toContainText('неизвестно');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

/** Ответы на применение по очереди; тела запросов копятся. Настоящий сервер ничего не применяет, поэтому процедура 999 дописывается в журнал. */
async function fakeApply(page: Page, ...answers: ('failed' | 'lost' | 'refused' | Promise<void>)[]) {
  const sent: { remove_server?: string }[] = [];
  let status: string | null = null;
  let name: string | undefined;
  await page.route('**/api/journal', async (route) => {
    const j = (await (await route.fetch()).json()) as { procedures: object[] };
    if (status) j.procedures.unshift({ id: 999, kind: 'apply', status, started_at: new Date().toISOString(), finished_at: null, author: 'admin', error: null });
    await route.fulfill({ json: j });
  });
  await page.route('**/api/procedures/999', (route) => route.fulfill({ json: { status, started_at: new Date().toISOString(), details: JSON.stringify({ plan: { steps: [] }, remove_server: name && { id: null, name } }) } }));
  await page.route('**/api/apply', async (route) => {
    sent.push(route.request().postDataJSON() as { remove_server?: string });
    const a = answers[sent.length - 1];
    if (a === 'lost') return route.abort('connectionreset');
    if (a === 'refused') return route.fulfill({ status: 409, json: { error: 'busy', message: 'Идёт бэкап' } });
    status = 'running';
    name = sent.at(-1)!.remove_server;
    await page.unroute('**/api/procedures/999/events');
    await page.route('**/api/procedures/999/events', async (r) => {
      if (typeof a === 'object') await a;
      status = 'failed';
      await r.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({ type: 'done', status: 'failed', error: 'Komodo не ответил' })}\n\n` });
    });
    return route.fulfill({ json: { procedure_id: 999 } });
  });
  return sent;
}
const applyPlan = async (page: Page) => {
  const sent = page.waitForRequest('**/api/apply');
  await planWindow(page).getByRole('button', { name: 'Применить', exact: true }).click();
  await confirm(page).or(planWindow(page).getByText('Применяю план')).first().waitFor();
  if (await confirm(page).isVisible()) await confirm(page).click();
  await sent;
};
const toRemovePlan = async (page: Page) => {
  await removeButton(page).click();
  await typeName(page, 'sub', 'Перейти к плану');
  await expect(planWindow(page).getByRole('button', { name: 'Применить', exact: true })).toBeVisible();
};
/** Журнал не читается, пока не вызвали возвращённое. */
const breakJournal = async (page: Page) => {
  const abort = (r: Route) => r.abort('connectionreset');
  await page.route('**/api/journal', abort);
  return () => page.unroute('**/api/journal', abort);
};
const draftServers = async (page: Page) => ((await (await page.request.get('/api/draft')).json()) as { topology: { servers: { id: string }[] } }).topology.servers.map((s) => s.id);
const dropRemoval = async (page: Page) => {
  await button(page, 'Отменить').click();
  await button(page, 'Отменить изменения').click();
  await expect(bar(page)).toHaveCount(0);
  expect(await draftServers(page)).toContain('sub');
};

test('удаление сорвалось: повтор с полосы, в том числе после F5, снова отключает сервер', async ({ page }) => {
  await login(page);
  await page.goto('/servers/sub');
  const sent = await fakeApply(page, 'failed', 'refused', 'failed', 'refused');
  await toRemovePlan(page);
  await applyPlan(page);
  await expect(planWindow(page).getByText('Komodo не ответил')).toBeVisible();
  // повтор в том же окне получил отказ: первое применение уже что-то остановило
  await applyPlan(page);
  await expect(planWindow(page).getByText('Идёт бэкап')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(planWindow(page)).toHaveCount(0);
  expect(await draftServers(page)).not.toContain('sub');

  await button(page, REVIEW).click();
  await expect(planWindow(page)).toContainText('Убрать сервер sub');
  await applyPlan(page);
  await expect(planWindow(page).getByText('Komodo не ответил')).toBeVisible();
  // F5 при открытом окне: удаление уже начато, закрытие черновик не возвращает
  await page.reload();
  await expect(planWindow(page).getByRole('button', { name: 'Применить', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(planWindow(page)).toHaveCount(0);
  expect(await draftServers(page)).not.toContain('sub');

  await button(page, REVIEW).click();
  await applyPlan(page);
  await expect(planWindow(page).getByText('Идёт бэкап')).toBeVisible();
  expect(sent.map((s) => s.remove_server)).toEqual(['sub', 'sub', 'sub', 'sub']);
  await page.keyboard.press('Escape');
  await dropRemoval(page);
});

test('откат и импорт к состоянию без сервера: обычный план, сервер от Orbit не отключается', async ({ page }) => {
  await login(page);
  await page.goto('/servers/sub');
  await toRemovePlan(page);
  const { topology } = (await (await page.request.get('/api/draft')).json()) as { topology: object };
  await page.keyboard.press('Escape');
  await expect(bar(page)).toHaveCount(0);
  const sent = await fakeApply(page, 'refused', 'refused');
  const candidate = { topology, errors: [], secrets: [], versions: [], warnings: [], deferred: [], adopted: [], choose: {} };
  await page.route('**/api/revisions/1/candidate', (route) => route.fulfill({ json: candidate }));
  await page.route('**/api/import', (route) => route.fulfill({ json: { active: true, source: 'files', started_at: new Date().toISOString(), has_settings: false, choices: {} } }));
  await page.route('**/api/import/candidate', (route) => route.fulfill({ json: candidate }));
  for (const from of ['/rollback/1', '/import']) {
    await page.goto(from);
    await button(page, 'Поместить в черновик').click();
    await expect(planWindow(page).getByRole('button', { name: 'Применить', exact: true })).toBeVisible();
    await expect(planWindow(page)).not.toContainText('Убрать сервер');
    await applyPlan(page);
    await expect(planWindow(page).getByText('Идёт бэкап')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(planWindow(page)).toHaveCount(0);
    await dropRemoval(page);
  }
  expect(sent.map((s) => 'remove_server' in s)).toEqual([false, false]);
});

test('ответ на удаление потерян: ни Esc, ни «Сверить» и Esc черновик не возвращают', async ({ page }) => {
  await login(page);
  await page.goto('/servers/sub');
  const sent = await fakeApply(page, 'lost', 'lost');
  const unknown = planWindow(page).getByText('Ответ на запуск не получен: исход неизвестен');
  await toRemovePlan(page);
  // журнал читается, но процедуры в нём нет: черновик бережёт только сам неизвестный исход
  await applyPlan(page);
  await expect(unknown).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bar(page)).toContainText('Связь с ходом применения потеряна');
  await expect(page.locator('main')).not.toHaveAttribute('inert');
  expect(await draftServers(page)).not.toContain('sub');
  await button(page, 'Скрыть').click();
  await dropRemoval(page);

  await toRemovePlan(page);
  const mend = await breakJournal(page);
  await applyPlan(page);
  await expect(unknown).toBeVisible();
  await mend();
  await button(page, 'Сверить').click();
  await expect(planWindow(page).getByRole('button', { name: 'Применить', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(planWindow(page)).toHaveCount(0);
  await expect(bar(page)).toBeVisible();
  await expect(page.locator('main')).not.toHaveAttribute('inert');
  expect(await draftServers(page)).not.toContain('sub');
  expect(sent.map((s) => s.remove_server)).toEqual(['sub', 'sub']);
  await dropRemoval(page);
});

test('удаление идёт или его исход неизвестен: закрытие окна черновик не возвращает, повтор отключает сервер', async ({ page }) => {
  await login(page);
  await page.goto('/servers/sub');
  const held = gate();
  const sent = await fakeApply(page, held.promise, 'lost', 'refused');
  await toRemovePlan(page);
  await applyPlan(page);
  await expect(planWindow(page).getByText('Можно закрыть, работа продолжится')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bar(page)).toContainText('Применяется');
  expect(await draftServers(page)).not.toContain('sub');
  held.resolve();
  await button(page, 'Показать итог').click();
  await expect(planWindow(page).getByRole('button', { name: 'Применить', exact: true })).toBeVisible();

  const mend = await breakJournal(page);
  await applyPlan(page);
  await expect(planWindow(page).getByText('исход неизвестен')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bar(page)).toContainText('Связь с ходом применения потеряна');
  expect(await draftServers(page)).not.toContain('sub');
  await mend();
  await button(page, 'Показать итог').click();
  await button(page, 'Сверить').click();
  await applyPlan(page);
  await expect(planWindow(page).getByText('Идёт бэкап')).toBeVisible();
  expect(sent.map((s) => s.remove_server)).toEqual(['sub', 'sub', 'sub']);
  await page.keyboard.press('Escape');
  await dropRemoval(page);
});

test('после F5 журнал не прочитан: закрытие окна удаления черновик не возвращает', async ({ page }) => {
  await login(page);
  await page.goto('/servers/sub');
  await toRemovePlan(page);
  await page.route('**/api/journal', (r) => r.abort('connectionreset'));
  await page.reload();
  await expect(planWindow(page).getByText('Журнал не прочитан')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(planWindow(page)).toHaveCount(0);
  await expect(bar(page)).toBeVisible();
  expect(await draftServers(page)).not.toContain('sub');
  await page.unroute('**/api/journal');
  await dropRemoval(page);
});

test('«Вперёд» к отменённому плану удаления новые правки не стирает', async ({ page }) => {
  await login(page);
  await page.goto('/servers/sub');
  await toRemovePlan(page);
  await page.goBack(); // «Назад», а не Esc: запись истории остаётся прежней
  await expect(bar(page)).toHaveCount(0);
  const title = card(page, 'dummy-web').getByLabel('title');
  await title.fill('Новая правка');
  await expect(bar(page)).toBeVisible();
  await page.goForward();
  await expect(planWindow(page)).toBeVisible();
  await expect(planWindow(page).getByText('Строю план')).toHaveCount(0);
  await expect(planWindow(page)).not.toContainText('Убрать сервер');
  await page.keyboard.press('Escape');
  await expect(planWindow(page)).toHaveCount(0);
  await expect(title).toHaveValue('Новая правка');
  await expect(bar(page)).toBeVisible();
  await dropRemoval(page);
});

/** Сервер sub не в сети, и «Забыть» проходит: настоящий черновик цел, ответы консоли уже без сервера. */
async function forgettable(page: Page) {
  const now = { gone: false, listed: true, status: 'offline' };
  await page.route('**/api/servers', (route) => route.fulfill({ json: serverList(...(now.listed ? ['main', 'sub'] : ['main'])).map((s) => (s.name === 'sub' ? { ...s, status: now.status } : s)) }));
  await page.route('**/api/servers/id-sub', (route) => { now.gone = true; now.listed = false; return route.fulfill({ json: {} }); });
  await page.route('**/api/draft', async (route) => {
    const d = (await (await route.fetch()).json()) as Record<'topology' | 'applied', { servers: { id: string }[]; modules: Record<string, unknown> }>;
    if (now.gone) d.applied = d.topology = { ...d.topology, servers: d.topology.servers.filter((s) => s.id !== 'sub') };
    await route.fulfill({ json: d });
  });
  return now;
}
const restoreSub = async (page: Page) => {
  await page.unroute('**/api/draft');
  await page.unroute('**/api/servers');
  await page.goto('/servers/sub');
  await dropRemoval(page);
};

for (const again of [false, true]) test(`удаление сорвалось, сервер потом забыли${again ? ' и подключили заново' : ''}: план обычный`, async ({ page }) => {
  await login(page);
  await page.goto('/servers/sub');
  const sent = await fakeApply(page, 'failed', 'refused');
  await toRemovePlan(page);
  await applyPlan(page);
  await expect(planWindow(page).getByText('Komodo не ответил')).toBeVisible();
  await page.keyboard.press('Escape');
  const now = await forgettable(page);
  await page.goto('/servers/sub');
  await button(page, 'Забыть сервер').click();
  await typeName(page, 'sub', 'Забыть сервер');
  await expect(page.getByText('Сервер sub убран')).toBeVisible();
  if (again) {
    Object.assign(now, { listed: true, status: 'online' });
    await page.goto('/servers/sub');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('sub');
  }
  await checkServers(page);
  await expect(planWindow(page).getByRole('button', { name: 'Применить', exact: true })).toBeVisible();
  await expect(planWindow(page)).not.toContainText('Убрать сервер');
  await applyPlan(page);
  await expect(planWindow(page).getByText('Идёт бэкап')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(planWindow(page)).toHaveCount(0);
  expect(sent.map((s) => s.remove_server)).toEqual(['sub', undefined]);
  await restoreSub(page);
});

test('итог сорванного удаления висит в полосе, а сервер забыли: полоса его больше не предлагает', async ({ page }) => {
  await login(page);
  await page.goto('/servers/sub');
  const held = gate();
  await fakeApply(page, held.promise);
  await toRemovePlan(page);
  await applyPlan(page);
  await expect(planWindow(page).getByText('Можно закрыть, работа продолжится')).toBeVisible();
  await page.keyboard.press('Escape');
  await forgettable(page);
  held.resolve();
  await expect(button(page, 'Показать итог')).toBeVisible();
  await button(page, 'Забыть сервер').click({ timeout: 12_000 });
  await typeName(page, 'sub', 'Забыть сервер');
  await expect(page.getByText('Сервер sub убран')).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  await restoreSub(page);
});

test('итог сорванного удаления висит в полосе, ответ на «Забыть» потерян: полоса удаление больше не предлагает', async ({ page }) => {
  await login(page);
  await page.goto('/servers/sub');
  const held = gate();
  await fakeApply(page, held.promise);
  await toRemovePlan(page);
  await applyPlan(page);
  await expect(planWindow(page).getByText('Можно закрыть, работа продолжится')).toBeVisible();
  await page.keyboard.press('Escape');
  await forgettable(page);
  held.resolve();
  await page.route('**/api/servers/*', (r) => (r.request().method() === 'DELETE' ? r.abort() : r.fallback()));
  await expect(button(page, 'Показать итог')).toBeVisible();
  await button(page, 'Забыть сервер').click({ timeout: 12_000 });
  await typeName(page, 'sub', 'Забыть сервер');
  await expect(page.getByRole('main').getByRole('alert')).toBeVisible();
  await expect(button(page, 'Показать итог')).toHaveCount(0);
  await dropRemoval(page);
});

for (const [outcome, said] of [['failed', 'Komodo не ответил'], ['lost', 'Ответ на запуск не получен']] as const) test(`удаление начато (${outcome}), окно закрыто и открыто кнопкой снова: Esc черновик не возвращает`, async ({ page }) => {
  await login(page);
  await page.goto('/servers/sub');
  const sent = await fakeApply(page, outcome);
  await toRemovePlan(page);
  await applyPlan(page);
  await expect(planWindow(page).getByText(said)).toBeVisible();
  await page.keyboard.press('Escape');
  if (outcome === 'lost') await button(page, 'Скрыть').click();
  await toRemovePlan(page);
  await expect(planWindow(page)).toContainText('Убрать сервер sub');
  await page.keyboard.press('Escape');
  await expect(planWindow(page)).toHaveCount(0);
  await expect(bar(page)).toBeVisible();
  await expect(page.locator('main')).not.toHaveAttribute('inert');
  expect(await draftServers(page)).not.toContain('sub');
  expect(sent.map((s) => s.remove_server)).toEqual(['sub']);
  await dropRemoval(page);
});

test('«Забыть» прошло: сказано об этом, открыт другой сервер', async ({ page }) => {
  await login(page);
  await forgettable(page);
  await page.goto('/servers/sub');
  await button(page, 'Забыть сервер').click();
  await typeName(page, 'sub', 'Забыть сервер');
  await expect(page.getByText('Сервер sub убран')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('sub');
  await expect(bar(page)).toHaveCount(0);
});

test('«Забыть»: о портах каскадов сказано, только если каскады пропадут', async ({ page }) => {
  await login(page);
  await forgettable(page);
  const ports = 'Следующий план может закрыть порты этих каскадов на выходе или открыть их всем';
  await page.goto('/servers/sub');
  await button(page, 'Забыть сервер').click();
  await expect(page.getByRole('dialog')).toContainText('перестанет за ним следить');
  await expect(page.getByRole('dialog')).not.toContainText(ports);
  await page.route('**/api/draft', async (route) => {
    const d = (await (await route.fetch()).json()) as Record<'topology' | 'applied', object>;
    const links = [{ id: 'one', kind: 'cascade', from: 'sub', to: 'main', outbound: 'vless', bridge_port: 10443, expected_exit_ip: '203.0.113.4' }];
    await route.fulfill({ json: { ...d, topology: { ...d.topology, links }, applied: { ...d.applied, links } } });
  });
  await page.reload();
  await button(page, 'Забыть сервер').click();
  await expect(page.getByRole('dialog')).toContainText('Пропадут каскады');
  await expect(page.getByRole('dialog')).toContainText(ports);
});

test('файрвол: пустой список SSH назван ошибкой у поля; после сбоя чтения прежние правила устарели', async ({ page }) => {
  await login(page);
  let down = false;
  await page.route('**/api/firewall?**', (route) => (down ? route.fulfill({ status: 502, json: { error: 'x', message: 'Komodo не ответил' } }) : route.fulfill({ json: { servers: [firewallOf('main', true)] } })));
  await page.route('**/api/firewall/check', (route) => { down = true; return route.fulfill({ status: 502, json: { error: 'x', message: 'Komodo не ответил' } }); });
  await page.goto('/servers/main');
  const fw = card(page, 'Файрвол');
  await expect(fw.locator('[data-kind=ok]').first()).toBeVisible();
  await fw.getByRole('checkbox', { name: 'Под управлением Orbit' }).check();
  await fw.getByRole('radio', { name: 'С любого адреса' }).check();
  await fw.getByRole('radio', { name: 'С указанных адресов' }).check();
  await expect(fw.getByText('Не указано, откуда разрешён SSH')).toHaveCount(1);
  await button(page, 'Отменить').click();
  await button(page, 'Отменить изменения').click();
  await fw.getByRole('button', { name: 'Проверить снаружи' }).click();
  await expect(fw.getByText('Komodo не ответил')).toBeVisible();
  await expect(fw.getByText('устарело').first()).toBeVisible();
  await expect(fw.locator('[data-kind=ok]')).toHaveCount(0);
});

test('события сервера не перечитываются с каждым опросом; имя на плитке видно целиком', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 768 });
  await login(page);
  let reads = 0;
  let polls = 0;
  await page.route('**/api/incidents?state=closed**', (route) => { reads++; return route.continue(); });
  await page.route('**/api/incidents?state=open', (route) => { polls++; return route.continue(); });
  await page.route('**/api/draft', async (route) => {
    const d = (await (await route.fetch()).json()) as { topology: { servers: object[] } };
    d.topology.servers.push({ id: 'node-de', roles: [] });
    await route.fulfill({ json: d });
  });
  await page.route('**/api/servers', (route) => route.fulfill({ json: serverList('main', 'sub', 'node-de') }));
  await page.clock.install();
  await page.goto('/servers/main');
  const tile = page.getByRole('navigation', { name: 'Серверы', exact: true }).getByRole('link', { name: /^node-de/ });
  await expect(tile).toContainText('ещё не применено');
  expect(await tile.locator('strong').evaluate((x) => x.scrollWidth <= x.clientWidth)).toBe(true);
  await expect.poll(() => reads).toBeGreaterThan(0);
  await expect.poll(() => polls).toBeGreaterThan(0);
  // чтения при открытии идут не разом: ждём, пока их число перестанет расти
  await page.waitForLoadState('networkidle');
  const [was, polled] = [reads, polls];
  await page.clock.runFor(31_000);
  await expect.poll(() => polls).toBeGreaterThan(polled);
  await page.clock.runFor(31_000);
  await expect.poll(() => polls).toBeGreaterThan(polled + 1);
  expect(reads).toBe(was);
});

test('ненастроенный сервер убирается сразу, настроенный планом; открывается другой сервер', async ({ page }) => {
  await login(page);
  await page.goto('/servers/d');
  await removeButton(page).click();
  await typeName(page, 'd', 'Убрать сервер');
  await expect(page.getByText('Сервер d убран')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('d');
  await expect(strip(page).getByRole('link', { name: /^d / })).toHaveCount(0);

  await page.goto('/servers/sub');
  await removeButton(page).click();
  await typeName(page, 'sub', 'Перейти к плану');
  await planWindow(page).getByRole('button', { name: 'Применить', exact: true }).click();
  const done = planWindow(page).getByText('Применено успешно');
  await expect(confirm(page).or(done)).toBeVisible();
  if (await confirm(page).isVisible()) await confirm(page).click();
  await expect(done).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('sub');
  await expect(strip(page).getByRole('link', { name: /^sub/ })).toHaveCount(0);
});

test('общие параметры на своих экранах: каждая правка видна в полосе', async ({ page }) => {
  // у фикстур нет источников версий, а галочки показываются только обновляемым модулям
  await page.route('**/api/modules', async (route) => {
    const list = (await (await route.fetch()).json()) as { id: string; updatable: boolean }[];
    await route.fulfill({ json: list.map((m) => (m.id === 'test-panel' ? { ...m, updatable: true } : m)) });
  });
  await login(page);
  // полоса называет отдельные правки только поверх применённого: при запуске этого теста отдельно сначала применяется черновик
  if (!((await (await page.request.get('/api/draft')).json()) as { applied: unknown }).applied) {
    await button(page, REVIEW).click();
    await planWindow(page).getByRole('button', { name: 'Применить', exact: true }).click();
    await expect(planWindow(page).getByText('Применено успешно')).toBeVisible();
    await page.keyboard.press('Escape');
  }
  const changed = async (line: string) => {
    await expect(bar(page)).toContainText(line);
    await button(page, 'Отменить').click();
    await button(page, 'Отменить изменения').click();
    await expect(bar(page).filter({ hasText: line })).toHaveCount(0);
  };

  await menu(page, 'Настройки').click();
  await page.locator('#certificates').getByLabel('Почта для сертификатов').fill('admin@example.com');
  await changed('Включено: ingress-test');
  await page.locator('#access').getByLabel('Адреса администратора').fill('192.0.2.44');
  await changed('Изменены адреса администратора');

  await menu(page, 'Обновления').click();
  const others = page.getByRole('group', { name: 'test-panel' });
  await others.getByRole('checkbox', { name: 'Автообновление' }).check();
  await changed('Изменены общие параметры: test-panel');
  await others.getByRole('checkbox', { name: 'Разрешить latest' }).check();
  await changed('Изменены общие параметры: test-panel');

  await menu(page, 'Бэкапы').click();
  const enable = page.getByRole('checkbox', { name: 'Делать бэкапы' });
  await enable.check();
  await expect(bar(page)).toContainText('Включено: Бэкапы (тест)');
  await enable.click();
  const question = page.getByRole('dialog', { name: 'Выключить бэкапы?' });
  await expect(question).toContainText('нужна копия перед обновлением');
  await question.getByRole('button', { name: 'Оставить' }).click();
  await expect(enable).toBeChecked();
  await enable.click();
  await question.getByRole('button', { name: 'Выключить бэкапы' }).click();
  await expect(enable).not.toBeChecked();
  await expect(bar(page).filter({ hasText: 'Включено: Бэкапы (тест)' })).toHaveCount(0);

  await openMain(page);
  await expect(page.getByRole('checkbox', { name: 'Автообновление' })).toHaveCount(0);
  await expect(page.getByLabel('Адреса администратора')).toHaveCount(0);
});

test('обновления и бэкапы: названия из манифестов, модуль без версий скрыт, выключение копий не теряет правки', async ({ page }) => {
  await page.route('**/api/modules', async (route) => {
    const list = (await (await route.fetch()).json()) as { id: string; title: string; updatable?: boolean; roles: { name: string; title: string }[] }[];
    for (const m of list.filter((x) => x.id === 'test-panel')) { m.title = 'Тестовая панель'; m.updatable = true; m.roles[0].title = 'Панель (тест)'; }
    for (const m of list.filter((x) => x.id === 'test-backup')) m.updatable = true;
    await route.fulfill({ json: list });
  });
  const image = { adopted: [], image: 'example/panel', role: 'test-panel', current_tag: '1', current_digest: null, pin_id: 1, available_tag: null, available_digest: null, verified: false, checked_at: null, error: null, status: 'unknown' };
  await page.route('**/api/updates', (route) => route.fulfill({ json: { window_default: 30, modules: [{ module: 'test-panel', auto_update: false, allow_latest: false, updating: false, auto_refusal: null, last_update: null, pending: [], roles: [{ role: 'test-panel', migrates_on_start: false, auto_update_risk: false, images: [image] }] }] } }));
  await page.route('**/api/backups/warnings', (route) => route.fulfill({ json: { warnings: [{ code: 'no_telegram', message: 'Telegram не настроен' }] } }));
  await login(page);
  await menu(page, 'Обновления').click();
  await expect(page.getByRole('heading', { name: 'Тестовая панель', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Панель (тест)', exact: true })).toBeVisible();
  await expect(page.getByRole('main')).not.toContainText('Модуль test-panel');
  await expect(page.getByRole('group', { name: 'test-sub' })).toHaveCount(0);

  await menu(page, 'Бэкапы').click();
  await expect(page.getByRole('link', { name: 'К настройкам Telegram' })).toHaveAttribute('href', '/settings#telegram');
  const enable = page.getByRole('checkbox', { name: 'Делать бэкапы' });
  await enable.check();
  await menu(page, 'Обновления').click();
  const auto = page.getByRole('group', { name: 'Бэкапы (тест)' }).getByRole('checkbox', { name: 'Автообновление' });
  await auto.check();
  await menu(page, 'Бэкапы').click();
  await enable.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Выключить бэкапы' }).click();
  await enable.check();
  await menu(page, 'Обновления').click();
  await expect(auto).toBeChecked();
});

const wizard = (page: Page) => page.getByRole('dialog', { name: /^(Добавить сервер|Что поставить на )/ });
const nothingFound = { projects: [], static_installs: [], published: [], ingress: { listeners: [], sites: [] }, firewall: { state: null, error: null } };
/** Мастер на своём черновике: применённое без чужих правок. discover: что нашлось на новом сервере. */
async function openWizard(page: Page, name: string, found: object = nothingFound) {
  await login(page);
  const d = (await (await page.request.get('/api/draft')).json()) as { topology: object; applied: { servers: { roles: string[] }[] } | null };
  const clean = (d.applied ?? d.topology) as { servers: { roles: string[] }[] };
  // набор мог поставить соседний сценарий: домены у него одни на всех
  clean.servers = clean.servers.filter((s) => !s.roles.some((r) => r.startsWith('pack-')));
  expect((await page.request.put('/api/draft', { data: clean })).ok()).toBe(true);
  await page.route('**/api/adoption/discover', (route) => route.fulfill({ json: { servers: [{ server: name, ...found }] } }));
  await page.route('**/api/domain/check', (route) => route.fulfill({ json: { state: 'ok', found: ['203.0.113.12'] } }));
  await page.goto('/servers/main');
  await button(page, 'Добавить сервер').click();
  await wizard(page).getByLabel('Имя сервера').fill(name);
  await button(page, 'Получить команду').click();
  return { restore: async () => { expect((await page.request.put('/api/draft', { data: clean })).ok()).toBe(true); } };
}
const preset = (page: Page, name: string) => wizard(page).getByRole('button', { name: new RegExp(`^${name}`) });

test('мастер: команда, переход сам, набор, домены, файрвол выключен, план и применение', async ({ page }) => {
  await openWizard(page, 'wiz-full');
  await expect(wizard(page)).toContainText('--connect-as');
  await expect(wizard(page).getByText('Жду подключения сервера wiz-full')).toBeVisible();
  await expect(wizard(page).getByRole('listitem').filter({ hasText: 'Подключить' })).toHaveAttribute('aria-current', 'step');
  // дальше открывается само, фокус остаётся в окне
  await expect(page.getByRole('dialog', { name: 'Что поставить на wiz-full' })).toBeVisible({ timeout: 12_000 });
  await expect(wizard(page).getByLabel('IP-адрес сервера')).toHaveValue('203.0.113.12');
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[role=dialog]'))).toBe(true);
  await expect(preset(page, 'Нода')).toBeDisabled();
  // недоступный набор после доступных
  await expect(wizard(page).getByRole('list', { name: 'Что поставить' }).getByRole('listitem').last()).toContainText('Нода');
  await expect(preset(page, 'Нода')).toContainText('Сначала добавьте «Панель (набор)»');
  await expect(button(page, 'Дальше')).toBeDisabled();

  await preset(page, 'Панель и страница подписки').click();
  await expect(preset(page, 'Панель и страница подписки')).toHaveAttribute('aria-pressed', 'true');
  // галочки не повторяют плитку: дополнить набор можно в «Выбрать самому», выбранное там остаётся
  await expect(wizard(page).getByRole('checkbox')).toHaveCount(0);
  await preset(page, 'Выбрать самому').click();
  await expect(wizard(page).getByRole('checkbox', { name: 'Панель (набор)' })).toBeChecked();
  await expect(wizard(page).getByRole('checkbox', { name: 'Страница подписки (набор)' })).toBeChecked();
  await preset(page, 'Панель и страница подписки').click();
  await expect(wizard(page)).toContainText('Изменить состав можно через «Выбрать самому»');
  await expect(wizard(page)).toContainText('Добавит «Веб-сервер nginx»');
  await expect(button(page, 'Дальше')).toBeDisabled();
  await expect(wizard(page)).toContainText('Осталось заполнить: домен «Панель (набор)»');
  const domain = (role: string) => wizard(page).getByRole('group', { name: role }).getByLabel('Домен');
  await domain('Панель (набор)').fill('wiz-panel.example.com');
  await domain('Страница подписки (набор)').fill('wiz-sub.example.com');
  await domain('Страница подписки (набор)').blur();
  await expect(wizard(page).getByText('Указывает на этот сервер').first()).toBeVisible();

  const firewall = wizard(page).getByRole('switch', { name: 'Включить файрвол' });
  await expect(firewall).not.toBeChecked();
  await expect(wizard(page).getByRole('radiogroup')).toHaveCount(0);
  await firewall.click();
  await expect(wizard(page).getByRole('radiogroup', { name: 'Откуда разрешён SSH' }).getByRole('radio', { name: 'С указанных адресов' })).toBeChecked();
  await expect(wizard(page)).toContainText('198.51.100.7');
  await firewall.click();
  await expect(wizard(page).getByRole('radiogroup')).toHaveCount(0);

  await button(page, 'Дальше').click();
  await expect(wizard(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/plan$/);
  const plan = planWindow(page);
  await expect(plan).toContainText('wiz-full');
  await plan.getByRole('button', { name: 'Применить', exact: true }).click();
  const done = plan.getByText('Применено успешно');
  await expect(confirm(page).or(done)).toBeVisible();
  if (await confirm(page).isVisible()) await confirm(page).click();
  await expect(done).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/servers\/wiz-full$/);
  await expect(card(page, 'Панель (набор)').getByLabel('Домен')).toHaveValue('wiz-panel.example.com');
  await expect(card(page, 'Файрвол').getByRole('checkbox', { name: 'Под управлением Orbit' })).not.toBeChecked();
});

test('мастер закрыли на первом шаге: сервер в списке «не настроен», выбор сервисов на его странице', async ({ page }) => {
  await openWizard(page, 'wiz-closed');
  await expect(wizard(page).getByText('Жду подключения')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(wizard(page)).toHaveCount(0);
  await expect(button(page, 'Добавить сервер')).toBeFocused();
  const tile = strip(page).getByRole('link', { name: /^wiz-closed/ });
  await expect(tile).toContainText('не настроен', { timeout: 12_000 });
  await tile.click();
  await expect(page.getByRole('heading', { name: 'Что поставить на этот сервер' })).toBeVisible();
  await expect(bar(page).filter({ hasText: 'wiz-closed' })).toHaveCount(0);
});

test('мастер закрыли на втором шаге: вопрос только о введённом, черновик не изменён', async ({ page }) => {
  await openWizard(page, 'wiz-later');
  await expect(preset(page, 'Панель и страница подписки')).toBeEnabled({ timeout: 12_000 });
  await preset(page, 'Панель и страница подписки').click();
  await wizard(page).getByLabel('Домен').first().fill('typed.example.com');
  await button(page, 'Настроить позже').click();
  await button(page, 'Остаться').click();
  await expect(wizard(page).getByLabel('Домен').first()).toHaveValue('typed.example.com');
  await button(page, 'Настроить позже').click();
  await button(page, 'Уйти без сохранения').click();
  await expect(page).toHaveURL(/\/servers\/wiz-later$/);
  await expect(page.getByRole('heading', { name: 'Что поставить на этот сервер' })).toBeVisible();
  await expect(bar(page).filter({ hasText: 'wiz-later' })).toHaveCount(0);
});

test('мастер: закрыт, пока проверяется имя: сам не открывается и ключ не создаёт', async ({ page }) => {
  await openWizard(page, 'wiz-gone');
  await page.keyboard.press('Escape');
  await expect(wizard(page)).toHaveCount(0);
  let created = 0;
  let read = () => {};
  const held = new Promise<void>((r) => { read = r; });
  await page.route('**/api/servers', async (route) => {
    if (route.request().method() === 'POST') created++;
    else await held;
    await route.continue();
  });
  await button(page, 'Добавить сервер').click();
  await wizard(page).getByLabel('Имя сервера').fill('wiz-gone-2');
  await button(page, 'Получить команду').click();
  await page.keyboard.press('Escape');
  await expect(wizard(page)).toHaveCount(0);
  const answer = page.waitForResponse('**/api/servers');
  read();
  await answer;
  await page.waitForTimeout(500);
  await expect(wizard(page)).toHaveCount(0);
  expect(created).toBe(0);
});

test('мастер: чужая неприменённая правка остаётся в черновике и в плане', async ({ page }) => {
  const draft = await openWizard(page, 'wiz-other');
  await page.keyboard.press('Escape');
  await card(page, 'test-panel').getByLabel('Домен').fill('foreign.example.com');
  await expect(bar(page)).toBeVisible();
  await button(page, 'Добавить сервер').click();
  await wizard(page).getByLabel('Имя сервера').fill('wiz-other-2');
  await button(page, 'Получить команду').click();
  await expect(preset(page, 'Выбрать самому')).toBeVisible({ timeout: 12_000 });
  await preset(page, 'Выбрать самому').click();
  await wizard(page).getByRole('checkbox', { name: 'test-node' }).check();
  await button(page, 'Дальше').click();
  await expect(planWindow(page)).toContainText('wiz-other-2');
  await expect(planWindow(page).getByText('foreign.example.com').first()).toBeAttached();
  await draft.restore();
});

test('мастер: истёкшая команда предлагает новую, подключённое имя занято', async ({ page }) => {
  let expired = true;
  await page.route('**/api/servers', (route) => (route.request().method() === 'POST'
    ? route.fulfill({ json: { command: expired ? 'old-command' : 'new-command', expiresAt: Date.now() + (expired ? -1000 : 1_800_000) } }) : route.continue()));
  await openWizard(page, 'main');
  await expect(wizard(page).getByRole('alert')).toContainText('Сервер main уже подключён');
  await wizard(page).getByLabel('Имя сервера').fill('wiz-expired');
  await button(page, 'Получить команду').click();
  await expect(wizard(page).getByRole('alert')).toContainText('Срок команды вышел');
  await expect(wizard(page)).not.toContainText('old-command');
  expired = false;
  await button(page, 'Получить новую').click();
  await expect(wizard(page)).toContainText('new-command');
  await expect(wizard(page).getByText('Срок команды вышел')).toHaveCount(0);
});

test('мастер: частный адрес только подсказка; без источника SSH файрвол дальше не пускает', async ({ page }) => {
  await page.route('**/api/servers/wiz-nat/address', (route) => route.fulfill({ json: { address: '10.0.0.5', public: false } }));
  const draft = await openWizard(page, 'wiz-nat');
  const address = wizard(page).getByLabel('IP-адрес сервера');
  await expect(address).toHaveValue('', { timeout: 12_000 });
  await expect(wizard(page)).toContainText('На сервере только частный адрес 10.0.0.5. Введите публичный.');
  await address.fill('203.0.113.77');
  await preset(page, 'Выбрать самому').click();
  await wizard(page).getByRole('checkbox', { name: 'test-node' }).check();
  await expect(button(page, 'Дальше')).toBeEnabled();
  await wizard(page).getByRole('switch', { name: 'Включить файрвол' }).click();
  await wizard(page).getByRole('radio', { name: 'С любого адреса' }).check();
  await expect(wizard(page)).toContainText('SSH открыт для всех');
  await wizard(page).getByRole('radio', { name: 'С указанных адресов' }).check();
  await expect(wizard(page)).toContainText('Не указано, откуда разрешён SSH');
  await expect(button(page, 'Дальше')).toBeDisabled();
  await wizard(page).getByLabel(/^Адреса/).fill('198.51.100.20');
  await button(page, 'Дальше').click();
  await expect(planWindow(page)).toContainText('wiz-nat');
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('IP-адрес сервера')).toHaveValue('203.0.113.77');
  await expect(card(page, 'Файрвол').getByLabel(/^Адреса/)).toHaveValue('198.51.100.20');
  await draft.restore();
});

test('мастер: найденная установка предложена первой и открывает принятие без второго чтения', async ({ page }) => {
  const entry = { project: 'legacy', run_directory: '/opt/legacy', files: ['docker-compose.yml'], level: 'observe', roles: { 'test-node': { service: 'node', containers: ['legacy-node'] } } };
  await openWizard(page, 'wiz-found', { ...nothingFound, projects: [{ project: 'legacy', run_directory: '/opt/legacy', status: 'recognized', reasons: [], containers: ['legacy-node'], roles: [{ role: 'test-node', version: '1.0', differences: [] }], state: 'new', entry, refusal: null, domains: {} }] });
  let reads = 0;
  page.on('request', (r) => { if (r.url().endsWith('/api/adoption/discover')) reads++; });
  const offer = wizard(page).getByRole('status').filter({ hasText: 'На сервере уже есть установки' });
  await expect(offer).toContainText('legacy', { timeout: 12_000 });
  const before = reads;
  await offer.getByRole('button', { name: 'Перейти к принятию' }).click();
  await expect(wizard(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/servers\/wiz-found$/);
  await expect(page.getByRole('checkbox', { name: 'Принять legacy' })).toBeVisible();
  expect(reads).toBe(before);
});

/** Список серверов и выдача команды под управлением сценария. */
async function serversOf(page: Page, list: Record<string, string>) {
  const now = { list, broken: false, expiresIn: 1_800_000, hold: null as Promise<void> | null, gets: 0, posts: [] as string[] };
  await page.route('**/api/servers', async (route) => {
    if (route.request().method() === 'POST') {
      const { name } = route.request().postDataJSON() as { name: string };
      now.posts.push(name);
      return route.fulfill({ json: { command: `команда-${now.posts.length}-${name}`, expiresAt: Date.now() + now.expiresIn } });
    }
    now.gets++;
    if (now.hold) await now.hold;
    return now.broken ? route.fulfill({ status: 502, json: { message: 'Komodo не ответил' } }) : route.fulfill({ json: Object.entries(now.list).map(([name, status]) => ({ id: `id-${name}`, name, status, version: '2.4.0', err: null })) });
  });
  return now;
}
const reconnect = (page: Page, name: string) => page.getByRole('dialog', { name: `Сервер ${name} уже есть. Подключить его заново?` });

for (const status of ['offline', 'disabled', 'unknown']) test(`мастер: имя сервера не в сети (${status}): вопрос, после подключения открыта его страница`, async ({ page }) => {
  const now = await serversOf(page, { main: 'online', old: status });
  await openWizard(page, 'old');
  await reconnect(page, 'old').getByRole('button', { name: 'Отмена' }).click();
  expect(now.posts).toEqual([]);
  await button(page, 'Получить команду').click();
  await reconnect(page, 'old').getByRole('button', { name: 'Подключить заново' }).click();
  await expect(wizard(page)).toContainText('команда-1-old');
  now.list.old = 'online';
  await expect(page).toHaveURL(/\/servers\/old$/, { timeout: 12_000 });
  await expect(wizard(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('old');
});

test('мастер закрыт, пока открыт вопрос о прежнем сервере: согласие ключ не создаёт', async ({ page }) => {
  const now = await serversOf(page, { main: 'online', old: 'offline' });
  await openWizard(page, 'old');
  await reconnect(page, 'old').getByRole('button', { name: 'Отмена' }).click();
  // Esc сразу после ответа ещё относится к вопросу
  await expect(async () => { await page.keyboard.press('Escape'); await expect(wizard(page)).toHaveCount(0, { timeout: 200 }); }).toPass();
  // переходы внутри консоли: «назад» не перезагружает страницу и не закрывает вопрос
  await menu(page, 'Обзор').click();
  await menu(page, 'Серверы').click();
  await button(page, 'Добавить сервер').click();
  await wizard(page).getByLabel('Имя сервера').fill('old');
  await button(page, 'Получить команду').click();
  await expect(reconnect(page, 'old')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/$/);
  await expect(wizard(page)).toHaveCount(0);
  await reconnect(page, 'old').getByRole('button', { name: 'Подключить заново' }).click();
  await page.waitForTimeout(500);
  expect(now.posts).toEqual([]);
});

test('мастер: имя есть только в применённом: тоже вопрос', async ({ page }) => {
  const now = await serversOf(page, { main: 'online' });
  await page.route('**/api/draft', async (route) => {
    const d = (await (await route.fetch()).json()) as { topology: { servers: object[] } };
    await route.fulfill({ json: { ...d, applied: { ...d.topology, servers: [...d.topology.servers, { id: 'ghost', roles: ['test-node'] }] } } });
  });
  await openWizard(page, 'ghost');
  await expect(reconnect(page, 'ghost')).toBeVisible();
  expect(now.posts).toEqual([]);
});

test('мастер: список серверов не прочитан: команды нет, есть повтор; у сервера в сети ссылка на его страницу', async ({ page }) => {
  const now = await serversOf(page, { main: 'online', live: 'online' });
  now.broken = true;
  await openWizard(page, 'live');
  const alert = wizard(page).getByRole('alert');
  await expect(alert).toContainText('Не удалось проверить, свободно ли имя');
  expect(now.posts).toEqual([]);
  now.broken = false;
  await alert.getByRole('button', { name: 'Повторить' }).click();
  await expect(alert).toContainText('Сервер live уже подключён');
  expect(now.posts).toEqual([]);
  await alert.getByRole('link', { name: 'Открыть сервер' }).click();
  await expect(wizard(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/servers\/live$/);
});

for (const [width, height] of [[1920, 869], [1366, 768]]) test(`мастер: включённый файрвол виден целиком на ${width}×${height}`, async ({ page }) => {
  await page.setViewportSize({ width, height });
  await openWizard(page, `wiz-view-${width}`);
  await expect(preset(page, 'Панель и страница подписки')).toBeEnabled({ timeout: 12_000 });
  await preset(page, 'Панель и страница подписки').click();
  await wizard(page).getByRole('switch', { name: 'Включить файрвол' }).click();
  const foot = await wizard(page).getByRole('contentinfo').or(wizard(page).locator('footer')).boundingBox();
  for (const part of [wizard(page).getByRole('radiogroup', { name: 'Откуда разрешён SSH' }), wizard(page).getByLabel(/^Адреса/)]) {
    await expect(part).toBeInViewport({ ratio: 1 });
    // закреплённый низ окна не накрывает
    await expect.poll(async () => { const b = await part.boundingBox(); return b!.y + b!.height; }).toBeLessThanOrEqual(foot!.y);
  }
});

test('мастер: Enter второй команды не просит, фокус на «Копировать команду»; имя истёкшей можно исправить', async ({ page }) => {
  const now = await serversOf(page, { main: 'online' });
  await openWizard(page, 'wiz-tpyo');
  await expect(button(page, 'Копировать команду')).toBeFocused();
  await wizard(page).getByLabel('Имя сервера').press('Enter');
  await page.waitForTimeout(300);
  expect(now.posts).toEqual(['wiz-tpyo']);
  await expect(wizard(page)).toContainText('команда-1-wiz-tpyo');

  await page.keyboard.press('Escape');
  now.expiresIn = 300;
  await button(page, 'Добавить сервер').click();
  await wizard(page).getByLabel('Имя сервера').fill('wiz-tpyo');
  await button(page, 'Получить команду').click();
  await expect(button(page, 'Получить новую')).toBeVisible();
  now.expiresIn = 1_800_000;
  await wizard(page).getByLabel('Имя сервера').fill('Имя!');
  await button(page, 'Получить новую').click();
  await page.waitForTimeout(300);
  expect(now.posts).toHaveLength(2);
  await wizard(page).getByLabel('Имя сервера').fill('wiz-typo');
  await button(page, 'Получить новую').click();
  await expect(wizard(page)).toContainText('команда-3-wiz-typo');
  await expect(button(page, 'Копировать команду')).toBeFocused();
});

test('мастер: форма под ним не сохранена: закрытие не спрашивает, уход спрашивает один раз, «Остаться» оставляет мастер', async ({ page }) => {
  const now = await serversOf(page, { main: 'online' });
  await page.route('**/api/adoption', (route) => route.fulfill({ json: { applied: null, secrets: [], servers: {} } }));
  await page.route('**/api/adoption/drift', (route) => route.fulfill({ json: { servers: [] } }));
  await page.route('**/api/adoption/env/**', (route) => route.fulfill({ json: { refusal: null, params: [{ name: 'LANG', title: 'Язык', value: 'ru', set: true, stale: false }] } }));
  await page.route('**/api/draft', async (route) => {
    const d = (await (await route.fetch()).json()) as { topology: { servers: { id: string }[] } };
    const adopted = [{ project: 'legacy', run_directory: '/opt/legacy', files: [], level: 'manage', roles: { 'test-node': { service: 'n', containers: ['n'] } } }];
    const t = { ...d.topology, servers: d.topology.servers.map((s) => (s.id === 'main' ? { ...s, adopted } : s)) };
    await route.fulfill({ json: { ...d, topology: t, applied: t } });
  });
  await openWizard(page, 'wiz-form');
  await page.keyboard.press('Escape');
  await button(page, 'Параметры').click();
  await page.getByLabel('Язык').fill('en');
  const leave = page.getByRole('dialog', { name: 'Уйти с экрана без сохранения?' });

  await button(page, 'Добавить сервер').click();
  await page.keyboard.press('Escape');
  await expect(wizard(page)).toHaveCount(0);
  await expect(leave).toHaveCount(0);
  await expect(page.getByLabel('Язык')).toHaveValue('en');

  await button(page, 'Добавить сервер').click();
  await wizard(page).getByLabel('Имя сервера').fill('wiz-form');
  await button(page, 'Получить команду').click();
  now.list['wiz-form'] = 'online';
  await expect(preset(page, 'Выбрать самому')).toBeVisible({ timeout: 12_000 });
  await preset(page, 'Выбрать самому').click();
  await wizard(page).getByRole('checkbox', { name: 'test-node' }).check();
  await button(page, 'Дальше').click();
  await leave.getByRole('button', { name: 'Остаться' }).click();
  await expect(wizard(page).getByRole('checkbox', { name: 'test-node' })).toBeChecked();
  await expect(page).toHaveURL(/\/servers\/main$/);
  await expect(bar(page).filter({ hasText: 'wiz-form' })).toHaveCount(0);
  await button(page, 'Настроить позже').click();
  await leave.getByRole('button', { name: 'Уйти без сохранения' }).click();
  await expect(page).toHaveURL(/\/servers\/wiz-form$/);
  await expect(leave).toHaveCount(0);
  await expect(wizard(page)).toHaveCount(0);
  await expect(planWindow(page)).toHaveCount(0);
});

test('мастер: частый опрос только после выдачи команды и не поверх прежнего запроса', async ({ page }) => {
  const now = await serversOf(page, { main: 'online' });
  await page.clock.install();
  await openWizard(page, 'main');
  await expect(wizard(page).getByRole('alert')).toBeVisible();
  let before = now.gets;
  await page.clock.runFor(9000);
  await page.waitForTimeout(200);
  expect(now.gets - before).toBeLessThanOrEqual(1);
  await wizard(page).getByLabel('Имя сервера').fill('wiz-poll');
  await button(page, 'Получить команду').click();
  await expect(wizard(page)).toContainText('команда-1-wiz-poll');
  before = now.gets;
  const held = gate();
  now.hold = held.promise;
  await page.clock.runFor(12_500);
  await page.waitForTimeout(200);
  expect(now.gets - before).toBe(1);
  now.hold = null;
  held.resolve();
  await page.waitForTimeout(200);
  await page.clock.runFor(3100);
  await expect.poll(() => now.gets - before).toBe(2);
});

test('мастер: файрвол, уже включённый в черновике, показан включённым и выключается', async ({ page }) => {
  await page.route('**/api/draft', async (route) => {
    const d = (await (await route.fetch()).json()) as { topology: { firewall: object } };
    await route.fulfill({ json: { ...d, topology: { ...d.topology, firewall: { ...d.topology.firewall, per_server: { 'wiz-fw': { manage: true } } } } } });
  });
  await openWizard(page, 'wiz-fw');
  const firewall = wizard(page).getByRole('switch', { name: 'Включить файрвол' });
  await expect(firewall).toBeChecked({ timeout: 12_000 });
  await expect(wizard(page).getByRole('radiogroup', { name: 'Откуда разрешён SSH' })).toBeVisible();
  await firewall.click();
  await expect(firewall).not.toBeChecked();
  await expect(wizard(page).getByRole('radiogroup')).toHaveCount(0);
});

test('домен Orbit с ошибкой можно исправить, без ошибки он только показан', async ({ page }) => {
  let path = 'modules.zz';
  await page.route('**/api/draft', async (route) => {
    const d = (await (await route.fetch()).json()) as object;
    await route.fulfill({ json: { ...d, issues: [{ severity: 'error', code: 'R6', path, message: 'Домен установки изменён.', hint: 'Верните прежний домен.' }] } });
  });
  await login(page);
  await page.goto('/servers/main');
  const orbit = card(page, 'Контроллер Orbit');
  // чужая ошибка поле не открывает
  await expect(orbit).toContainText('Заданы при установке, здесь не меняются.');
  await expect(orbit.getByRole('textbox')).toHaveCount(0);
  path = 'domains.controller';
  await page.reload();
  // домен виден один раз: в поле
  await expect(orbit.getByText('Домен Orbit', { exact: true })).toHaveCount(1);
  await orbit.getByRole('textbox', { name: 'Домен Orbit' }).fill('orbit2.example.com');
  await expect(orbit).toContainText('Домен установки изменён.');
  await expect(bar(page)).toBeVisible();
});

const cascade = (p: object = {}) => ({ id: 'one', kind: 'cascade', from: 'main', to: 'sub', outbound: 'vless', bridge_port: 10443, expected_exit_ip: '203.0.113.5', ...p });
const foundLink = (p: object = {}) => ({ from: 'main', to: 'sub', address: '203.0.113.5', outbound: 'vless', bridge_port: 10443, service_user: 'cascade-sub', exact: true, ...p });
/** Экран «Каскады»: серверы main и sub с адресами, каскады links; панель отвечает тем, что отдаёт found. */
async function showCascades(page: Page, links: object[], found: () => { status?: number; json: object } | Promise<{ status?: number; json: object }>, path = '/cascades') {
  await login(page);
  const server = (id: string, address: string) => ({ id, address, roles: [] });
  await showLoad(page, () => [], undefined, { servers: [server('main', '203.0.113.4'), server('sub', '203.0.113.5'), server('far', 'far.example.com')], links });
  const asked = { found: 0, saved: 0 };
  page.on('request', (r) => { if (r.url().includes('/api/draft') && r.method() === 'PUT') asked.saved++; });
  await page.route('**/api/links/found', async (route) => { asked.found++; await route.fulfill(await found()); });
  await page.route('**/api/links/service-user-options', (route) => route.fulfill({ json: { service_user: [{ const: 'cascade-sub' }] } }));
  await page.goto(path);
  return asked;
}
const cascadeWindow = (page: Page, name: string | RegExp = 'Добавить каскад') => page.getByRole('dialog', { name });

test('каскады: поиск с видимым ходом, отказ панели с повтором, «Следить» кладёт находку в черновик', async ({ page }) => {
  const held = gate();
  let broken = true;
  const asked = await showCascades(page, [], async () => {
    await held.promise;
    return broken ? { status: 502, json: { error: 'hook_failed', message: 'Каскады не прочитаны: панель не ответила.' } } : { json: { links: [foundLink()] } };
  });
  await expect(card(page, 'Что такое каскад')).toContainText('Интернет');
  await expect(card(page, '1. Профиль сервера выхода')).toBeVisible();
  expect(asked.found).toBe(0);
  await button(page, 'Добавить каскад').click();
  await expect(cascadeWindow(page)).toContainText('Читаю профили нод в панели');
  await expect(cascadeWindow(page)).toContainText(/идёт \d+ с/);
  held.resolve();
  await expect(cascadeWindow(page).getByRole('alert')).toContainText('панель не ответила');
  await expect(cascadeWindow(page)).not.toContainText('не нашлось');
  broken = false;
  await cascadeWindow(page).getByRole('button', { name: 'Повторить' }).click();
  await expect(cascadeWindow(page)).toContainText('main › sub');
  await expect(cascadeWindow(page)).toContainText('пользователь cascade-sub');
  await expect(bar(page)).toHaveCount(0);
  await cascadeWindow(page).getByRole('button', { name: /^Следить/ }).click();
  await expect(cascadeWindow(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/cascades\/main-sub$/);
  await expect(bar(page)).toContainText('Добавлен каскад: main-sub');
  const data = card(page, 'Данные из панели');
  await expect(data).toContainText('203.0.113.5');
  await expect(data).toContainText('Совпадает с панелью');
  await expect(card(page, 'Проверки')).toContainText('Начнутся после применения');
  await expect(card(page, 'Путь трафика').getByText('проверим после применения')).toHaveCount(2);
});

test('каскады: прочитано не всё это не «каскадов нет»; полный пустой ответ показывает три шага', async ({ page }) => {
  let message: string | undefined = 'В панели не найдены ноды: main.';
  const asked = await showCascades(page, [], () => ({ json: { links: [], message } }));
  await button(page, 'Добавить каскад').click();
  await expect(cascadeWindow(page).getByRole('alert')).toContainText('В панели не найдены ноды: main.');
  await expect(cascadeWindow(page)).not.toContainText(/не нашлось|Новых каскадов в панели нет/);
  message = undefined;
  await cascadeWindow(page).getByRole('button', { name: 'Повторить' }).click();
  await expect(cascadeWindow(page)).toContainText('Каскадов в панели не нашлось');
  await expect(cascadeWindow(page).getByRole('listitem')).toHaveCount(3);
  await cascadeWindow(page).getByRole('button', { name: 'Готово, найти каскад' }).click();
  await expect.poll(() => asked.found).toBe(3);
});

test('каскады: домен вместо адреса: выход выбирает человек, входа в списке нет, без IP следить нельзя', async ({ page }) => {
  await showCascades(page, [cascade({ id: 'old', service_user: 'cascade-sub' })], () => ({ json: { links: [foundLink(), foundLink({ to: null, exact: false, address: 'exit.example.com', bridge_port: 8443, service_user: undefined })] } }));
  await button(page, 'Добавить каскад').click();
  await expect(cascadeWindow(page)).toContainText('Уже следите');
  const follow = cascadeWindow(page).getByRole('button', { name: /^Следить/ });
  await expect(follow).toHaveCount(1);
  await expect(follow).toBeDisabled();
  const exit = cascadeWindow(page).getByRole('combobox', { name: 'Проверьте сервер выхода' });
  await exit.click();
  await expect(page.getByRole('option')).toHaveText(['sub', 'far']);
  await page.getByRole('option', { name: 'far' }).click();
  await expect(follow).toBeDisabled();
  await cascadeWindow(page).getByLabel('Выходной IP').fill('198.51.100.9');
  await expect(follow).toBeEnabled();
  await exit.click();
  await page.getByRole('option', { name: 'sub' }).click();
  await expect(cascadeWindow(page).getByLabel('Выходной IP')).toHaveCount(0);
  await follow.click();
  await expect(page).toHaveURL(/\/cascades\/main-sub$/);
  await expect(card(page, 'Данные из панели')).toContainText('8443');
  await expect(card(page, 'Данные из панели')).toContainText('exit.example.com');
  await expect(card(page, 'Данные из панели')).not.toContainText('Совпадает с панелью');
});

test('каскады: «Прочитать заново» показывает расхождение и ничего не меняет без нажатия, пороги целы', async ({ page }) => {
  let reply: object = { links: [foundLink({ bridge_port: 8443 })] };
  const asked = await showCascades(page, [cascade({ service_user: 'cascade-sub', thresholds: { failure: 7 } })], () => ({ json: reply }));
  const data = card(page, 'Данные из панели');
  await data.getByRole('button', { name: 'Прочитать заново' }).click();
  await expect(data).toContainText('Порт на выходе: здесь 10443, в панели 8443');
  await expect(bar(page)).toHaveCount(0);
  await data.getByRole('button', { name: 'Взять из панели' }).click();
  await expect(data).toContainText('Совпадает с панелью');
  await expect(bar(page)).toContainText('Изменён каскад: one');
  await expect(page.getByLabel('О сбое, неудач подряд')).toHaveValue('7');
  expect(asked.saved).toBe(0);
  // неполное чтение пропажу не доказывает
  reply = { links: [], message: 'Прочитаны не все ноды.' };
  await data.getByRole('button', { name: 'Прочитать заново' }).click();
  await expect(data).toContainText('Прочитаны не все ноды.');
  await expect(data).not.toContainText('Каскад в панели не найден');
  reply = { links: [] };
  await data.getByRole('button', { name: 'Прочитать заново' }).click();
  await expect(data).toContainText('Каскад в панели не найден');
});

test('каскады: ссылка открывает нужный, итоги обычными словами, вопрос перед «Не следить»', async ({ page }) => {
  await page.route('**/api/monitoring/state', (route) => route.fulfill({ json: { checks: [], observed: [], links: [{ link: 'two', checks: [
    { kind: 'c1', check_id: 'cascade.two.c1', title: 'C1: TCP', points: [{ point: 'main', state: 'ok', message: '', at: null }] },
    { kind: 'c2', check_id: 'cascade.two.c2', title: 'C2: IP', points: [{ point: 'main', state: 'fail', message: 'вышел с другого адреса', at: null }] },
  ] }] } }));
  await page.route('**/api/incidents?state=closed**', (route) => route.fulfill({ json: [{ id: 7, object: 'link:two', state: 'closed', cause_check: '', title: 'C2: выходной IP', message: '', started_at: '2026-12-30T10:00:00Z', opened_at: '2026-12-30T10:00:00Z', closed_at: '2026-12-30T10:04:00Z', parent_id: null, reopen_count: 0 }] }));
  await showCascades(page, [cascade(), cascade({ id: 'two', from: 'far' })], () => ({ json: { links: [] } }), '/monitoring');
  await card(page, 'Сервисы и каскады').getByRole('link', { name: 'Каскад two' }).click();
  await expect(page).toHaveURL(/\/cascades\/two$/);
  await expect(menu(page, 'Каскады')).toHaveAttribute('aria-current', 'page');
  await expect(card(page, 'Путь трафика')).toContainText('far.example.com');
  const checks = card(page, 'Проверки');
  await expect(checks.getByRole('listitem').filter({ hasText: 'Вход достаёт до выхода' })).toContainText('работает');
  await expect(checks.getByRole('listitem').filter({ hasText: 'Трафик проходит' })).toContainText('сбой');
  await expect(page.locator('main')).not.toContainText(/C[123]\b/);
  await expect(card(page, 'Сбои').getByRole('link')).toHaveAttribute('href', '/incidents/7');
  const drop = button(page, 'Не следить за каскадом');
  await drop.click();
  const question = page.getByRole('dialog', { name: 'Не следить за каскадом two?' });
  await expect(question).toContainText('Если на сервере sub включён файрвол, уйдёт правило «порт 10443 только для входа»');
  await expect(question).toContainText('каскад может перестать работать');
  await expect(question).toContainText('откроется всем');
  await expect(question).toContainText('план');
  await question.getByRole('button', { name: 'Отмена' }).click();
  await expect(bar(page)).toHaveCount(0);
  await drop.click();
  await question.getByRole('button', { name: 'Не следить' }).click();
  await expect(bar(page)).toContainText('Убран каскад: two');
  await expect(page).toHaveURL(/\/cascades$/);
});

test('каскады: ввод вручную подставляет выходной IP, правка меняет только свой каскад', async ({ page }) => {
  await showCascades(page, [cascade()], () => ({ json: { links: [] } }));
  await button(page, 'Добавить каскад').click();
  await cascadeWindow(page).getByRole('button', { name: 'Ввести вручную' }).click();
  const form = cascadeWindow(page, 'Ввести вручную');
  await expect(form.getByLabel('Порт на выходе')).toHaveValue('');
  await form.getByRole('button', { name: 'Добавить' }).click();
  await expect(form).toContainText('Заполните это поле');
  await form.getByRole('combobox', { name: 'Вход' }).click();
  await page.getByRole('option', { name: 'main' }).click();
  await form.getByRole('combobox', { name: /^Выход/ }).click();
  await expect(page.getByRole('option')).toHaveText(['sub', 'far']);
  await page.getByRole('option', { name: 'sub' }).click();
  await expect(form.getByLabel('Выходной IP')).toHaveValue('203.0.113.5');
  await form.getByLabel('Порт на выходе').fill('8443');
  await form.getByRole('button', { name: 'Добавить' }).click();
  await expect(page).toHaveURL(/\/cascades\/main-sub$/);
  await button(page, 'Изменить вручную').click();
  const edit = cascadeWindow(page, 'Изменить каскад main-sub');
  await edit.getByLabel('Имя').fill('one');
  await expect(edit).toContainText('Такое имя уже есть');
  await edit.getByLabel('Имя').fill('spare');
  await edit.getByRole('button', { name: 'Сохранить в черновик' }).click();
  await expect(page).toHaveURL(/\/cascades\/spare$/);
  await expect(page.getByRole('navigation', { name: 'Каскады' }).getByRole('link')).toHaveCount(2);
  await expect(bar(page)).toContainText('Добавлен каскад: spare');
});

test('каскады: «Следить» при нескольких находках оставляет фокус в окне и введённое у соседней', async ({ page }) => {
  await showCascades(page, [], () => ({ json: { links: [foundLink(), foundLink({ to: null, exact: false, address: 'exit.example.com', bridge_port: 8443, service_user: undefined })] } }));
  await button(page, 'Добавить каскад').click();
  await cascadeWindow(page).getByRole('combobox', { name: 'Проверьте сервер выхода' }).click();
  await page.getByRole('option', { name: 'far' }).click();
  await cascadeWindow(page).getByLabel('Выходной IP').fill('198.51.100.9');
  await cascadeWindow(page).getByRole('button', { name: 'Следить: main › sub' }).click();
  await expect(cascadeWindow(page)).toContainText('Уже следите');
  await expect(cascadeWindow(page).getByLabel('Выходной IP')).toHaveValue('198.51.100.9');
  const inside = () => page.evaluate(() => !!document.activeElement?.closest('[role=dialog]'));
  await expect.poll(inside).toBe(true);
  await page.keyboard.press('Tab');
  expect(await inside()).toBe(true);
  expect(await page.evaluate(() => document.activeElement?.tagName)).toMatch(/BUTTON|INPUT/);
  await page.keyboard.press('Escape');
  await expect(cascadeWindow(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/cascades\/main-sub$/);
});

test('каскады: пользователь не определён это не «совпадает»; тот же порт с другим пользователем объяснён', async ({ page }) => {
  let links = [foundLink({ service_user: undefined })];
  await showCascades(page, [cascade({ service_user: 'cascade-sub' })], () => ({ json: { links } }));
  const data = card(page, 'Данные из панели');
  await data.getByRole('button', { name: 'Прочитать заново' }).click();
  await expect(data.locator('[data-kind=unknown]')).toContainText('Порт и протокол совпадают, пользователь не определён');
  await expect(data.locator('[data-kind=ok]')).toHaveCount(0);
  links = [foundLink(), foundLink({ service_user: 'other' })];
  await button(page, 'Добавить каскад').click();
  await expect(cascadeWindow(page).getByRole('button', { name: /^Следить/ })).toBeDisabled();
  await expect(cascadeWindow(page)).toContainText('За этим портом уже следит каскад one с другим пользователем');
  await page.keyboard.press('Escape');
  links = [foundLink(), foundLink({ to: null, exact: false, address: 'exit.example.com', service_user: undefined })];
  await button(page, 'Добавить каскад').click();
  await cascadeWindow(page).getByRole('combobox', { name: 'Проверьте сервер выхода' }).click();
  await page.getByRole('option', { name: 'sub' }).click();
  await expect(cascadeWindow(page)).toContainText('Уже следите, пользователь не определён');
});

test('каскады: окно закрывается, когда следить больше не за чем; занятый порт стоит не среди новых', async ({ page }) => {
  await showCascades(page, [cascade({ service_user: 'cascade-sub' })], () => ({ json: { links: [foundLink(), foundLink({ service_user: 'other' }), foundLink({ bridge_port: 8443 })] } }));
  await button(page, 'Добавить каскад').click();
  await expect(cascadeWindow(page)).toContainText('Orbit ещё не следит за ними');
  const rows = cascadeWindow(page).getByRole('listitem');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText('порт 8443');
  await expect(rows.last()).toContainText('За этим портом уже следит каскад one');
  await rows.first().getByRole('button', { name: /^Следить/ }).click();
  await expect(cascadeWindow(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/cascades\/main-sub$/);
  await button(page, 'Добавить каскад').click();
  await expect(cascadeWindow(page)).toContainText('За этим портом уже следит каскад one');
  await expect(cascadeWindow(page)).not.toContainText('Orbit ещё не следит за ними');
});

test('каскады: два пользователя на одном порту: после «Следить» за одним окно закрывается', async ({ page }) => {
  await showCascades(page, [], () => ({ json: { links: [foundLink(), foundLink({ service_user: 'other' })] } }));
  await button(page, 'Добавить каскад').click();
  const follow = cascadeWindow(page).getByRole('button', { name: /^Следить/ });
  await expect(follow).toHaveCount(2);
  await follow.first().click();
  await expect(cascadeWindow(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/cascades\/main-sub$/);
});

test('каскады: переименованный в черновике помнит о правиле файрвола', async ({ page }) => {
  await showCascades(page, [cascade()], () => ({ json: { links: [] } }));
  await button(page, 'Изменить вручную').click();
  const form = page.getByRole('dialog');
  await form.getByLabel('Имя').fill('renamed');
  await form.getByRole('button', { name: 'Сохранить' }).click();
  await expect(page).toHaveURL(/\/cascades\/renamed$/);
  await button(page, 'Не следить за каскадом').click();
  await expect(page.getByRole('dialog')).toContainText('порт 10443 только для входа');
});

test('каскады: порядок проверок, нейтральная причина отказа ключа, предел порогов', async ({ page }) => {
  await page.route('**/api/monitoring/state', (route) => route.fulfill({ json: { checks: [], observed: [], links: [{ link: 'one', checks: [
    { kind: 'c3', check_id: 'c3.one.credentials', title: '', points: [{ point: '', state: 'fail', message: 'профиль не найден', at: null }] },
    { kind: 'c2', check_id: 'cascade.one.c2', title: '', points: [{ point: 'main', state: 'ok', message: '', at: null }] },
    { kind: 'c1', check_id: 'cascade.one.c1', title: '', points: [{ point: 'main', state: 'ok', message: '', at: null }] },
  ] }] } }));
  await showCascades(page, [cascade({ service_user: 'cascade-sub' })], () => ({ json: { links: [] } }));
  const rows = card(page, 'Проверки').getByRole('listitem');
  await expect(rows).toHaveText([/^Вход достаёт до выхода.*работает/, /^Трафик проходит.*работает/, /^Ключ пользователя.*сбой/]);
  await expect(rows.nth(2)).toContainText('Ключ не подтверждён: проверьте пользователя, порт и UUID в профиле входа');
  const failure = page.getByLabel('О сбое, неудач подряд');
  await failure.fill('11');
  await expect(failure).toHaveAttribute('aria-invalid', 'true');
  await failure.fill('10');
  await expect(failure).not.toHaveAttribute('aria-invalid', 'true');
  // мониторинг уже знает каскад, а применённое ещё не перечитано
  await page.route('**/api/draft', async (route) => {
    const d = { ...bare, servers: [], links: [cascade({ service_user: 'cascade-sub' })] };
    await route.fulfill({ json: { topology: d, applied: { ...d, links: [] }, issues: [], updated_at: null } });
  });
  await page.reload();
  await expect(card(page, 'Проверки')).toContainText('Начнутся после применения');
});

test('каскады: убранный из черновика не показывает чужих данных; вопрос берёт порт и выход из применённого', async ({ page }) => {
  await showCascades(page, [cascade()], () => ({ json: { links: [foundLink({ bridge_port: 8443 })] } }), '/cascades/lost');
  await expect(page.getByRole('alert')).toContainText('Каскада lost нет в черновике');
  await expect(card(page, 'Путь трафика')).toHaveCount(0);
  await expect(card(page, 'Данные из панели')).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Каскады' }).getByRole('link').click();
  const data = card(page, 'Данные из панели');
  await data.getByRole('button', { name: 'Прочитать заново' }).click();
  await data.getByRole('button', { name: 'Взять из панели' }).click();
  await button(page, 'Не следить за каскадом').click();
  await expect(page.getByRole('dialog')).toContainText('порт 10443 только для входа');
  await page.getByRole('dialog').getByRole('button', { name: 'Отмена' }).click();
  // ни разу не применённый: правила на сервере ещё нет
  await button(page, 'Добавить каскад').click();
  await cascadeWindow(page).getByRole('button', { name: 'Ввести вручную' }).click();
  const form = cascadeWindow(page, 'Ввести вручную');
  await form.getByRole('combobox', { name: 'Вход' }).click();
  await page.getByRole('option', { name: 'main' }).click();
  await form.getByRole('combobox', { name: /^Выход/ }).click();
  await page.getByRole('option', { name: 'sub' }).click();
  await form.getByLabel('Порт на выходе').fill('9000');
  await form.getByRole('button', { name: 'Добавить' }).click();
  await expect(page).toHaveURL(/\/cascades\/main-sub$/);
  await button(page, 'Не следить за каскадом').click();
  await expect(page.getByRole('dialog')).toContainText('Не следить за каскадом main-sub?');
  await expect(page.getByRole('dialog')).not.toContainText('файрвол');
});

test('каскады: на рабочих размерах нет крупных пустот и обрезанных плиток', async ({ page }) => {
  const sizes = [[1920, 869], [1366, 768], [1280, 720]] as const;
  const at = async (width: number, height: number, path: string) => { await page.setViewportSize({ width, height }); await page.goto(path); };
  await showCascades(page, [], () => ({ json: { links: [] } }));
  for (const [width, height] of sizes) {
    await at(width, height, '/cascades');
    const step = card(page, '1. Профиль сервера выхода').getByRole('listitem');
    await expect(step).toHaveCount(4);
    for (const x of await step.all()) expect((await x.boundingBox())!.height).toBeLessThanOrEqual(62);
    expect(await emptyBelow(page)).toBeLessThanOrEqual(70);
  }
  await showLoad(page, () => [], undefined, { servers: ['main', 'sub'].map((id) => ({ id, address: '203.0.113.5', roles: [] })), links: [cascade({ id: 'main-sub', service_user: 'cascade-sub' })] });
  await at(1920, 869, '/cascades');
  const route = page.getByRole('navigation', { name: 'Каскады' }).getByText('main › sub');
  expect(await route.evaluate((x) => x.scrollWidth <= x.clientWidth)).toBe(true);
  // мониторинг ещё молчит: видно, что именно Orbit проверит
  await expect(card(page, 'Проверки').getByRole('listitem').filter({ hasText: 'неизвестно' })).toHaveCount(5);
  for (const [width, height] of sizes) {
    await at(width, height, '/cascades');
    await expect(card(page, 'Проверки').getByRole('listitem').filter({ hasText: 'неизвестно' })).toHaveCount(5);
    expect(await emptyBelow(page), `до первых данных, ${width}`).toBeLessThanOrEqual(70);
  }
  // сбоев нет, проверки идут
  const checks = [['c1', 'cascade.main-sub.c1'], ['c2', 'cascade.main-sub.c2'], ...['monitor', 'service-user', 'credentials'].map((k) => ['c3', `c3.main-sub.${k}`])];
  await page.route('**/api/monitoring/state', (route) => route.fulfill({ json: { checks: [], observed: [], links: [{ link: 'main-sub', checks: checks.map(([kind, check_id]) => ({ kind, check_id, title: '', points: [{ point: 'main', state: 'ok', message: '', at: null }] })) }] } }));
  for (const [width, height] of sizes) {
    await at(width, height, '/cascades');
    await expect(card(page, 'Проверки').getByRole('listitem').filter({ hasText: 'работает' })).toHaveCount(5);
    expect(await emptyBelow(page), `без сбоев, ${width}`).toBeLessThanOrEqual(70);
  }
  // много сбоев: соседние панели не растянуты
  await page.route('**/api/incidents?state=closed**', (route) => route.fulfill({ json: [4, 3, 2, 1].map((id) => ({ id, object: 'link:main-sub', state: 'closed', cause_check: '', title: 'C2: выходной IP', message: '', started_at: `2026-12-0${id}T10:00:00Z`, opened_at: '', closed_at: `2026-12-0${id}T10:04:00Z`, parent_id: null, reopen_count: 0 })) }));
  for (const [width, height] of sizes) {
    await at(width, height, '/cascades');
    await expect(card(page, 'Сбои').getByRole('listitem').first()).toBeVisible();
    expect(await emptyBelow(page), `много сбоев, ${width}`).toBeLessThanOrEqual(70);
  }
  // без пользователя каскада и до первых данных
  await page.unroute('**/api/monitoring/state');
  await page.route('**/api/incidents?state=closed**', (route) => route.fulfill({ json: [] }));
  await showLoad(page, () => [], undefined, { servers: ['main', 'sub'].map((id) => ({ id, address: '203.0.113.5', roles: [] })), links: [cascade({ id: 'main-sub' })] });
  for (const [width, height] of sizes) {
    await at(width, height, '/cascades');
    await expect(card(page, 'Проверки').getByRole('listitem').filter({ hasText: 'неизвестно' })).toHaveCount(3);
    expect(await emptyBelow(page), `без пользователя, ${width}`).toBeLessThanOrEqual(70);
  }
});
/** Наибольшее свободное место внизу панелей и под последней из них. */
const emptyBelow = (page: Page) => page.evaluate(() => {
  const panels = [...document.querySelectorAll('main section')];
  const textBottom = (p: Element) => {
    const range = document.createRange();
    let bottom = 0;
    for (const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT); walker.nextNode();) { range.selectNodeContents(walker.currentNode); bottom = Math.max(bottom, range.getBoundingClientRect().bottom); }
    return bottom;
  };
  const inside = panels.map((p) => p.getBoundingClientRect().bottom - textBottom(p));
  return Math.max(...inside, innerHeight - Math.max(...panels.map((p) => p.getBoundingClientRect().bottom)));
});
