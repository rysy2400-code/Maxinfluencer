import assert from "node:assert/strict";
import { CampaignCreationAgent } from "../lib/agents/campaign-creation-agent.js";

const input = "三类创作者，Instagram、TikTok、YouTube 和 X，另希望投 Threads。".repeat(20);
const user = content => ({role:"user",content});
const assistant = content => ({role:"assistant",content});
const ctx = {sessionId:"dry-run",creationDraft:{budget:8000},previewToken:"stale"};
const agent = new CampaignCreationAgent({
  search:async()=>[],
  publish:async()=>assert.fail("must never publish during recovery"),
});
const calls = [];
const complete = {finish_reason:"stop",message:{content:JSON.stringify({patch:{
  markets:["SG","HK","ID","TH"],platform:["Instagram","TikTok","YouTube","X"],
  accountCategories:[{name:"学生"},{name:"办公"},{name:"财经"}],
}})}};
const partial = {finish_reason:"length",message:{content:'{"patch":{"budget":1}}'}};
const empty = {finish_reason:"length",message:{content:""}};
const responses = [empty,complete,partial,partial,complete,complete,complete];
const original = globalThis.fetch;
const env = {...process.env};
try {
  process.env.DEEPSEEK_MODEL="deepseek-v4.1-flash";
  process.env.DEEPSEEK_API_KEY="offline-fixture";
  process.env.DEEPSEEK_ENABLE_THINKING="1";
  globalThis.fetch = async (url,init)=>{
    calls.push(JSON.parse(init.body));
    return Response.json({choices:[responses.shift()],usage:{completion_tokens:4000}});
  };
  const r = await agent.process([user(input)],ctx);
  assert.equal(calls.length,2);
  assert.deepEqual(calls.map(c=>c.max_tokens),[8192,16384]);
  assert.equal(r.context.influencerProfile.accountCategories.length,3);
  assert.match(r.reply,/Threads/);
  assert.match(r.reply,/佣金/);
  assert.doesNotMatch(r.reply,/DeepSeek|usage|finish_reason|cost/);
  const fail = await agent.process([user(input)],ctx);
  assert.equal(calls.length,4);
  assert.match(fail.reply,/重试/);
  assert.equal(fail.context.previewToken,null);
  assert.deepEqual(fail.context.creationDraft,ctx.creationDraft);
  assert.equal(fail.context.pendingCreationInput,input);
  const retry = await agent.process([assistant(fail.reply),user("重试")],fail.context);
  assert.equal(retry.context.pendingCreationInput,null);
  await agent.process([user(input),assistant("DeepSeek API 返回空 content（finish_reason=length）"),user("重试")],ctx);
  await agent.process([user(input),user("重试")],ctx);
  assert.equal(calls.length,7);
  for(const body of calls){
    assert.equal(body.reasoning.enabled,false);
    assert.equal(body.thinking.type,"disabled");
    assert.equal(JSON.parse(body.messages.at(-1).content).input,input);
  }
} finally {
  globalThis.fetch=original;
  for (const k of ["DEEPSEEK_MODEL","DEEPSEEK_API_KEY","DEEPSEEK_ENABLE_THINKING"]) {
    if(env[k]===undefined) delete process.env[k]; else process.env[k]=env[k];
  }
}
console.log("Campaign intake truncation, retry and draft protection passed");
