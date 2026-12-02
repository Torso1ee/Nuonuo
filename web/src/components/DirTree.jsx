// 多级目录树：展开/折叠、拖拽排序与移动、把知识点拖入目录
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Icon, useDialog, useToast } from './ui.jsx';

const loadOpen = () => {
  try {
    return new Set(JSON.parse(localStorage.getItem('kb-tree-open') || '[]'));
  } catch {
    return new Set();
  }
};

export default function DirTree({ tree, selected, onSelect, onChanged }) {
  const [open, setOpen] = useState(loadOpen);
  const [drop, setDrop] = useState(null); // { id, pos }
  const toast = useToast();
  const dialog = useDialog();

  useEffect(() => {
    try {
      localStorage.setItem('kb-tree-open', JSON.stringify([...open]));
    } catch {
      /* 忽略 */
    }
  }, [open]);

  const toggle = (id) => setOpen((s) => {
    const n = new Set(s);
    n.has(id) ? n.delete(id) : n.add(id);
    return n;
  });

  const addChild = async (parent) => {
    const name = await dialog.prompt(parent ? `在"${parent.name}"下新建子目录` : '新建顶层目录', { title: '新建目录', placeholder: '目录名称' });
    if (!name) return;
    try {
      const d = await api.post('/directories', { name, parent_id: parent?.id ?? null });
      if (parent) setOpen((s) => new Set(s).add(parent.id));
      onChanged();
      onSelect(d.id);
    } catch (e) {
      toast(e);
    }
  };
  const rename = async (n) => {
    const name = await dialog.prompt('目录名称', { title: '重命名目录', defaultValue: n.name });
    if (!name || name === n.name) return;
    try {
      await api.patch(`/directories/${n.id}`, { name });
      onChanged();
    } catch (e) {
      toast(e);
    }
  };
  const remove = async (n) => {
    const ok = await dialog.confirm(
      <>
        删除目录"<b>{n.name}</b>"及其所有子目录？
        <br />
        <span className="muted small">其中的 {n.count} 个知识点将移动到上级目录，不会被删除。</span>
      </>,
      { title: '删除目录', okText: '删除', danger: true },
    );
    if (!ok) return;
    try {
      await api.del(`/directories/${n.id}?mode=move`);
      if (selected === n.id) onSelect(null);
      onChanged();
    } catch (e) {
      toast(e);
    }
  };

  const onDragOver = (e, n) => {
    const types = e.dataTransfer.types;
    if (!types.includes('application/x-kb-dir') && !types.includes('application/x-kb-kp')) return;
    e.preventDefault();
    if (types.includes('application/x-kb-kp')) return setDrop({ id: n.id, pos: 'inside' });
    const r = e.currentTarget.getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    setDrop({ id: n.id, pos: y < 0.25 ? 'before' : y > 0.75 ? 'after' : 'inside' });
  };
  const onDrop = async (e, n) => {
    e.preventDefault();
    const pos = drop?.pos || 'inside';
    setDrop(null);
    try {
      const kp = e.dataTransfer.getData('application/x-kb-kp');
      if (kp) {
        const ids = JSON.parse(kp);
        await api.post('/knowledge/move', { ids, directory_id: n.id });
        toast(`已移动到"${n.name}"`);
      } else {
        const id = Number(e.dataTransfer.getData('application/x-kb-dir'));
        if (!id || id === n.id) return;
        await api.post(`/directories/${id}/move`, { target_id: n.id, position: pos });
        if (pos === 'inside') setOpen((s) => new Set(s).add(n.id));
      }
      onChanged();
    } catch (err) {
      toast(err);
    }
  };

  const render = (nodes, depth) =>
    nodes.map((n) => (
      <div key={n.id}>
        <div
          className={`tree-item ${selected === n.id ? 'active' : ''} ${drop?.id === n.id ? `drop-${drop.pos}` : ''}`}
          style={{ paddingLeft: 6 + depth * 14 }}
          onClick={() => onSelect(n.id)}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData('application/x-kb-dir', String(n.id));
            e.dataTransfer.effectAllowed = 'move';
          }}
          onDragOver={(e) => onDragOver(e, n)}
          onDragLeave={() => setDrop((d) => (d?.id === n.id ? null : d))}
          onDrop={(e) => onDrop(e, n)}
          title={n.name}
        >
          <button
            className={`caret ${open.has(n.id) ? 'open' : ''}`}
            style={{ visibility: n.children.length ? 'visible' : 'hidden' }}
            onClick={(e) => {
              e.stopPropagation();
              toggle(n.id);
            }}
            aria-label={open.has(n.id) ? '折叠' : '展开'}
          >
            <Icon name="caret" size={12} />
          </button>
          <span className="name">{n.name}</span>
          <span className="count">{n.count || ''}</span>
          <span className="actions" style={{ marginLeft: 'auto' }}>
            <button onClick={(e) => (e.stopPropagation(), addChild(n))} title="新建子目录" aria-label="新建子目录">
              <Icon name="plus" size={13} />
            </button>
            <button onClick={(e) => (e.stopPropagation(), rename(n))} title="重命名" aria-label="重命名">
              <Icon name="edit" size={13} />
            </button>
            <button onClick={(e) => (e.stopPropagation(), remove(n))} title="删除" aria-label="删除">
              <Icon name="trash" size={13} />
            </button>
          </span>
        </div>
        {open.has(n.id) && n.children.length > 0 && render(n.children, depth + 1)}
      </div>
    ));

  return (
    <div className="tree">
      <div className="row-between" style={{ padding: '4px 6px 4px 12px' }}>
        <span className="tree-section" style={{ padding: 0 }}>
          目录
        </span>
        <button className="btn ghost icon" onClick={() => addChild(null)} title="新建顶层目录" aria-label="新建顶层目录">
          <Icon name="plus" size={14} />
        </button>
      </div>
      {render(tree.roots, 0)}
      {!tree.roots.length && <div className="small faint" style={{ padding: '6px 12px' }}>还没有目录，点击 + 创建</div>}
      <div
        className={`tree-item ${drop?.id === 'root' ? 'drop-inside' : ''}`}
        style={{ marginTop: 4, color: 'var(--text-3)', fontSize: 12, minHeight: 26 }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('application/x-kb-dir')) {
            e.preventDefault();
            setDrop({ id: 'root' });
          }
        }}
        onDragLeave={() => setDrop(null)}
        onDrop={async (e) => {
          e.preventDefault();
          setDrop(null);
          const id = Number(e.dataTransfer.getData('application/x-kb-dir'));
          if (!id) return;
          try {
            await api.post(`/directories/${id}/to-root`);
            onChanged();
          } catch (err) {
            toast(err);
          }
        }}
      >
        <span style={{ paddingLeft: 22 }}>拖到这里移到顶层</span>
      </div>
    </div>
  );
}
