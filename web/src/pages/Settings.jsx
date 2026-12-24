import { clock, commonZones, zoneLabel } from '../time.js';
import { useEffect, useState } from 'react';
import { api, download, isDesktop } from '../api.js';
import { CloudPanel } from '../cloud/Cloud.jsx';
import { useLoad, useMeta, useToast, useDialog, ErrorBox, DirSelect, Modal, fmtDate } from '../components/ui.jsx';

const TABS = [
  ['review', '复习参数'],
  ['exam', '考试与提醒'],
  ['ai', 'AI 服务'],
  ['api', '开放接口'],
  ['data', '数据管理'],
  ['cloud', '云同步'],
  ['audit', '操作日志'],
];

export default function Settings() {
  const [tab, setTab] = useState(() => new URLSearchParams(location.search).get('tab') || 'review');
  const s = useLoad(() => api.get('/settings'), []);
  const toast = useToast();
  const meta = useMeta();

  const save = async (patch) => {
    try {
      const r = await api.patch('/settings', patch);
      s.setData(r);
      toast('设置已保存');
      if ('time_zone' in patch) {
        meta.reload();
        window.dispatchEvent(new Event('nuonuo:reviews'));
      }
      if ('ai_provider' in patch || 'ai_api_key' in patch || 'ai_base_url' in patch) meta.reload();
    } catch (e) {
      toast(e);
    }
  };

  return (
    <div className="page" style={{ maxWidth: 900 }}>
      <div className="page-head">
        <h1>设置</h1>
      </div>
      <div className="tabs" role="tablist">
        {TABS.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
            {l}
          </button>
        ))}
      </div>
      <ErrorBox error={s.error} />
      {s.data && tab === 'review' && <ReviewSettings s={s.data} save={save} />}
      {s.data && tab === 'exam' && <ExamSettings s={s.data} save={save} />}
      {s.data && tab === 'ai' && <AiSettings s={s.data} save={save} />}
      {tab === 'api' && <ApiSettings />}
      {tab === 'data' && <DataSettings />}
      {tab === 'cloud' && <CloudPanel />}
      {tab === 'audit' && <AuditLog />}
    </div>
  );
}

function useDraft(s) {
  const [d, setD] = useState(s);
  useEffect(() => setD(s), [s]);
  return [d, (p) => setD((x) => ({ ...x, ...p }))];
}

function NumField({ label, hint, value, onChange, min, max, step = 1, suffix }) {
  return (
    <div className="field">
      <label>{label}</label>
      <div className="row" style={{ flexWrap: 'nowrap' }}>
        <input className="input" type="number" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} style={{ maxWidth: 160 }} />
        {suffix && <span className="muted">{suffix}</span>}
      </div>
      {hint && <span className="hint">{hint}</span>}
    </div>
  );
}

function ZonePicker({ d, set }) {
  const zone = d.time_zone === 'system' ? d.system_time_zone : d.time_zone;
  const zones = [...new Set([...Object.keys(commonZones), zone, ...(Intl.supportedValuesOf?.('timeZone') || [])])];
  return <div className="field">
    <label htmlFor="study-zone">学习时区</label>
    <select id="study-zone" className="input" value={d.time_zone} onChange={e => set({time_zone:e.target.value})}>
      <option value="system">跟随电脑（{zoneLabel(d.system_time_zone)}）</option>
      {zones.map(z => <option key={z} value={z}>{zoneLabel(z)}</option>)}
    </select>
    <span className="hint">当地时间 {clock(zone).format(new Date()).slice(0,16)} · 每日 {d.day_start_hour}:00 换日。保存后按此时区统计和提醒，网页在同步后生效。</span>
  </div>;
}

