import test from 'node:test';
import assert from 'node:assert/strict';
import { chapters, practiceList } from '../web/src/lib/studyMap.js';

const point = (id, directory_id, score, pending_questions = 0) => ({
  id, directory_id, pending_questions,
  mastery:{ cards:score === null ? 0 : 1, reviewed_cards:score > 0 ? 1 : 0, mastery:score || 0, lapses:0 },
});

test('章节按知识点加权，区分未学、无卡片和未归类，隐藏空目录', () => {
  const roots = [{id:1,children:[{id:2,children:[]},{id:3,children:[]}]}];
  const items = [point(1,1,0.9),point(2,2,0.6),point(3,2,0),point(4,2,null),point(5,null,0.8)];
  const [root, other] = chapters(roots,items);
  assert.equal(root.score,50);
  assert.equal(root.learned,2);
  assert.equal(root.weak,1);
  assert.equal(root.children.length,1);
  assert.equal(root.children[0].count,3);
  assert.deepEqual(other.items,[items[4]]);
});

test('已关联错题优先，按掌握度排列，只有前置关系提供学习路径', () => {
  const nodes = [point(1,1,0.75),point(2,1,0.45),point(3,1,0.95,2),point(4,1,0),point(5,1,0.1)];
  const rows = practiceList(nodes, [
    {source_id:1,target_id:3,type:'prerequisite_of'},
    {source_id:4,target_id:3,type:'confused_with'},
  ]);
  assert.deepEqual(rows.map(r=>r.node.id),[3,5,2]);
  assert.deepEqual(rows[0].before,[nodes[0]]);
});
