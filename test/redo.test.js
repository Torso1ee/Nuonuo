import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRedoIds } from '../web/src/pages/redo.js';

test('连续重做从第一页开始，跨页保留筛选条件、顺序并去重', async () => {
  const ids = Array.from({ length: 207 }, (_, i) => 500 - i);
  const items = ids.map(id => ({ id }));
  items.splice(100, 0, items[99]);
  const filters = { status:'mistakes', kp_id:'7', mistake:'计算错误', q:'函数 + 导数' };
  const offsets = [];
  const queue = await loadRedoIds({ ...filters, offset:40 }, async path => {
    const { offset, limit, ...query } = Object.fromEntries(new URL(path, 'http://localhost').searchParams);
    assert.deepEqual(query, filters);
    offsets.push(Number(offset));
    return { total:items.length, items:items.slice(+offset, +offset + Number(limit)) };
  });
  assert.deepEqual(offsets, [0,100,200]);
  assert.deepEqual(queue, ids);
});

test('没有到期题时重做队列为空，不会补入其他题目', async () => {
  const queue = await loadRedoIds({}, async path => {
    assert.match(path, /status=due/);
    return { total:0, items:[] };
  });
  assert.deepEqual(queue, []);
});