function ReviewSettings({ s, save }) {
  const [d, set] = useDraft(s);
  return (
    <div className="card card-pad stack" style={{ gap: 18 }}>
      <div className="field">
        <label>目标记忆保持率：{Math.round(d.target_retention * 100)}%</label>
        <input type="range" min="0.8" max="0.97" step="0.01" value={d.target_retention} onChange={(e) => set({ target_retention: Number(e.target.value) })} style={{ maxWidth: 420, accentColor: 'var(--accent)' }} />
        <span className="hint">复习时希望还能记住的概率。越高，复习间隔越短、每日复习量越大。推荐 85%–92%。</span>
      </div>
      <label className="check">
        <input type="checkbox" checked={d.importance_weight} onChange={(e) => set({ importance_weight: e.target.checked })} />
        根据知识点的重要程度调整保持率（重要程度每高一级 +2%，每低一级 −2%）
      </label>
      <div className="grid grid-3">
        <NumField label="每日复习上限" value={d.daily_review_limit} onChange={(v) => set({ daily_review_limit: v })} min={1} max={5000} suffix="张" />
        <NumField label="每日新卡片" value={d.daily_new_limit} onChange={(v) => set({ daily_new_limit: v })} min={0} max={1000} suffix="张" />
        <NumField label="每日学习时长上限" value={d.daily_minutes} onChange={(v) => set({ daily_minutes: v })} min={1} max={1440} suffix="分钟" />
      </div>
      <ZonePicker d={d} set={set} />
      <div className="grid grid-3">
        <NumField label="新一天开始于" value={d.day_start_hour} onChange={(v) => set({ day_start_hour: v })} min={0} max={23} suffix="点" hint="深夜学习时不会被算作第二天" />
        <NumField label="最长复习间隔" value={d.maximum_interval} onChange={(v) => set({ maximum_interval: v })} min={1} max={36500} suffix="天" />
        <div className="field">
          <label>间隔随机化</label>
          <label className="check" style={{ height: 34 }}>
            <input type="checkbox" checked={d.enable_fuzz} onChange={(e) => set({ enable_fuzz: e.target.checked })} />
            轻微打散复习日期，避免同一天堆积
          </label>
        </div>
      </div>
      <p className="hint" style={{ margin: 0 }}>
        调度算法：FSRS（自由间隔重复调度器）。它根据每张卡片的难度、稳定性和你的历史评分估计遗忘曲线，在记忆保持率降到目标值时安排复习。超出每日上限的到期卡片会按遗忘风险排序，未完成的自动顺延。
      </p>
      <div>
        <button className="btn primary" onClick={() => save({ target_retention: d.target_retention, importance_weight: d.importance_weight, daily_review_limit: d.daily_review_limit, daily_new_limit: d.daily_new_limit, daily_minutes: d.daily_minutes, day_start_hour: d.day_start_hour, time_zone: d.time_zone, maximum_interval: d.maximum_interval, enable_fuzz: d.enable_fuzz })}>
          保存
        </button>
      </div>
    </div>
  );
}

