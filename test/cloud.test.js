import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BIN, OWNER, freePort } from './helpers.js';
import { projectConfig, reviewPlan, reviewQueue, renderField } from '../web/src/cloud/model.js';

test('daily plan uses the desktop budget, day boundary and exact order', () => {
  const now = new Date('2026-12-21T06:00:00Z');
  const cards = Array.from({length:114},(_,i)=>({card_id:i+1,kp_id:1,state:i<73?2:0,
    created_at:'2026-12-01',due:i>=67 && i<73?'2026-12-21T23:00:00Z':'2026-12-20T12:00:00Z'}));
  const row = {snapshot:{points:[{id:1}],cards},events:[]};
  assert.equal(reviewQueue(row,now).length,108);
  const queue = Array.from({length:65},(_,i)=>73-i);
  row.snapshot.daily={queue,capacity:65,newLeft:200,fullCapacity:65,newLimit:200,
    start:'2026-12-21T04:00:00Z',end:'2026-12-22T04:00:00Z',done:0,minutes:60};
  const plan = reviewPlan(row,now);
  assert.deepEqual(plan.queue.map(c=>c.card_id),queue);
  assert.equal(plan.deferred,8);
  assert.equal(plan.unplanned,41);
  const tomorrow=reviewPlan(row,new Date(row.snapshot.daily.end));
  assert.equal(tomorrow.estimated,true);
  assert.equal(tomorrow.queue.length,65);
});

test('cloud configuration accepts only hosted projects and publishable keys', () => {
  const url = 'https://abcdefghijklmnopqrst.supabase.co';
  assert.equal(projectConfig(url+'/', 'sb_publishable_test').url, url);
  assert.throws(() => projectConfig(url, 'sb_secret_test'));
  assert.throws(() => projectConfig(url+'.example.com', 'sb_publishable_test'));
});

test('cloud ratings move a card out of the due queue without changing the snapshot', () => {
  const at = '2026-01-01T00:00:00Z';
  const row = { snapshot:{ points:[{id:1,title:'test',retention:0.9}],
    cards:[{card_id:1,kp_id:1,created_at:at,due:at,last_review:null,state:0}] }, events:[] };
  const [card] = reviewQueue(row, new Date(at));
  assert.equal(renderField('{{kp.title}}',card.point),'test');
  row.events.push({card:1,created:at,rating:3,at});
  assert.equal(reviewQueue(row, new Date(at)).length,0);
  assert.equal(row.snapshot.cards[0].state,0);
});

test('desktop snapshot feeds web review and accepts a rating exactly once', async t => {
  const port = await freePort();
  const dir = await mkdtemp(join(tmpdir(), 'nuonuo-cloud-'));
  const env = { ...process.env, KB_DATA_DIR: dir, KB_PORT: String(port), KB_OWNER_TOKEN: OWNER };
  delete env.KB_NO_SEED;
  const proc = spawn(BIN, ['--server'], {
    env,
    windowsHide: true,
  });
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      const closed = once(proc, 'close');
      proc.kill();
      await closed;
    }
    await rm(dir, { recursive: true, maxRetries: 3 });
  });
  const root = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 50; i++) {
    try { await fetch(root); break; }
    catch { await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  const exchange = async (body, token = OWNER) => {
    const response = await fetch(root + '/api/v1/cloud/exchange', {
      method: 'POST', headers: { 'x-kb-owner': token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!token) return response.status;
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal(await exchange({ events: [] }, ''), 401);
  const { snapshot, library } = await exchange({ events: [] });
  const desktopPlan = async () => (await fetch(root + '/api/v1/review/plan', {headers:{'x-kb-owner':OWNER}})).json();
  assert.deepEqual(snapshot.daily.queue, (await desktopPlan()).queue.map(c=>c.card_id));
  const [card] = reviewQueue({ snapshot, events: [] }, new Date());
  assert.ok(card);
  const events = [{ id: crypto.randomUUID(), card: card.card_id, created: card.created_at,
    rating: 3, at: new Date().toISOString() }];
  const pending = reviewPlan({ snapshot, events }, new Date());
  assert.equal(pending.done,1);
  assert.equal((await exchange({ library, events })).applied, 1);
  const retry = await exchange({ library, events });
  assert.equal(retry.applied, 0);
  const actual = await desktopPlan();
  assert.equal(retry.snapshot.daily.done,actual.done.reviews);
  assert.equal(pending.queue.length, actual.counts.remaining);
  assert.deepEqual(retry.snapshot.daily.queue, actual.queue.map(c=>c.card_id));
  assert.equal(retry.snapshot.cards.find(c => c.card_id === card.card_id).reps, card.reps + 1);
});
