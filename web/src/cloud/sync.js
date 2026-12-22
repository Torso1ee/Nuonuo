import { api } from '../api.js';

export const bucketName = 'nuonuo-images';
export const imagePath = /^\/uploads\/([a-zA-Z0-9_-]+\.(?:png|jpe?g|webp|gif|bmp|svg))$/i;

export function imageNames(snapshot) {
  const names = new Set();
  for (const item of [...snapshot.points, ...snapshot.cards]) {
    for (const value of Object.values(item)) {
      if (typeof value !== 'string') continue;
      for (const match of value.matchAll(/!\[[^\]]*\]\(\s*<?(\/uploads\/[^\s)>]+)/g)) {
        const name = imagePath.exec(match[1])?.[1];
        if (name) names.add(name);
      }
    }
  }
  return [...names].sort();
}

async function uploadImages(client, owner, library, snapshot, previous) {
  const bucket = client.storage.from(bucketName);
  const known = new Set(previous);
  const images = imageNames(snapshot);
  for (const name of images) {
    if (known.has(name)) continue;
    const response = await fetch('/uploads/' + name, {redirect:'error'});
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) throw Error('本机图片不可用：' + name);
    const path = [owner, library, name].join('/');
    const { error } = await bucket.upload(path, await response.blob(), {upsert:false});
    if (error && String(error.statusCode) !== '409') throw Error('图片上传失败：' + error.message);
  }
  return images;
}

// PostgreSQL jsonb and SQLite return object fields in different orders.
export function snapshotKey(snapshot) {
  const { published, ...content } = snapshot;
  return JSON.stringify(content, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v);
}

export async function readLibrary(client, owner, cached) {
  const {data} = await client.from('nuonuo_library')
    .select(cached ? 'revision' : '*').eq('owner_id',owner).maybeSingle().throwOnError();
  if (!cached || !data) return data;
  return data.revision === cached.revision ? cached : readLibrary(client, owner);
}

export async function exchange(client, owner, old, options) {
  if (options.auto && (!old || old.library !== options.auto)) throw Error('云端知识库已变更，请手动检查绑定');
  const { snapshot, library, applied, skipped } = await api.post('/cloud/exchange', {
    library:old?.library, events:old?.events || [],
  });
  if (options.auto && old.snapshot.points.length && !snapshot.points.length) throw Error('本机知识库为空，已暂停自动发布');
  const previous = old?.snapshot.images || [];
  const referenced = new Set(imageNames(snapshot));
  snapshot.images = options.images ? await uploadImages(client, owner, library, snapshot, previous)
    : previous.filter(name => referenced.has(name));
  if (old && !old.events.length && snapshotKey(snapshot) === snapshotKey(old.snapshot)) return old;
  const table = client.from('nuonuo_library');
  const values = { owner_id:owner, library, snapshot, events:[], revision:(old?.revision || 0)+1 };
  const write = old ? table.update(values).eq('owner_id',owner).eq('revision',old.revision) : table.insert(values);
  const { data } = await write.select('revision').maybeSingle().throwOnError();
  if (!data) throw Error('同步期间收到新评分，请重试。已接收的评分会自动去重。');
  options.report(applied, skipped);
  return values;
}
