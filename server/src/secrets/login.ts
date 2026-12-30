// Как войти в установленную панель: имя и пароль администратора, объявленные в login роли.
// GET  /api/servers/:name/login/:role -> {username}
// POST /api/servers/:name/login/:role -> {username, password}; факт показа пишется в журнал без значения
// 404 not_found: роль без login, не применена на сервере или принята; 502 no_password: пароль не получен из Komodo.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { finishProcedure, startProcedure } from '../journal.ts';
import { missingVariable, type StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { isMasked } from '../monitoring/role-secrets.ts';
import { variableName } from '../render/context.ts';
import { appliedTopology, isAdopted } from '../topology/types.ts';
import type { Db } from '../db/index.ts';

type Req = FastifyRequest<{ Params: { name: string; role: string } }>;

export function registerLogin(app: FastifyInstance, db: Db, registry: ModuleRegistry, clientFor: (jwt: string) => Pick<StackApi, 'getVariable'>) {
  // имена из адреса только сравниваются с applied и манифестом: имя Variable строится из манифеста
  const find = ({ name, role }: Req['params']) => {
    const applied = appliedTopology(db);
    const server = applied?.servers.find((s) => s.id === name);
    const owner = registry.roleOwner(role);
    const login = owner?.role.login;
    if (!applied || !server?.roles.includes(role) || isAdopted(server, role) || !login || !Object.hasOwn(applied.modules, owner.module.id)) return null;
    const username = registry.configWithDefaults(owner.module.id, applied.modules[owner.module.id].config)[login.username_key];
    return typeof username === 'string' ? { username, variable: variableName(owner.module.id, login.password_secret) } : null;
  };
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not_found', message: 'Данных для входа у этого сервиса нет.' });
  const URL = '/api/servers/:name/login/:role';

  app.get(URL, async (request: Req, reply) => {
    const found = find(request.params);
    return found ? { username: found.username } : notFound(reply);
  });

  app.post(URL, async (request: Req, reply) => {
    reply.header('cache-control', 'no-store');
    const found = find(request.params);
    if (!found) return notFound(reply);
    const fail = (message: string) => reply.code(502).send({ error: 'no_password', message });
    const missing = 'Сохранённого пароля нет. Войдите с тем паролем, который знаете.';
    let password: string;
    try {
      password = (await clientFor(request.session!.jwt).getVariable(found.variable)).value;
    } catch (e) {
      request.log.warn('пароль для входа не получен из Komodo');
      return fail(missingVariable(e) ? missing : 'Komodo не отдал пароль. Повторите; если не поможет, выйдите из Orbit и войдите снова.');
    }
    // повторное применение пароль не вернёт: совет только войти со своим
    if (!password) return fail(missing);
    if (isMasked(password)) return fail('Komodo скрыл пароль. Выйдите из Orbit и войдите администратором Komodo.');
    const { name, role } = request.params;
    finishProcedure(db, startProcedure(db, 'login.show', request.session!.username, { server: name, role }), 'succeeded');
    return { username: found.username, password };
  });
}
