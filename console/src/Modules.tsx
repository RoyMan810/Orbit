import { useRef } from 'react';
import { Checkbox, Fieldset } from '@mantine/core';
import { useDraft } from './api.ts';
import { FieldIssues, IssueList } from './Issues.tsx';
import { omit, withName, type TModule } from './lib.ts';
import { SchemaForm } from './SchemaForm.tsx';
import { text } from './text.ts';
import { DraftBar, Process } from './ui/Process.tsx';
import { Empty, Loading, LoadError, Page } from './ui/ui.tsx';
import c from './Config.module.css';

export function Modules() {
  const d = useDraft();
  const off = useRef<Record<string, TModule>>({}); // выключенные до сохранения: возврат галочки возвращает параметры
  const t = d.topology;
  if (d.error) return <Page title={text.nav.modules}><LoadError onRetry={() => location.reload()}>{d.error}</LoadError></Page>;
  if (!t) return <Page title={text.nav.modules}><Loading /></Page>;
  const setModule = (id: string, m: TModule | null) => {
    const rest = omit(t.modules, id) as Record<string, TModule>;
    d.setTopology({ ...t, modules: m ? { ...rest, [id]: m } : rest });
  };
  const save = () => d.save(t, text.saved, text.saveRejected).then((ok) => { if (ok) off.current = {}; return ok; });
  return (
    <Page title={text.nav.modules} intro={text.modules.intro}>
      <Process stage="draft" />
      <IssueList issues={d.issues} stale={d.stale} />
      {d.modules.length === 0 && <Empty>{text.modules.none}</Empty>}
      {d.modules.map((m) => {
        const cur = t.modules[m.id];
        // выключение ingress, на котором стоят сайты, молча вернуло бы его параметры (сертификаты) к умолчаниям
        const users = t.servers.filter((s) => s.ingress && `ingress-${s.ingress}` === m.id).map((s) => s.id);
        const locked = !!cur && users.length > 0;
        return (
          <Fieldset key={m.id} className={c.card} legend={<>{m.id} <span className={c.version}>{m.title !== m.id && `${m.title}, `}{m.version}</span></>}>
            <div className={c.checks}>
              <Checkbox label={text.modules.enabled} description={locked && `${text.modules.inUse}: ${users.join(', ')}`} checked={!!cur} disabled={locked}
                onChange={(e) => { if (cur) off.current[m.id] = cur; setModule(m.id, e.target.checked ? off.current[m.id] ?? {} : null); }} />
              {cur && <Checkbox label={text.modules.autoUpdate} description={text.modules.autoUpdateHint} checked={!!cur.auto_update} onChange={(e) => setModule(m.id, { ...cur, auto_update: e.target.checked })} />}
              {cur && <Checkbox label={text.modules.allowLatest} description={text.modules.allowLatestHint} checked={!!cur.allow_latest} onChange={(e) => setModule(m.id, { ...cur, allow_latest: e.target.checked })} />}
            </div>
            <FieldIssues issues={d.issues} path={`modules.${m.id}`} deep />
            {cur && m.config_schema && (
              <details open>
                <summary>{text.modules.params}</summary>
                <SchemaForm schema={m.config_schema} module={m.id} value={cur.config} onChange={(v) => setModule(m.id, { ...cur, config: v })} />
              </details>
            )}
            {cur && t.servers.flatMap((s, i) =>
              m.roles.filter((r) => r.config_schema && s.roles.includes(r.name)).map((r) => (
                <details key={`${s.id}/${r.name}`} open>
                  <summary>{text.modules.roleParams}: {withName(r.title, r.name)} @ {s.id}</summary>
                  <SchemaForm schema={r.config_schema!} module={m.id} role={r.name} server={s.id} value={s.role_config?.[r.name]}
                    onChange={(v) => d.setTopology({ ...t, servers: t.servers.map((x, n) => (n === i ? { ...x, role_config: { ...x.role_config, [r.name]: v } } : x)) })} />
                  <FieldIssues issues={d.issues} path={`servers[${i}].role_config.${r.name}`} deep />
                </details>
              )),
            )}
          </Fieldset>
        );
      })}
      <DraftBar d={d} save={save} />
    </Page>
  );
}
