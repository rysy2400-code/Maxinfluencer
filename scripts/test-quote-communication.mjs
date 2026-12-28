import assert from "node:assert/strict";
import test from "node:test";
import { quoteCommunication as timeline } from "../lib/execution/quote-communication.js";
const at = "2026-12-21T10:45:23Z";
const sentAt = "2026-12-21T10:45:24Z";
const event = { id: 42, emailId: "123", status: "counter", applied: true, at, sentAt,
  body: "in exchange for a complimentary product", ceiling: 0, fee: 215,
  options: [{ amountUsd: 215, currency: "EUR", reason: "€200（约合 $215）" }] };
const response = { id: 43, emailId: "124", status: "closed", at: "2026-12-21T12:49:33Z",
  applied: true, fee: null, ceiling: 0, options: [] };
const legacy = { role: "influencer", source: "advertiser_agent_event", currency: "EUR", amount: 215 };
test("historical option, duplicate notes and stale closure price", () => {
  const history = [{...legacy,type:"option",sourceEventId:123}, ...[42,42,43].map(sourceEventId=>({...legacy,sourceEventId}))];
  const before = structuredClone(history);
  const items = timeline(history,[event,{...response,reply:"I would be open for it, however, it depends on quantity."}]);
  assert.deepEqual(items.map(i=>[i.role,i.type,i.amount]),[
    ["influencer","quote_submitted",200],["advertiser","counter",null],
    ["influencer","counter_reply",undefined],["system","budget_closed",undefined]]);
  assert.equal(items[0].amountUsd,215);
  assert.equal(items[1].automatic,true);
  assert.deepEqual(history,before);
});
test("cash counter, later price and explicit decline",()=>{
  const cash = {...event,ceiling:150,body:"maximum fee for this collaboration is USD $150."};
  const items = timeline([], [cash,{...response,fee:200}]);
  assert.deepEqual(items.map(i=>i.type),["quote_submitted","counter","counter","budget_closed"]);
  assert.equal(items[1].amount,150);
  assert.equal(items[2].amount,200);
  assert.equal(timeline([], [{...response,reply:"No thank you"}])[0].type,"counter_declined");
});
test("draft, different amount, unrelated outbound and repeated processing",()=>{
  for (const change of [{sentAt:null},{body:"Thanks"},{ceiling:30,body:"maximum fee for this collaboration is USD $300."}]) {
    assert.equal(timeline([], [{...event,...change}]).length,1);
  }
  assert.deepEqual(timeline([], [event,event,{...response,emailId:event.emailId}]).map(i=>i.type),
    ["quote_submitted","counter","budget_closed"]);
});
test("accepted exchange and conflicting cash terms",()=>{
  const accept = {...response,status:"accepted",fee:0};
  assert.equal(timeline([], [accept])[0].type,"counter_accepted");
  assert.equal(timeline([], [{...accept,reply:"I could do it for $100USD."}])[0].amount,100);
  assert.equal(timeline([], [{...accept,reply:"I accept your offer at USD 120."}])[0].amount,120);
});
test("manual counter remains manual and ambiguous converted prices use USD",()=>{
  const manual = {role:"advertiser",type:"counter",amount:150,currency:"EUR",at};
  const items=timeline([manual,{...legacy,type:"option",at:sentAt}],[]);
  assert.deepEqual(items[0],manual);
  assert.equal(items[1].type,"counter");
  assert.equal(items[1].currency,"USD");
});
