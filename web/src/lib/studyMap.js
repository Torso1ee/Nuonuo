// A chapter's score gives each knowledge point with enabled cards equal weight.
export function summarize(nodes) {
  let sum = 0, rated = 0, learned = 0, weak = 0;
  for (const n of nodes) {
    if (n.mastery.cards) {
      sum += n.mastery.mastery;
      rated++;
    }
    if (n.mastery.reviewed_cards) learned++;
    if (needsPractice(n)) weak++;
  }
  return { score: rated ? Math.round(100 * sum / rated) : null, learned, weak, count: nodes.length };
}

export function needsPractice(n) {
  return n.pending_questions > 0 || (n.mastery.reviewed_cards > 0 && n.mastery.mastery < 0.75);
}

export function chapters(roots, nodes) {
  const byDir = new Map();
  for (const n of nodes) {
    if (!byDir.has(n.directory_id)) byDir.set(n.directory_id, []);
    byDir.get(n.directory_id).push(n);
  }
  function build(dir) {
    const items = byDir.get(dir.id) || [];
    const children = dir.children.map(build).filter(d => d.all.length);
    const all = items.concat(children.flatMap(d => d.all));
    return { id:dir.id, name:dir.name, items, children, all, ...summarize(all) };
  }
  return [...roots, {id:null, name:'未归类', children:[]}].map(build).filter(d => d.count);
}

export function practiceList(nodes, edges) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const prerequisites = new Map();
  for (const e of edges) {
    if (e.type !== 'prerequisite_of' || !byId.has(e.source_id)) continue;
    if (!prerequisites.has(e.target_id)) prerequisites.set(e.target_id, []);
    prerequisites.get(e.target_id).push(byId.get(e.source_id));
  }
  return nodes.filter(needsPractice)
    .sort((a,b) => b.pending_questions - a.pending_questions || a.mastery.mastery - b.mastery.mastery ||
      b.mastery.lapses - a.mastery.lapses || a.id - b.id)
    .map(node => ({ node, before: prerequisites.get(node.id) || [] }));
}
