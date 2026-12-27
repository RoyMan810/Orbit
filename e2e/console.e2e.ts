import { expect, test, type Page } from '@playwright/test';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
// у пункта может быть отметка: «План черновик»
const menu = (page: Page, name: string) => page.getByRole('navigation').getByRole('link', { name: new RegExp(`^${name}( |$)`) });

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
  // переход на экран, который не ходит через общий api()
  await login(page);
  await context.clearCookies();
  await menu(page, 'Журнал').click();
  await expect(loginForm).toBeVisible();
  await expect(page.getByText('Сессия закончилась. Войдите снова')).toBeVisible();
});
