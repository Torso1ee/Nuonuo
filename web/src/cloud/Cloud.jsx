import { clock, zoneLabel } from '../time.js';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { createClient } from '@supabase/supabase-js';
import { exchange, readLibrary } from './sync.js';
import { projectConfig } from './model.js';
import Review from './Review.jsx';
import sql from '../../../supabase/nuonuo.sql?raw';
import imageSql from '../../../supabase/images.sql?raw';

const Panel = createContext(null);
export function CloudPanel() { return useContext(Panel); }

const storageKey = 'nuonuo.cloud.project';
const stale = '云端已有新记录，请刷新后重试。本次操作未发布。';
function saved() {
  try {
    const { url, key } = JSON.parse(localStorage.getItem(storageKey));
    return projectConfig(url, key);
  } catch { return null; }
}

export default function Cloud({ desktop = false, children, timeZone, reviewing = false }) {
  const [config, configure] = useState(saved);
  const [url, setUrl] = useState(config?.url || '');
  const [key, setKey] = useState(config?.key || '');
  const [client, connect] = useState(null);
  const [user, login] = useState(null);
  const [row, load] = useState(null);
  const [busy, wait] = useState(false);
  const [message, notify] = useState('');
  const [error, fail] = useState('');
  const [generation, refresh] = useState(0);
  const [empty, setEmpty] = useState(false);
  const [pending, stage] = useState(null);
  const [accountOpen, toggleAccount] = useState(false);
  const [warning, warn] = useState('');
  const [, updatePrefs] = useState(0);
  const scope = desktop && user && row?.owner_id === user.id ? [storageKey, config.url, user.id, row.library].join(':') : '';
  const enabled = name => !!scope && localStorage.getItem(scope + name) === 'on';
  const change = (name, checked) => {
    localStorage.setItem(scope + name, checked ? 'on' : 'off');
    updatePrefs(n => n + 1);
  };
  const zone = timeZone || row?.snapshot.daily?.timeZone;
  const [checked, setChecked] = useState(null);
  useEffect(() => setChecked(null), [scope]);
  const auto = enabled('auto');
  const images = enabled('images');
  const polling = useRef(false);
  const [tick, advance] = useState(0);

  useEffect(() => {
    if (!config) return;
    const db = createClient(config.url, config.key, { auth: { detectSessionInUrl:false } });
    const { data: { subscription } } = db.auth.onAuthStateChange((_, session) => {
      login(session?.user || null);
      if (!session) load(null);
    });
    connect(db);
    return () => { subscription.unsubscribe(); db.auth.stopAutoRefresh(); };
  }, [config]);

  async function run(fn) {
    wait(true); fail(''); notify('');
    try { await fn(); return true; }
    catch (e) { fail(e.code === 'PGRST205' || e.code === '42P01' ? '请先执行下方初始化 SQL' : e.message); return false; }
    finally { wait(false); }
  }

  useEffect(() => {
    load(null);
    setEmpty(false);
    stage(null);
    if (!user || !client) return;
    let active = true;
    run(async () => {
      const data = await readLibrary(client, user.id);
      if (!active) return;
      load(data);
      setEmpty(!data);
      if (!data) notify('还没有云端内容，请先在桌面端同步。');
    });
    return () => { active = false; };
  }, [user?.id, client, generation]);

  useEffect(() => {
    if (!user || !client || busy || pending || (desktop && (!auto || reviewing))) return;
    let cancelled = false;
    const check = async () => {
      if (polling.current || (!desktop && document.hidden) || cancelled) return;
      polling.current = true;
      try {
        const data = await readLibrary(client, user.id, row);
        if (cancelled) return;
        if (desktop) {
          if (!enabled('auto')) return;
          wait(true);
          try { await sync(data, true); }
          catch (e) { warn('自动同步未完成，将稍后重试。' + e.message); }
          finally { wait(false); }
          return;
        } else {
          if (data !== row) {
            load(data); setEmpty(!data); notify(data ? '已更新云端内容' : '等待电脑发布知识库');
          }
          advance(n => n+1);
        }
        if (!cancelled) warn('');
      } catch (e) {
        if (!cancelled) warn('自动同步未完成，将稍后重试。' + e.message);
      } finally { polling.current = false; }
    };
    const timer = setInterval(check, desktop ? 60000 : 30000);
    window.addEventListener('online',check);
    document.addEventListener('visibilitychange',check);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('online',check);
      document.removeEventListener('visibilitychange',check);
    };
  }, [row, user?.id, client, busy, pending, reviewing, auto, images, desktop]);

  async function prepare(file) {
    stage(null);
    if (!file) return;
    const { library, snapshot } = JSON.parse(await file.text());
    if (!/^[a-f0-9]{32}$/.test(library) || !Array.isArray(snapshot?.points) || !Array.isArray(snapshot?.cards)
        || !snapshot.points.length || !snapshot.points.every(p => Number.isInteger(p.id) && typeof p.title === 'string')
        || !snapshot.cards.every(c => Number.isInteger(c.card_id) && typeof c.prompt === 'string')) {
      throw Error('请选择糯糯云同步文件，普通备份请在桌面端恢复。');
    }
    stage({ owner_id: user.id, library, snapshot });
  }

  async function publishFirst() {
    if (pending.owner_id !== user.id) throw Error('登录账号已切换，请重新选择文件');
    const { error } = await client.from('nuonuo_library').insert(pending);
    if (error) throw error.code === '23505' ? Error('云端已有知识库，请刷新。') : error;
    stage(null);
    refresh(generation + 1);
  }

  async function sync(old, background) {
    const next = await exchange(client, user.id, old, {
      auto: background ? row.library : null, images: images && old?.library === row?.library,
      report: (applied, skipped) => {
        if (applied) window.dispatchEvent(new Event('nuonuo:reviews'));
        notify('已接收 ' + applied + ' 条评分。' +
          (skipped ? '已跳过 ' + skipped + ' 条卡片已删除或本地已有更新的评分。' : '已发布最新知识库。'));
      },
    });
    if (!background && next === old) notify('已是最新版本');
    if (background) setChecked(Date.now());
    load(next);
    warn('');
  }

  function rate(card, rating, duration_ms) {
    return run(async () => {
      const event = { id:crypto.randomUUID(), at:new Date().toISOString(), card:card.card_id, created:card.created_at, rating, duration_ms };
      const { data } = await client.rpc('nuonuo_rate', { expected:row.revision, event_data:event }).throwOnError();
      if (data == null) throw Error(stale);
      load({ ...row, revision:data, events:[...row.events,event] });
    });
  }

  const ready = !desktop && user && row && row.owner_id === user.id;
  const panel = <div className="stack" style={{overflowWrap:'anywhere'}}>
    {!desktop && <header className="cloud-head"><img src="./icon.png" alt="" width="38" height="38"/><h1>糯糯</h1>
      {ready && <button className="btn" aria-expanded={accountOpen} onClick={()=>toggleAccount(!accountOpen)}>{accountOpen ? '收起' : '账户与同步'}</button>}
    </header>}
    <section className="card card-pad stack" style={ready && !accountOpen ? {display:'none'} : undefined}>
      <h2>{desktop ? '云同步' : config ? user ? '账户与同步' : '登录糯糯' : '连接知识库'}</h2>
      {!config ? <form className="stack" onSubmit={e=>{
        e.preventDefault();
        run(async () => {
          const next = projectConfig(url,key);
          const response = await fetch(next.url + '/auth/v1/settings', { headers:{apikey:next.key}, redirect:'error', signal:AbortSignal.timeout(12000) });
          if (!response.ok) throw Error('连接失败，请核对项目地址和 Publishable Key');
          localStorage.setItem(storageKey, JSON.stringify(next));
          configure(next);
        });
      }}>
        <span className="muted">使用自己的 Supabase 项目，配置仅保存在本设备。请勿填写 Secret Key。</span>
        <label>Project URL<input className="input" required type="url" placeholder="https://….supabase.co" value={url} onChange={e=>setUrl(e.target.value)}/></label>
        <label>Publishable Key<input className="input" required placeholder="sb_publishable_…" value={key} onChange={e=>setKey(e.target.value)}/></label>
        <button className="btn primary" disabled={busy}>测试连接并保存</button>
      </form> : <>
        <span className="muted">{config.url}</span>
        {user ? <>
          <strong>{user.email}</strong>
          {!desktop && empty && !row && <details>
            <summary>首次导入桌面端同步文件</summary>
            <p>仅用于空知识库。请选择糯糯云同步 JSON 文件，确认后才会上传。</p>
            <input aria-label="选择同步文件" type="file" accept=".json" disabled={busy}
              onChange={e => run(() => prepare(e.target.files[0]))} />
            {pending && <p>
              {pending.snapshot.points.length} 个知识点（含笔记） · {pending.snapshot.cards.length} 张卡片（含记忆状态）
              <button className="btn primary" disabled={busy} onClick={() => run(publishFirst)}>上传到当前账号</button>
            </p>}
          </details>}
          {row && <span>电脑发布于 {clock(zone).format(new Date(row.snapshot.published))} {zoneLabel(zone)} · {row.snapshot.points.length} 个知识点 · {row.snapshot.cards.length} 张卡片</span>}
          {desktop && <p>同步会接收网页评分，并发布本机知识点（含笔记）、启用的卡片和记忆状态。已删除卡片及早于本机最新复习的评分会跳过。</p>}
          {scope && <>
            <label><input type="checkbox" checked={auto} disabled={busy} onChange={e=>change('auto',e.target.checked)}/> 自动同步（桌面程序运行时每分钟检查，复习中暂停）</label>
            {auto && <span className="small muted">{reviewing ? '复习中暂停检查' : checked ? '上次自动检查成功 ' + clock(zone).format(checked) : '等待首次自动检查'} · 时区可在「复习参数」修改</span>}
            <label><input type="checkbox" checked={images} disabled={busy} onChange={e=>change('images',e.target.checked)}/> 同步引用的本地图片到私有存储桶（关闭后保留已上传图片）</label>
          </>}
          <div className="row" style={{flexWrap:'wrap'}}>
            {desktop && <button className="btn primary" disabled={busy} onClick={()=>run(async()=>sync(await readLibrary(client,user.id),false))}>接收评分并发布知识库</button>}
            <button className="btn" disabled={busy} onClick={()=>refresh(generation+1)}>刷新</button>
            <button className="btn" disabled={busy} onClick={()=>run(async()=>{
              const { error } = await client.auth.signOut({scope:'local'});
              if (error) throw error;
            })}>退出此设备</button>
          </div>
        </> : <>
          <form className="stack" onSubmit={e=>{
            e.preventDefault();
            const credentials = Object.fromEntries(new FormData(e.currentTarget));
            run(async()=>{
              const { error } = await client.auth.signInWithPassword(credentials);
              if (error) throw error;
            });
          }}>
            <span>请使用项目 Authentication → Users 中创建的糯糯账户。</span>
            <input className="input" name="email" type="email" autoComplete="username" placeholder="邮箱" required />
            <input className="input" name="password" type="password" autoComplete="current-password" placeholder="糯糯密码（非数据库密码）" required />
            <button className="btn primary" disabled={!client || busy}>登录</button>
          </form>
          <button className="btn ghost" disabled={busy} onClick={()=>{
            localStorage.removeItem(storageKey); configure(null); connect(null); setKey(''); setUrl(''); fail('');
          }}>清除项目配置</button>
        </>}
      </>}
      {desktop && <details><summary>首次使用 · 初始化 SQL</summary>
        <p>在自己的 Supabase SQL Editor 运行一次，再到 Authentication 创建邮箱用户并关闭开放注册。</p>
        <textarea className="input" readOnly rows={9} value={sql + '\n' + imageSql} onFocus={e=>e.target.select()} />
      </details>}
    </section>
    {(!ready || accountOpen) && (busy || message) && <div className="muted" role="status">{busy ? '正在连接…' : message}</div>}
    {(error || warning) && <div role="alert" style={{color:'var(--bad)'}}>{error || warning}
      <button className="btn sm" disabled={busy} onClick={()=>refresh(generation+1)}>重新加载</button></div>}
    {ready && <Review key={generation} row={row} rate={rate} busy={busy} client={client} tick={tick}/>}
  </div>;
  return desktop ? <Panel.Provider value={panel}>{children}</Panel.Provider> : panel;
}
