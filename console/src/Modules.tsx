import { useRef } from 'react';
import { navigate } from './nav.tsx';
import { useDraft } from './api.ts';
import { FieldIssues, IssueList } from './Issues.tsx';
import { omit, type TModule } from './lib.ts';
import { SchemaForm } from './SchemaForm.tsx';
import { text } from './text.ts';

export function Modules() {
  const d = useDraft();
  const off = useRef<Record<string, TModule>>({}); // выключенные до сохранения: возврат галочки возвращает параметры
  const t = d.topology;
  if (d.error) return <p role="alert">{d.error}</p>;
  if (!t) return <p>{text.loading}</p>;
  const setModule = (id: string, m: TModule | null) => {
    const rest = omit(t.modules, id) as Record<string, TModule>;
    d.setTopology({ ...t, modules: m ? { ...rest, [id]: m } : rest });
  };
  const save = () => d.save(t, text.saved, text.saveRejected).then((ok) => { if (ok) off.current = {}; return ok; });
  return (
    <>
      <h2>{text.nav.modules}</h2>
      <IssueList issues={d.issues} />
      <p>
        <button onClick={() => void d.validate(t)}>{text.validate}</button>{' '}
        <button onClick={() => void save()}>{text.save}</button>{' '}
        <button onClick={() => void save().then((ok) => ok && navigate('/plan', true))}>{text.topology.saveToPlan}</button> {d.status}
      </p>
      {d.modules.length === 0 && <p>{text.modules.none}</p>}
      {d.modules.map((m) => {
        const cur = t.modules[m.id];
        // выключение ingress, на котором стоят сайты, молча вернуло бы его параметры (сертификаты) к умолчаниям
        const users = t.servers.filter((s) => s.ingress && `ingress-${s.ingress}` === m.id).map((s) => s.id);
        const locked = !!cur && users.length > 0;
        return (
          <fieldset key={m.id}>
            <legend>{m.id} <small>({m.version})</small></legend>
            <label><input type="checkbox" checked={!!cur} disabled={locked} onChange={(e) => { if (cur) off.current[m.id] = cur; setModule(m.id, e.target.checked ? off.current[m.id] ?? {} : null); }} /> {text.modules.enabled}</label>
            {locked && <small> {text.modules.inUse}: {users.join(', ')}</small>}
            <FieldIssues issues={d.issues} path={`modules.${m.id}`} deep />
            {cur && (
              <>
                <div>
                  <label>{text.modules.version} <input value={cur.version ?? ''} onChange={(e) => setModule(m.id, { ...cur, version: e.target.value || undefined })} /></label>{' '}
                  <label><input type="checkbox" checked={!!cur.auto_update} onChange={(e) => setModule(m.id, { ...cur, auto_update: e.target.checked })} /> {text.modules.autoUpdate}</label>{' '}
                  <label><input type="checkbox" checked={!!cur.allow_latest} onChange={(e) => setModule(m.id, { ...cur, allow_latest: e.target.checked })} /> {text.modules.allowLatest}</label>
                </div>
                {m.config_schema && (
                  <details open>
                    <summary>{text.modules.params}</summary>
                    <SchemaForm schema={m.config_schema} module={m.id} value={cur.config} onChange={(v) => setModule(m.id, { ...cur, config: v })} />
                  </details>
                )}
                {t.servers.flatMap((s, i) =>
                  m.roles.filter((r) => r.config_schema && s.roles.includes(r.name)).map((r) => (
                    <details key={`${s.id}/${r.name}`} open>
                      <summary>{text.modules.roleParams}: {r.name} @ {s.id}</summary>
                      <SchemaForm schema={r.config_schema!} module={m.id} role={r.name} server={s.id} value={s.role_config?.[r.name]}
                        onChange={(v) => d.setTopology({ ...t, servers: t.servers.map((x, n) => (n === i ? { ...x, role_config: { ...x.role_config, [r.name]: v } } : x)) })} />
                      <FieldIssues issues={d.issues} path={`servers[${i}].role_config.${r.name}`} deep />
                    </details>
                  )),
                )}
              </>
            )}
          </fieldset>
        );
      })}
    </>
  );
}
