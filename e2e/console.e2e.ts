import { expect, test, type Page } from '@playwright/test';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
// у пункта может быть отметка: «План черновик»
const menu = (page: Page, name: string) => page.getByRole('navigation').getByRole('link', { name: new RegExp(`^${name}( |$)`) });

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

test('вход с паролем и кодом, неверный код показывает ошибку', async ({ page }) => {
  await page.goto('/');
  await enterPassword(page);
  await enterCode(page, '000000');
  await expect(page.getByRole('alert')).toContainText('Код не принят');
  await enterPassword(page);
  await enterCode(page, '123456');
  await expect(page.getByRole('button', { name: 'Выйти' })).toBeVisible();
});

test('топология: черновик, план с различиями, подтверждение, применение, итог', async ({ page }) => {
  await login(page);
  const result = page.getByRole('status').filter({ hasText: 'Применено' });

  // первое развёртывание засеянного черновика: ничего не перезапускает, подтверждения нет
  await menu(page, 'План').click();
  await button(page, 'Применить').click();
  await expect(result).toBeVisible();

  await menu(page, 'Топология').click();
  await page.getByRole('textbox', { name: 'panel', exact: true }).fill('p2.example.com');
  await button(page, 'Сохранить и к плану').click();
  // раскрываем первое различие, где есть новый домен
  await page.locator('details', { hasText: '+domain: p2.example.com' }).first().getByText('Что изменится', { exact: true }).click();
  await expect(page.getByText('+domain: p2.example.com', { exact: true })).toBeVisible();
  await button(page, 'Применить').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('main-test-panel');
  await dialog.getByRole('button', { name: 'Подтверждаю, применить' }).click();
  await expect(result).toBeVisible();
});

test('ввод не принимается, пока черновик сохраняется', async ({ page }) => {
  await login(page);
  await menu(page, 'Топология').click();
  const domain = page.getByRole('textbox', { name: 'panel', exact: true });
  await domain.fill('p4.example.com');
  const held = gate();
  await page.route('**/api/draft', async (route) => {
    if (route.request().method() === 'PUT') await held.promise;
    await route.continue();
  });
  await button(page, 'Сохранить').click();
  await expect(page.locator('main')).toHaveAttribute('inert', '');
  await domain.focus();
  await page.keyboard.type('x');
  await expect(domain).toHaveValue('p4.example.com');
  held.resolve();
  await expect(page.getByRole('status').filter({ hasText: 'Черновик сохранён' })).toBeVisible();
  await expect(page.locator('main')).not.toHaveAttribute('inert', '');
});

test('оборванный ответ на применение: исход неизвестен и виден ход', async ({ page }) => {
  await login(page);
  await menu(page, 'План').click();
  // сервер принял запрос, ответ не дошёл
  await page.route('**/api/apply', async (route) => { await route.fetch(); await route.abort('connectionreset'); });
  // заглушка Komodo применяет мгновенно: в журнале оставляем процедуру идущей, как на настоящих серверах
  await page.route('**/api/journal', async (route) => {
    const j = (await (await route.fetch()).json()) as { procedures: { kind: string; status: string }[] };
    j.procedures.find((p) => p.kind === 'apply')!.status = 'running';
    await route.fulfill({ json: j });
  });
  const held = gate();
  await page.route('**/api/procedures/*/events', async (route) => { await held.promise; await route.continue(); });
  await button(page, 'Применить').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Подтверждаю, применить' }).click();
  await expect(page.getByText('Ответ на запуск не получен: исход неизвестен')).toBeVisible();
  await expect(page.getByText('Жду первый шаг…')).toBeVisible();
  await expect(button(page, 'Применить')).toHaveCount(0);
  held.resolve();
  await expect(page.getByRole('status').filter({ hasText: 'Применено' })).toBeVisible();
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

test('«назад» и «вперёд» с несохранённым черновиком: вопрос, отказ оставляет ввод, согласие уводит', async ({ page }) => {
  await login(page);
  await menu(page, 'План').click();
  await menu(page, 'Топология').click();
  const field = page.getByRole('textbox', { name: 'panel', exact: true });
  await field.fill('back.example.com');
  const dialog = page.getByRole('dialog');

  await page.goBack();
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/topology$/);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(field).toHaveValue('back.example.com');

  await page.goBack();
  await dialog.getByRole('button').last().click();
  await expect(page).toHaveURL(/\/plan$/);
  // без несохранённого вопросов нет, история цела
  await page.goForward();
  await expect(page).toHaveURL(/\/topology$/);
  await expect(field).not.toHaveValue('back.example.com');
  await expect(dialog).toBeHidden();
});

test('«назад» на запись с якорем настроек тоже спрашивает и не путает историю', async ({ page }) => {
  await login(page);
  await menu(page, 'Настройки').click();
  await page.locator('a[href="#telegram"]').first().click();
  await expect(page).toHaveURL(/\/settings#telegram$/);
  await menu(page, 'Топология').click();
  const field = page.getByRole('textbox', { name: 'panel', exact: true });
  await field.fill('anchor.example.com');
  const dialog = page.getByRole('dialog');
  await page.goBack();
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/topology$/);
  await page.keyboard.press('Escape');
  await expect(field).toHaveValue('anchor.example.com');
  // через якорную запись сразу на две назад: возврат приводит на то же место
  await page.evaluate(() => history.go(-2));
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/topology$/);
  await dialog.getByRole('button').last().click();
  await expect(page).toHaveURL(/\/settings$/);
});

