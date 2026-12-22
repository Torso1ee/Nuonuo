import test from 'node:test';
import assert from 'node:assert/strict';
import { exchange, imageNames, readLibrary, snapshotKey } from '../web/src/cloud/sync.js';
import { api } from '../web/src/api.js';

const snapshot = {
  published:'yesterday',
  points:[{ title:'one', content:'![img](/uploads/123-abcd.jpg)' }],
  cards:[{ prompt:'![](/uploads/123-abcd.jpg) ![](/uploads/two.webp "hint")' }],
  images:[],
};
const old = {owner_id:'owner',library:'abc',revision:5,snapshot,events:[]};

test('images must be referenced local files and are deduplicated', () => {
  assert.deepEqual(imageNames({...snapshot, cards:[...snapshot.cards,
    {answer:'![](https://other/uploads/x.jpg) ![](/uploads/../passwd.jpg) ![](/uploads/secret.txt)'}]}),
    ['123-abcd.jpg','two.webp']);
});

test('snapshot comparison ignores timestamps and jsonb key order but detects edits', () => {
  assert.equal(snapshotKey(snapshot),snapshotKey({images:[],cards:snapshot.cards,points:snapshot.points,published:'today'}));
  assert.notEqual(snapshotKey(snapshot),snapshotKey({...snapshot, cards:[]}));
});

test('poll requests revision only and downloads the snapshot only on change', async () => {
  const columns = [];
  let revision = 5;
  const db = {from(){return this;}, select(c){columns.push(c);return this;}, eq(){return this;}, maybeSingle(){return this;},
    throwOnError(){return {data:columns.at(-1)==='revision'?{revision}:{...old,revision}};}};
  assert.equal(await readLibrary(db,'owner',old),old);
  revision++;
  assert.equal((await readLibrary(db,'owner',old)).revision,6);
  assert.deepEqual(columns,['revision','revision','*']);
});

test('auto sync refuses library change, skips unmodified data and guards against empty upload', async t => {
  const local = {library:'abc',snapshot:{...snapshot,published:'now'}};
  const post = t.mock.method(api,'post',async()=>structuredClone(local));
  const options = {auto:'abc',images:false};
  await assert.rejects(exchange({},'owner',null,options),/变更/);
  await assert.rejects(exchange({},'owner',{...old,library:'another'},options),/变更/);
  assert.equal(post.mock.callCount(),0);
  assert.equal(await exchange({},'owner',old,options),old);
  local.snapshot.points=[];
  await assert.rejects(exchange({},'owner',old,options),/为空/);
});

test('image publication is opt-in and a stale write does not clear pending ratings', async t => {
  t.mock.method(api,'post',async()=>({library:'abc',snapshot:structuredClone(snapshot)}));
  const uploaded = [];
  t.mock.method(globalThis,'fetch',async path=>new Response('sample',{headers:{'content-type':'image/png'}}));
  const db = {storage:{from:()=>({upload:async path=>{uploaded.push(path);return {error:null};}})},
    from(){return this;},update(){return this;},eq(){return this;},select(){return this;},maybeSingle(){return this;},
    throwOnError(){return {data:null};}};
  const pending = {...old,events:[{rating:3}]};
  await assert.rejects(exchange(db,'owner',pending,{images:false}),/重试/);
  assert.deepEqual(uploaded,[]);
  await assert.rejects(exchange(db,'owner',pending,{images:true}),/重试/);
  assert.deepEqual(uploaded,['owner/abc/123-abcd.jpg','owner/abc/two.webp']);
  assert.equal(pending.events.length,1);
});
