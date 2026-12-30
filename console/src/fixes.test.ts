import { describe, expect, it } from 'vitest';
import { fixFor } from './fixes.ts';
import type { Issue, Topology } from './lib.ts';

const top: Topology = {
  version: 1,
  servers: [{ id: 'main', address: '203.0.113.11', roles: [] }, { id: 'n1', roles: [] }],
  modules: {}, domains: {}, links: [],
  firewall: { admin_allow_from: [], per_server: { main: { manage: true, ssh: { port: 2200, allow_from: ['0.0.0.0/0'] } } } },
  monitoring: { points: ['main', 'n1'] },
};
const ctx = { myAddress: '198.51.100.7', readAddress: { n1: '203.0.113.20', main: '203.0.113.99' } };
const issue = (path: string, severity: Issue['severity'] = 'error', rule = 'R6'): Issue => ({ rule, severity, path, message: 'm', hint: '' });
const ssh = issue('firewall.per_server.main.ssh.allow_from', 'warning');

describe('fixFor', () => {
  it('SSH для всех: только мой адрес, адрес виден до нажатия', () => {
    const f = fixFor(ssh, top, ctx)!;
    expect(f.label).toBe('Разрешить только мой адрес');
    expect(f.warn).toContain('198.51.100.7');
    expect(f.apply(top).firewall.per_server).toEqual({ main: { manage: true, ssh: { port: 2200, allow_from: ['198.51.100.7'] } } });
  });
  it('без моего адреса кнопки нет', () => expect(fixFor(ssh, top, { ...ctx, myAddress: null })).toBeNull());
  it('SSH без источников (ошибка): кнопки нет', () => expect(fixFor({ ...ssh, severity: 'error' }, top, ctx)).toBeNull());
  it('прочитанный адрес: подставить', () => {
    const f = fixFor(issue('servers[1].address'), top, ctx)!;
    expect(f.label).toBe('Подставить');
    expect(f.warn).toContain('203.0.113.20');
    expect(f.apply(top).servers[1].address).toBe('203.0.113.20');
  });
  it('адрес уже задан или не прочитан: кнопки нет', () => {
    expect(fixFor(issue('servers[0].address'), top, ctx)).toBeNull();
    expect(fixFor(issue('servers[1].address'), top, { ...ctx, readAddress: {} })).toBeNull();
  });
  it('точка без мониторинга: убрать', () => {
    const f = fixFor(issue('monitoring.points[1]'), top, ctx)!;
    expect(f.label).toBe('Убрать точку');
    expect(f.apply(top).monitoring).toEqual({ points: ['main'] });
  });
  it('остальное без кнопки', () => {
    expect(fixFor(issue('monitoring.points[1]', 'warning', 'R8'), top, ctx)).toBeNull();
    expect(fixFor(issue('domains.panel'), top, ctx)).toBeNull();
  });
});
