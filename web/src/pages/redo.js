import { api, qs } from '../api.js';

// Freeze IDs before saving any answers. Each save can reorder or shrink the list.
export async function loadRedoIds({ status, q, mistake, kp_id }, get = api.get) {
  if (!['pending', 'due', 'mistakes'].includes(status)) status = 'due';
  const ids = new Set();
  let offset = 0;
  while (true) {
    const page = await get('/questions' + qs({ status, q, mistake, kp_id, offset, limit: 100 }));
    for (const item of page.items) ids.add(item.id);
    offset += page.items.length;
    if (!page.items.length || offset >= page.total) return [...ids];
  }
}