test('форма модуля строится из схемы и проверяет значение', async ({ page }) => {
  await login(page);
  await menu(page, 'Модули').click();
  const module = page.getByRole('group', { name: /^test-dummy/ });
  await module.getByRole('checkbox', { name: 'Включён' }).check();
  const replicas = module.getByRole('textbox', { name: 'replicas' });
  await expect(replicas).toBeVisible();
  await replicas.fill('0');
  await expect(module.getByText('Не меньше 1')).toBeVisible();
});

test('варианты полей пришли после ввода: ошибка значения не пропадает', async ({ page }) => {
  await login(page);
  await menu(page, 'Модули').click();
  const held = gate();
  await page.route('**/api/modules/*/options*', async (route) => { await held.promise; await route.continue(); });
  const module = page.getByRole('group', { name: /^test-dummy/ });
  await module.getByRole('checkbox', { name: 'Включён' }).check();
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
  const links = page.getByRole('navigation').getByRole('link');
  const count = await links.count();
  expect(count).toBeGreaterThan(5);
  for (let i = 0; i < count; i++) {
    await links.nth(i).click();
    await expect(page.getByRole('main').getByRole('heading').first()).toBeVisible();
    await page.waitForLoadState('networkidle');
  }
  expect(errors).toEqual([]);
});

test('схема на Обзоре: много проверок каскада не выходят за карточку', async ({ page }) => {
  await login(page);
  const draft = (await (await page.request.get('/api/draft')).json()) as { topology: { servers: object[] } };
  const applied = {
    ...draft.topology,
    servers: ['in', 'out'].map((id) => ({ id, address: '203.0.113.1', roles: [] })),
    links: [{ id: 'in-out', kind: 'cascade', from: 'in', to: 'out', outbound: 'vless', bridge_port: 1, expected_exit_ip: '' }],
  };
  await page.route('**/api/draft', (r) => r.fulfill({ json: { ...draft, applied } }));
  const checks = ['c1', 'c2', 'c3', 'c3', 'c3'].map((kind, i) => ({ kind, check_id: `${i}`, title: '', points: [{ point: 'in', state: 'ok', message: '', at: null }] }));
  await page.route('**/api/monitoring/state', (r) => r.fulfill({ json: { checks: [], links: [{ link: 'in-out', checks }] } }));
  await page.goto('/');
  const pill = page.locator('[data-link="in-out"]');
  await expect(pill.locator('[aria-label]')).toHaveCount(5);
  const right = async (l: ReturnType<typeof page.locator>) => { const b = (await l.boundingBox())!; return b.x + b.width; };
  for (const x of await pill.locator('[aria-label]').all()) expect(await right(x)).toBeLessThanOrEqual(await right(pill));
});

test('после конца сессии экран просит войти заново', async ({ page, context }) => {
  const loginForm = page.getByRole('heading', { name: 'Вход' });
  // действие на открытом экране
  await login(page);
  await menu(page, 'План').click();
  await expect(button(page, 'Обновить план')).toBeEnabled();
  await context.clearCookies();
  await button(page, 'Обновить план').click();
  await expect(loginForm).toBeVisible();
  // несохранённая форма не пропадает: вместо входа ошибка
  await login(page);
  await menu(page, 'Топология').click();
  const domain = page.getByRole('textbox', { name: 'panel', exact: true });
  await domain.fill('p3.example.com');
  await context.clearCookies();
  await button(page, 'Сохранить и к плану').click();
  await expect(page.getByText('Сессия закончилась')).toBeVisible();
  await expect(domain).toHaveValue('p3.example.com');
  page.once('dialog', (d) => void d.accept());
  // переход на другой экран
  await login(page);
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
