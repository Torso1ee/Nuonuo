import { clock } from './time.js';
import { useEffect, useState } from 'react';
import { NavLink, Route, Routes, useNavigate, useLocation } from 'react-router-dom';
import { api } from './api.js';
import { setDisplayZone, Icon, MetaContext, useLoad, ErrorBox } from './components/ui.jsx';
import Today from './pages/Today.jsx';
import Knowledge from './pages/Knowledge.jsx';
import Training from './pages/Training.jsx';
import Questions from './pages/Questions.jsx';
import Graph from './pages/Graph.jsx';
import Review from './pages/Review.jsx';
import Stats from './pages/Stats.jsx';
import Settings from './pages/Settings.jsx';
import Cloud from './cloud/Cloud.jsx';

/** 每日复习提醒：页面打开期间，到点且仍有待复习卡片时提醒一次 */
function useReminder(navigate) {
  const [banner, setBanner] = useState(null);
  useEffect(() => {
    const check = async () => {
      try {
        const s = await api.get('/settings');
        if (!s.reminder_enabled) return;
        const now = clock(s.resolved_time_zone).format(new Date());
        if (now.slice(11,16) < s.reminder_time) return;
        const key = 'kb-reminded-' + now.slice(0,10);
        let reminded = false;
        try {
          reminded = !!localStorage.getItem(key);
        } catch {
          /* 存储不可用时每次都提醒 */
        }
        if (reminded) return;
        const plan = await api.get('/review/plan');
        if (!plan.counts.remaining) return;
        const msg = `今天还有 ${plan.counts.remaining} 张卡片待复习，预计 ${plan.estimated_minutes} 分钟。`;
        setBanner(msg);
        // 桌面应用由后端发送系统通知；浏览器中才使用网页通知
        if (!window.__KB_DESKTOP__ && 'Notification' in window && Notification.permission === 'granted') {
          const n = new Notification('该复习了', { body: msg });
          n.onclick = () => {
            window.focus();
            navigate('/review');
          };
        }
        try {
          localStorage.setItem(key, '1');
        } catch {
          /* 忽略 */
        }
      } catch {
        /* 忽略提醒检查失败 */
      }
    };
    check();
    const t = setInterval(check, 60000);
    return () => clearInterval(t);
  }, [navigate]);
  return [banner, setBanner];
}

export default function App() {
  const meta = useLoad(async () => {
    const data = await api.get('/meta');
    setDisplayZone(data.time_zone);
    return data;
  }, []);
  const navigate = useNavigate();
  const loc = useLocation();
  const [banner, setBanner] = useReminder(navigate);
  const [due, setDue] = useState(null);

  useEffect(() => {
    let active = true, timer;
    const rollover = () => window.dispatchEvent(new Event('nuonuo:reviews'));
    const refresh = () => api.get('/review/plan').then(p => {
      if (!active) return;
      setDue(p.counts.remaining);
      clearTimeout(timer);
      timer = setTimeout(rollover, Math.max(1000, Date.parse(p.day_end) - Date.now() + 100));
    }, () => { if (active) timer = setTimeout(rollover, 60000); });
    refresh();
    window.addEventListener('nuonuo:reviews', refresh);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener('nuonuo:reviews', refresh);
    };
  }, [loc.pathname]);

  if (meta.error)
    return (
      <div className="page">
        <ErrorBox error={meta.error} />
        <p className="muted">请确认后端服务已启动（npm run dev 或 npm start），并通过本机地址访问。</p>
      </div>
    );
  if (!meta.data) return null;

  const inReview = loc.pathname.startsWith('/review');
  return (
    <MetaContext.Provider value={{ ...meta.data, reload: meta.reload }}>
      <div className="app">
        {!inReview && (
          <nav className="nav" aria-label="主导航">
            <div className="brand">
              <img className="brand-mark" src="/icon.png" alt="" />
              <div>
                知识记忆
                <small>智能复习系统</small>
              </div>
            </div>
            <NavLink to="/" end>
              <Icon name="today" /> 今日
              {due > 0 && <span className="badge-count">{due}</span>}
            </NavLink>
            <NavLink to="/kb">
              <Icon name="book" /> 知识库
            </NavLink>
            <NavLink to="/questions">
              <Icon name="edit" /> 题库与错题
            </NavLink>
            <NavLink to="/training">
              <Icon name="brain" /> 方法与辨析
            </NavLink>
            <NavLink to="/graph">
              <Icon name="graph" /> 知识图谱
            </NavLink>
            <NavLink to="/stats">
              <Icon name="chart" /> 学习统计
            </NavLink>
            <NavLink to="/settings">
              <Icon name="settings" /> 设置
            </NavLink>
            <div className="nav-spacer" />
            <button className="btn primary" onClick={() => navigate('/kb/new')}>
              <Icon name="plus" /> 新建知识点
            </button>
          </nav>
        )}
        <main className="main">
          {banner && !inReview && (
            <div className="banner">
              <Icon name="bell" />
              <span>{banner}</span>
              <span className="spacer" />
              <button className="btn sm primary" onClick={() => (setBanner(null), navigate('/review'))}>
                开始复习
              </button>
              <button className="btn sm ghost" onClick={() => setBanner(null)}>
                稍后
              </button>
            </div>
          )}
          <Cloud desktop reviewing={inReview} timeZone={meta.data.time_zone}>
          <Routes>
            <Route path="/" element={<Today />} />
            <Route path="/kb/*" element={<Knowledge />} />
            <Route path="/questions/:id?" element={<Questions key={loc.pathname} />} />
            <Route path="/training" element={<Training />} />
            <Route path="/graph" element={<Graph />} />
            <Route path="/review" element={<Review />} />
            <Route path="/stats" element={<Stats />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="*" element={<div className="page empty">页面不存在</div>} />
          </Routes>
          </Cloud>
        </main>
      </div>
    </MetaContext.Provider>
  );
}