function ExamSettings({ s, save }) {
  const [d, set] = useDraft(s);
  const tags = useLoad(() => api.get('/tags'), []);
  const toast = useToast();
  const scope = d.exam_scope || {};
  const notifState = typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
  return (
    <div className="stack">
      <div className="card card-pad stack">
        <h2>考试模式</h2>
        <p className="muted small" style={{ margin: 0 }}>
          设置考试日期后，范围内的卡片如果下次复习时间晚于考试，会提前安排到考试前一天；并根据剩余天数自动提高每日新卡片数量，确保考前学完全部内容。
        </p>
        <div className="grid grid-3">
          <div className="field">
            <label>考试日期</label>
            <input className="input" type="date" value={d.exam_date || ''} onChange={(e) => set({ exam_date: e.target.value || null })} />
          </div>
          <div className="field">
            <label>考试范围（目录）</label>
            <DirSelect value={scope.directory_id ?? null} onChange={(v) => set({ exam_scope: { ...scope, directory_id: v } })} placeholder="全部" />
          </div>
          <div className="field">
            <label>考试范围（标签）</label>
            <select className="select" value={scope.tag || ''} onChange={(e) => set({ exam_scope: { ...scope, tag: e.target.value || null } })}>
              <option value="">全部</option>
              {(tags.data || []).map((t) => (
                <option key={t.name} value={t.name}>
                  #{t.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="row">
          <button className="btn primary" onClick={() => save({ exam_date: d.exam_date, exam_scope: d.exam_scope })}>
            保存
          </button>
          {s.exam_date && (
            <button className="btn" onClick={() => save({ exam_date: null, exam_scope: null })}>
              关闭考试模式
            </button>
          )}
        </div>
      </div>
      <div className="card card-pad stack">
        <h2>每日复习提醒</h2>
        <label className="check">
          <input type="checkbox" checked={d.reminder_enabled} onChange={(e) => set({ reminder_enabled: e.target.checked })} />
          到点后如果还有待复习的卡片，提醒我
        </label>
        <div className="field" style={{ maxWidth: 200 }}>
          <label>提醒时间</label>
          <input className="input" type="time" value={d.reminder_time} onChange={(e) => set({ reminder_time: e.target.value })} />
        </div>
        <p className="hint" style={{ margin: 0 }}>
          {isDesktop()
            ? '到点后弹出系统通知。应用需要在运行中（可以最小化到系统托盘）才能发送提醒。'
            : '提醒在本页面打开时生效（页面顶部横幅；允许通知后也会弹出系统通知）。'}
          {!isDesktop() && notifState === 'denied' && ' 浏览器已禁止通知，请在浏览器设置中开启。'}
        </p>
        <div className="row">
          <button className="btn primary" onClick={() => save({ reminder_enabled: d.reminder_enabled, reminder_time: d.reminder_time })}>
            保存
          </button>
          {!isDesktop() && notifState === 'default' && (
            <button className="btn" onClick={() => Notification.requestPermission().then((p) => toast(p === 'granted' ? '已允许系统通知' : '未允许系统通知'))}>
              允许系统通知
            </button>
          )}
        </div>
      </div>
      {isDesktop() && (
        <div className="card card-pad stack">
          <h2>窗口</h2>
          <div className="field" style={{ maxWidth: 320 }}>
            <label>关闭窗口时</label>
            <select className="select" value={s.close_action} onChange={(e) => save({ close_action: e.target.value })}>
              <option value="ask">每次询问</option>
              <option value="tray">最小化到系统托盘（继续发送提醒、供 AI 工具连接）</option>
              <option value="exit">退出程序</option>
            </select>
          </div>
          <p className="hint" style={{ margin: 0 }}>
            最小化后，点击任务栏右下角的托盘图标（可能在"^"中）可重新打开；右键托盘图标选择"退出"可完全关闭。退出后，AI 工具调用知识库时会自动在后台重新启动本应用。
          </p>
        </div>
      )}
    </div>
  );
}

function AiSettings({ s, save }) {
  const [d, set] = useDraft({ ...s, ai_api_key: s.ai_api_key });
  const meta = useMeta();
  return (
    <div className="card card-pad stack">
      <p className="muted small" style={{ margin: 0 }}>
        AI 用于"AI 测验"：根据知识点出题并评判你的回答。AI 是可选功能——不配置时，知识管理和复习全部照常使用。支持 Anthropic Claude，以及任何兼容 OpenAI Chat Completions 接口的服务（如 DeepSeek、通义千问、Kimi、本地 Ollama 等）。
      </p>
      <div className="field">
        <label>服务类型</label>
        <select className="select" value={d.ai_provider} onChange={(e) => set({ ai_provider: e.target.value })} style={{ maxWidth: 360 }}>
          <option value="none">不使用 AI</option>
          <option value="anthropic">Anthropic Claude</option>
          <option value="openai_compatible">OpenAI 兼容接口</option>
        </select>
      </div>
      {d.ai_provider !== 'none' && (
        <>
          <div className="field">
            <label>接口地址{d.ai_provider === 'anthropic' ? '（可选）' : ''}</label>
            <input className="input" value={d.ai_base_url} onChange={(e) => set({ ai_base_url: e.target.value })} placeholder={d.ai_provider === 'anthropic' ? '留空使用官方地址' : '例如 https://api.deepseek.com/v1 或 http://localhost:11434/v1'} />
          </div>
          <div className="field">
            <label>API 密钥</label>
            <input className="input" type="password" value={d.ai_api_key} onChange={(e) => set({ ai_api_key: e.target.value })} placeholder={d.ai_provider === 'anthropic' ? '留空时使用环境变量 ANTHROPIC_API_KEY' : '本地服务可留空'} autoComplete="off" />
            <span className="hint">密钥只保存在本机数据库中，不会通过接口返回。</span>
          </div>
          <div className="field">
            <label>模型</label>
            <input className="input" value={d.ai_model} onChange={(e) => set({ ai_model: e.target.value })} placeholder={d.ai_provider === 'anthropic' ? 'claude-opus-5-5（默认）' : '例如 deepseek-chat、qwen-plus、llama3'} />
          </div>
        </>
      )}
      <div className="row">
        <button className="btn primary" onClick={() => save({ ai_provider: d.ai_provider, ai_base_url: d.ai_base_url, ai_api_key: d.ai_api_key, ai_model: d.ai_model })}>
          保存
        </button>
        <span className="small muted">当前状态：{meta.ai.enabled ? `已启用（${meta.ai.model || meta.ai.provider}）` : '未启用'}</span>
      </div>
    </div>
  );
}

function ApiSettings() {
  const tokens = useLoad(() => api.get('/tokens'), []);
  const info = useLoad(() => api.get('/tokens/info'), []);
  const meta = useMeta();
  const toast = useToast();
  const dialog = useDialog();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState(['read', 'write']);
  const [created, setCreated] = useState(null);

  const create = async () => {
    try {
      const t = await api.post('/tokens', { name: name || 'AI 助手', scopes });
      setCreated(t);
      setCreating(false);
      setName('');
      tokens.reload();
    } catch (e) {
      toast(e);
    }
  };
  const revoke = async (t) => {
    if (!(await dialog.confirm(`撤销令牌"${t.name}"？使用它的工具将无法再访问知识库。`, { title: '撤销令牌', okText: '撤销', danger: true }))) return;
    await api.del(`/tokens/${t.id}`).catch(toast);
    tokens.reload();
  };

  const tokenValue = created?.token || '<你的访问令牌>';
  const d = info.data;
  const copy = (t) => navigator.clipboard?.writeText(t).then(() => toast('已复制'), () => toast('复制失败，请手动选择复制'));

  return (
    <div className="stack">
      {isDesktop() && <McpConnect onChanged={tokens.reload} copy={copy} />}

      <div className="card card-pad stack">
        <div className="row-between">
          <h2>访问令牌</h2>
          <button className="btn primary sm" onClick={() => setCreating(true)}>
            创建令牌
          </button>
        </div>
        <p className="muted small" style={{ margin: 0 }}>
          访问令牌用于脚本、REST API，或从其他电脑连接。本机的 AI 工具用上方的“连接”即可，无需令牌。每个令牌可单独授权、随时撤销，所有操作都会记入操作日志。
        </p>
        {created && (
          <div className="alert ok">
            <b>令牌已创建，请立即复制保存——它只显示这一次：</b>
            <div className="code-block" style={{ marginTop: 6 }}>
              {created.token}
            </div>
            <button className="btn sm" style={{ marginTop: 6 }} onClick={() => copy(created.token)}>
              复制令牌
            </button>
          </div>
        )}
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>名称</th>
                <th>权限</th>
                <th>创建时间</th>
                <th>最近使用</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(tokens.data || []).map((t) => (
                <tr key={t.id} style={t.revoked ? { opacity: 0.5 } : undefined}>
                  <td>
                    {t.name}
                    <div className="small faint">{t.name === '本机 AI 工具（自动）' ? '供本机 AI 工具自动连接使用；撤销即关闭自动连接' : `${t.prefix}…`}</div>
                  </td>
                  <td>{t.scopes.map((x) => ({ read: '读取', write: '写入', delete: '删除' })[x]).join('、')}</td>
                  <td>{fmtDate(t.created_at, true)}</td>
                  <td>{t.last_used_at ? fmtDate(t.last_used_at, true) : '从未'}</td>
                  <td style={{ textAlign: 'right' }}>{t.revoked ? '已撤销' : <button className="btn sm danger" onClick={() => revoke(t)}>撤销</button>}</td>
                </tr>
              ))}
              {tokens.data && !tokens.data.length && (
                <tr>
                  <td colSpan="5" className="faint">
                    还没有令牌
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>


      <div className="card card-pad stack">
        <h2>REST API</h2>
        <p className="muted small" style={{ margin: 0 }}>
          所有请求都需要请求头 <code>Authorization: Bearer &lt;令牌&gt;</code>。完整接口说明见项目中的 docs/API.md。
        </p>
        <div className="code-block">{`curl -X POST ${info.data?.api_url || ''}/knowledge \\
  -H "Authorization: Bearer ${tokenValue}" \\
  -H "Content-Type: application/json" \\
  -d '{"title":"超几何分布","directory_path":"数学/概率论/概率分布","template":"formula","formula":"$$E(X)=\\\\frac{nM}{N}$$","tags":["概率"]}'`}</div>
      </div>

      {creating && (
        <Modal
          title="创建访问令牌"
          onClose={() => setCreating(false)}
          footer={
            <>
              <button className="btn" onClick={() => setCreating(false)}>
                取消
              </button>
              <button className="btn primary" onClick={create} disabled={!scopes.length}>
                创建
              </button>
            </>
          }
        >
          <div className="stack">
            <div className="field">
              <label>名称</label>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：Claude Desktop" autoFocus />
            </div>
            <div className="field">
              <label>权限</label>
              {Object.entries(meta.scopes).map(([k, desc]) => (
                <label key={k} className="check">
                  <input type="checkbox" checked={scopes.includes(k)} onChange={(e) => setScopes(e.target.checked ? [...scopes, k] : scopes.filter((x) => x !== k))} />
                  <b>{{ read: '读取', write: '写入', delete: '删除' }[k]}</b> <span className="muted small">— {desc}</span>
                </label>
              ))}
              <span className="hint">建议只授予需要的权限。删除权限通常不必授予 AI 工具。</span>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

const CLIENT_HINTS = {
  codex: '重启 Codex 后生效，可输入 /mcp 查看',
  claude_code: '新开的 Claude Code 会话中生效，可输入 /mcp 查看',
  claude_desktop: '完全退出并重新打开 Claude Desktop 后生效',
  cursor: '重启 Cursor 后生效',
};

/** 一键连接 AI 工具：写入各工具的 MCP 配置，无需复制令牌 */
function McpConnect({ onChanged, copy }) {
  const toast = useToast();
  const st = useLoad(() => api.get('/mcp/clients'), []);
  const [busy, setBusy] = useState(null);
  const [manual, setManual] = useState(false);
  const d = st.data;

  const act = async (id, action) => {
    setBusy(id);
    try {
      await api.post(`/mcp/clients/${id}/${action}`);
      const name = d.clients.find((c) => c.id === id)?.name;
      toast(action === 'connect' ? `已连接 ${name}，${CLIENT_HINTS[id]}` : `已断开 ${name}`);
      await st.reload();
      onChanged();
    } catch (e) {
      toast(e);
    } finally {
      setBusy(null);
    }
  };
  const toggleAuto = async (on) => {
    try {
      await api.patch('/settings', { mcp_auto_connect: on });
      toast(on ? '已允许本机 AI 工具自动连接' : '已关闭自动连接，本机连接令牌已撤销');
      st.reload();
      onChanged();
    } catch (e) {
      toast(e);
    }
  };

  const toml = d ? `[mcp_servers.knowledge-base]\ncommand = '${d.command}'\nargs = ["--mcp"]` : '';
  const json = d ? JSON.stringify({ mcpServers: { 'knowledge-base': { command: d.command, args: ['--mcp'] } } }, null, 2) : '';

  return (
    <div className="card card-pad stack">
      <div className="row-between">
        <h2>连接 AI 工具</h2>
        {d && (
          <label className="check small">
            <input type="checkbox" checked={d.auto_connect} onChange={(e) => toggleAuto(e.target.checked)} />
            允许本机 AI 工具自动连接
          </label>
        )}
      </div>
      <p className="muted small" style={{ margin: 0 }}>
        点击"连接"即可让 AI 工具读写你的知识库，无需复制令牌或地址。之后在学习时直接说："把超几何分布的定义、期望和方差整理成知识点，保存到 数学/概率论/概率分布"。知识记忆未运行时，AI 工具会自动在后台启动它。
      </p>
      <ErrorBox error={st.error} />
      {d && !d.auto_connect && <div className="alert warn small">自动连接已关闭：本机 AI 工具需要在配置中手动提供访问令牌（KB_API_TOKEN）。点击任意"连接"会重新开启。</div>}
      {!d && !st.error && <div className="muted small">正在检测已安装的 AI 工具…</div>}
      {d && (
        <div className="table-wrap">
          <table className="table">
            <tbody>
              {d.clients.map((c) => (
                <tr key={c.id}>
                  <td style={{ width: '32%' }}>
                    <b>{c.name}</b>
                    {c.config_path && <div className="small faint" style={{ wordBreak: 'break-all' }}>{c.config_path}</div>}
                  </td>
                  <td className="small">
                    {c.configured && c.current ? (
                      <span className="pill lv-牢固">已连接</span>
                    ) : c.configured ? (
                      <span className="pill lv-一般" title="配置指向的不是当前程序（例如应用安装位置已变化）">需要更新</span>
                    ) : c.installed ? (
                      <span className="pill lv-未学习">未连接</span>
                    ) : (
                      <span className="faint">未检测到{c.id === 'claude_code' ? ' claude 命令' : ''}</span>
                    )}
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {c.configured && (
                      <button className="btn sm ghost" disabled={busy === c.id} onClick={() => act(c.id, 'disconnect')}>
                        断开
                      </button>
                    )}
                    <button
                      className={`btn sm ${c.configured && c.current ? '' : 'primary'}`}
                      disabled={busy === c.id || (c.id === 'claude_code' && !c.installed)}
                      onClick={() => act(c.id, 'connect')}
                    >
                      {busy === c.id ? '处理中…' : c.configured && c.current ? '重新连接' : c.configured ? '更新' : '连接'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="row small">
        <span className="faint">修改配置文件前会自动备份为 .bak。本机连接令牌只有读取和写入权限，不能删除内容。</span>
        <span className="spacer" />
        <button className="btn sm ghost" onClick={() => setManual((v) => !v)}>
          {manual ? '收起手动配置' : '其他工具 / 手动配置'}
        </button>
      </div>
      {manual && d && (
        <div className="stack">
          <span className="small muted">任何支持 MCP（stdio）的工具都可以使用下面的命令，无需额外参数：</span>
          <div className="code-block">"{d.command}" --mcp</div>
          <span className="small muted">TOML 格式（Codex 等）：</span>
          <div className="code-block">{toml}</div>
          <span className="small muted">JSON 格式（Claude Desktop、Cursor、Windsurf、Cline 等）：</span>
          <div className="code-block">{json}</div>
          <div className="row">
            <button className="btn sm" onClick={() => copy(toml)}>
              复制 TOML
            </button>
            <button className="btn sm" onClick={() => copy(json)}>
              复制 JSON
            </button>
          </div>
          <span className="small faint">在其他电脑或通过网络连接时，需在配置中加入环境变量 KB_API_URL 与 KB_API_TOKEN（在下方创建令牌）。</span>
        </div>
      )}
    </div>
  );
}

function DataSettings() {
  const toast = useToast();
  const dialog = useDialog();
  const [busy, setBusy] = useState(false);
  const [mdDir, setMdDir] = useState('');

  const readFiles = (files) => Promise.all([...files].map((f) => f.text().then((content) => ({ name: f.name, content }))));
  const importJson = async (file, replace) => {
    if (!file) return;
    if (replace && !(await dialog.confirm('完整恢复会清空当前所有知识点、卡片、题目、方法、辨析命题、训练、作答及复习记录，替换为备份中的内容。建议先导出一份当前备份。确定继续？', { title: '从备份恢复', okText: '清空并恢复', danger: true }))) return;
    setBusy(true);
    try {
      const data = JSON.parse(await file.text());
      const r = await api.post('/import/json', { data, replace });
      toast(`导入完成：${r.directories} 个目录、${r.knowledge_points} 个知识点、${r.cards} 张卡片、${r.questions} 道题、${r.relationships} 条关系、${r.review_logs} 条复习记录`);
      if (r.unresolved?.length) toast(new Error(`${r.unresolved.length} 条关系找不到对应的知识点，未导入`));
    } catch (e) {
      toast(e instanceof SyntaxError ? new Error('文件不是有效的 JSON') : e);
    } finally {
      setBusy(false);
    }
  };
  const importMd = async (files) => {
    if (!files?.length) return;
    setBusy(true);
    try {
      const r = await api.post('/import/markdown', { files: await readFiles(files), default_directory: mdDir || undefined });
      const errs = r.results.filter((x) => x.status === 'error');
      toast(`已导入 ${r.created} 个知识点${r.relationships ? `、${r.relationships} 条关系` : ''}${errs.length ? `，${errs.length} 个失败` : ''}`);
      if (r.unresolved?.length) toast(new Error(`${r.unresolved.length} 条关系找不到对应的知识点，未导入`));
    } catch (e) {
      toast(e);
    } finally {
      setBusy(false);
    }
  };
  const exportFile = (path, name) =>
    download(path, name).then((f) => f && toast(isDesktop() ? `已保存到 ${f}` : '已开始下载'), toast);
  const fileBackup = async () => {
    try {
      const r = await api.post('/backup/file');
      toast(`数据库已备份到 ${r.file}`);
    } catch (e) {
      toast(e);
    }
  };

  return (
    <div className="stack">
      <div className="card card-pad stack">
        <h2>导出</h2>
        <div className="row">
          <button className="btn" onClick={() => exportFile('/export/json', 'backup.json')}>
            完整备份（JSON）
          </button>
          <button className="btn" onClick={() => exportFile('/export/json?reviews=false', 'knowledge.json')}>
            仅知识内容（JSON）
          </button>
          <button className="btn" onClick={() => exportFile('/export/markdown', 'knowledge.md')}>
            知识内容（Markdown）
          </button>
          <button className="btn" onClick={() => exportFile('/export/reviews.csv', 'reviews.csv')}>
            复习记录（CSV）
          </button>
          <button className="btn" onClick={fileBackup}>
            备份数据库文件
          </button>
        </div>
        <p className="hint" style={{ margin: 0 }}>
          完整备份包含解题方法、辨析命题、训练记录、题目与作答历史、目录、知识点、卡片、记忆状态、复习记录和设置（不含 API 密钥与访问令牌）。仅知识内容包含题目、解答、方法与命题，不含作答和训练历史。图片需要另行备份 uploads 目录。
        </p>
      </div>
      <div className="card card-pad stack">
        <h2>导入</h2>
        <div className="field">
          <label>从 JSON 备份</label>
          <div className="row">
            <label className="btn">
              合并导入
              <input type="file" accept=".json,application/json" hidden disabled={busy} onChange={(e) => (importJson(e.target.files[0], false), (e.target.value = ''))} />
            </label>
            <label className="btn danger">
              完整恢复（覆盖）
              <input type="file" accept=".json,application/json" hidden disabled={busy} onChange={(e) => (importJson(e.target.files[0], true), (e.target.value = ''))} />
            </label>
          </div>
        </div>
        <div className="field">
          <label>从 Markdown 文件</label>
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <input className="input" style={{ maxWidth: 300 }} placeholder="默认目录，如 数学/高等数学（可选）" value={mdDir} onChange={(e) => setMdDir(e.target.value)} />
            <label className="btn">
              选择 .md 文件
              <input type="file" accept=".md,.markdown,text/markdown" multiple hidden disabled={busy} onChange={(e) => (importMd(e.target.files), (e.target.value = ''))} />
            </label>
          </div>
          <span className="hint">
            支持本系统导出的 Markdown（带 frontmatter，可一次导入多个知识点）；普通 Markdown 按一级标题（# 标题）拆分为多个知识点，"## 公式""## 证明""## 例题""## 易错点"等二级标题会自动识别为对应字段。
          </span>
        </div>
      </div>
    </div>
  );
}

function AuditLog() {
  const [actor, setActor] = useState('');
  const log = useLoad(() => api.get(`/audit?limit=300${actor ? `&actor=${encodeURIComponent(actor)}` : ''}`), [actor]);
  const actors = [...new Set((log.data || []).map((x) => x.actor))];
  return (
    <div className="card">
      <div className="card-head">
        <h3>操作日志</h3>
        <select className="select" style={{ width: 220 }} value={actor} onChange={(e) => setActor(e.target.value)}>
          <option value="">全部来源</option>
          {actors.map((a) => (
            <option key={a} value={a}>
              {a === 'owner' ? '本机（应用界面）' : a}
            </option>
          ))}
        </select>
      </div>
      <div className="table-wrap" style={{ maxHeight: 560, overflow: 'auto' }}>
        <table className="table">
          <thead>
            <tr>
              <th>时间</th>
              <th>来源</th>
              <th>操作</th>
              <th>详情</th>
            </tr>
          </thead>
          <tbody>
            {(log.data || []).map((r) => (
              <tr key={r.id}>
                <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(r.at, true)}</td>
                <td style={{ whiteSpace: 'nowrap' }}>{r.actor === 'owner' ? '本机' : r.actor}</td>
                <td style={{ whiteSpace: 'nowrap', color: r.action.startsWith('[拒绝]') ? 'var(--bad)' : undefined }}>{r.action.replace('/api/v1', '')}</td>
                <td className="small muted" style={{ wordBreak: 'break-all' }}>
                  {r.detail ? JSON.stringify(r.detail).slice(0, 200) : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {log.data && !log.data.length && <div className="empty">暂无记录</div>}
      </div>
    </div>
  );
}
