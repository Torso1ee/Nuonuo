// 开放接口的认证、授权与操作日志
import crypto from 'node:crypto';
import { all, get, run, nowIso } from '../db.js';
import { HttpError } from './settings.js';

export const SCOPES = {
  read: '读取知识库、目录、掌握度和复习任务',
  write: '创建和修改知识点、目录，提交复习结果',
  delete: '删除知识点、目录和卡片',
};

const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');

export function createToken({ name, scopes = ['read'] }) {
  name = String(name || '').trim();
  if (!name) throw new HttpError(400, '令牌名称不能为空');
  const valid = [...new Set(scopes)].filter((s) => s in SCOPES);
  if (!valid.length) throw new HttpError(400, '至少选择一个权限');
  const token = `kb_${crypto.randomBytes(24).toString('base64url')}`;
  const r = run('INSERT INTO api_tokens(name, token_hash, prefix, scopes) VALUES(?,?,?,?)', name, hash(token), token.slice(0, 10), valid.join(','));
  audit({ actor: 'owner', action: 'token.create', target: `token:${r.lastInsertRowid}`, detail: { name, scopes: valid } });
  return { id: Number(r.lastInsertRowid), name, scopes: valid, token };
}

export function listTokens() {
  return all('SELECT id, name, prefix, scopes, created_at, last_used_at, revoked FROM api_tokens ORDER BY id DESC').map((t) => ({ ...t, scopes: t.scopes.split(','), revoked: !!t.revoked }));
}

export function revokeToken(id) {
  run('UPDATE api_tokens SET revoked = 1 WHERE id = ?', id);
  audit({ actor: 'owner', action: 'token.revoke', target: `token:${id}` });
  return { revoked: id };
}

export function audit({ actor, action, target = null, detail = null }) {
  run('INSERT INTO audit_log(actor, action, target, detail) VALUES(?,?,?,?)', actor, action, target, detail ? JSON.stringify(detail).slice(0, 4000) : null);
}

export function listAudit({ limit = 200, actor } = {}) {
  const rows = actor
    ? all('SELECT * FROM audit_log WHERE actor = ? ORDER BY id DESC LIMIT ?', actor, Number(limit))
    : all('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?', Number(limit));
  return rows.map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * 认证中间件：
 * 1) 外部工具：Authorization: Bearer <令牌>，按令牌权限授权；
 * 2) 本机网页界面：仅允许来自本机且浏览器标记为同源的请求（Sec-Fetch-Site: same-origin），视为所有者。
 */
export function authenticate(req, _res, next) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) {
    const t = get('SELECT * FROM api_tokens WHERE token_hash = ? AND revoked = 0', hash(h.slice(7).trim()));
    if (!t) return next(new HttpError(401, '访问令牌无效或已撤销'));
    run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', nowIso(), t.id);
    req.actor = { kind: 'token', id: t.id, name: `token:${t.name}`, scopes: new Set(t.scopes.split(',')) };
    return next();
  }
  const local = LOOPBACK.has(req.socket.remoteAddress);
  const sameOrigin = req.headers['sec-fetch-site'] === 'same-origin';
  // 校验 Host，防止 DNS 重绑定攻击（恶意网站把自己的域名解析到 127.0.0.1）
  const hostOk = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '');
  if (local && sameOrigin && hostOk) {
    req.actor = { kind: 'owner', name: 'owner', scopes: new Set(Object.keys(SCOPES)) };
    return next();
  }
  next(new HttpError(401, '需要认证：请在请求头中提供 Authorization: Bearer <访问令牌>'));
}

export const requireScope = (scope) => (req, _res, next) =>
  req.actor?.scopes.has(scope) ? next() : next(new HttpError(403, `权限不足：此操作需要"${scope}"权限（${SCOPES[scope]}）`));

export const ownerOnly = (req, _res, next) => (req.actor?.kind === 'owner' ? next() : next(new HttpError(403, '此操作仅允许在本机网页界面中进行')));
