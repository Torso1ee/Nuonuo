// 前端 API 客户端
const BASE = '/api/v1';

export class ApiError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** 桌面应用中运行（窗口启动时注入） */
export const isDesktop = () => !!window.__KB_DESKTOP__;

async function request(method, path, body, { raw = false } = {}) {
  const isForm = body instanceof FormData;
  const headers = {};
  if (body && !isForm) headers['content-type'] = 'application/json';
  if (window.__KB_OWNER__) headers['x-kb-owner'] = window.__KB_OWNER__;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  if (raw) return res;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = Array.isArray(data?.details) ? data.details.map((d) => `${d.path}: ${d.message}`).join('；') : '';
    throw new ApiError(res.status, `${data?.error || `请求失败（${res.status}）`}${detail ? `：${detail}` : ''}`, data?.details);
  }
  return data;
}

export const api = {
  get: (p) => request('GET', p),
  post: (p, b) => request('POST', p, b || {}),
  put: (p, b) => request('PUT', p, b),
  patch: (p, b) => request('PATCH', p, b),
  del: (p) => request('DELETE', p),
  raw: (p) => request('GET', p, null, { raw: true }),
};

export const qs = (o) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') s.set(k, String(v));
  const str = s.toString();
  return str ? `?${str}` : '';
};

export async function uploadImage(file) {
  const fd = new FormData();
  fd.append('file', file);
  return request('POST', '/uploads', fd);
}

const EXPORT_KINDS = { '/export/json': 'json', '/export/json?reviews=false': 'json-content', '/export/markdown': 'markdown', '/export/reviews.csv': 'csv' };

/** 导出文件。桌面应用弹出系统"另存为"对话框，返回保存路径（取消时返回 null） */
export async function download(path, fallbackName) {
  if (isDesktop() && EXPORT_KINDS[path]) {
    const r = await api.post('/export/save', { kind: EXPORT_KINDS[path] });
    return r.file;
  }
  const res = await api.raw(path);
  if (!res.ok) throw new Error('导出失败');
  const name = decodeURIComponent((res.headers.get('content-disposition') || '').match(/filename="?([^"]+)"?/)?.[1] || fallbackName);
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return name;
}
