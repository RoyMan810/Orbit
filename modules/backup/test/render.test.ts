import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadModules } from '../../../server/src/modules/registry.ts';
import { renderRole } from '../../../server/src/render/render.ts';
import { emptyTopology } from '../../../server/src/topology/types.ts';
import { expectGolden } from '../../../server/test/golden.ts';

const modDir = resolve(import.meta.dirname, '..');
const modulesDir = resolve(modDir, '..');

describe('backup: стек', () => {
  it('golden: compose, environment, метка и тег от хеша Dockerfile и скрипта', () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-backup-'));
    cpSync(modDir, join(root, 'backup'), { recursive: true });
    const registry = loadModules(root);
    const t = { ...emptyTopology(['198.51.100.7']), servers: [{ id: 'main', address: '203.0.113.10', roles: ['backup'] }], modules: { backup: { config: {} } } };
    const st = renderRole(t, registry, 'main', 'backup')!;
    expectGolden(join(modDir, 'test/golden'), { 'compose.yaml': st.files.find((f) => f.path === 'compose.yaml')!.contents, 'environment.txt': `${st.environment}\n` });
    expect(st.files.map((f) => f.path)).toEqual(['compose.yaml', 'Dockerfile', 'orbit-backup.sh']);
  });
});

describe('манифесты с backup', () => {
  it('remnawave и bedolaga проходят схему, backup и migrates_on_start у нужных ролей', () => {
    const registry = loadModules(modulesDir);
    const roles = (id: string) => registry.get(id)!.roles;
    expect(roles('remnawave').panel).toMatchObject({ migrates_on_start: true, backup: { stop: ['remnawave'], compare_files: ['.env'] } });
    expect(roles('remnawave').node.backup).toBeUndefined();
    expect(roles('bedolaga').bot).toMatchObject({ migrates_on_start: true, backup: { files: ['data', 'uploads'], compare_files: ['.env'] } });
    expect(roles('bedolaga').cabinet.backup).toBeUndefined();
    expect(roles('backup').backup.placement).toBe('has-backup');
  });
});
