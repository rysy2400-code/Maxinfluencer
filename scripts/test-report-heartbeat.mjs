import assert from "node:assert/strict";
import test from "node:test";
import { isReportDue, sendDueReport, previousDay, usesDailyProgress } from "../lib/heartbeat/report-heartbeat.js";
import { generateExecutionReport, formatDailyProgress } from "../lib/heartbeat/report-skill.js";
import { tiktokPool } from "../lib/db/mysql-tiktok.js";

const cfg = { campaign_id: "test", session_id: "chat", intervalHours: "24.00", reportTime: "10:00" };
const now = new Date("2026-12-21T02:06:00Z");
const noop = async () => {};
test("Shanghai calendar, late recovery, legacy UTC timestamps and hourly intervals", () => {
  assert.equal(isReportDue(cfg, new Date("2026-12-21T01:59:59Z")), false);
  assert.equal(isReportDue(cfg, new Date("2026-12-21T02:00:00Z"), new Date("2026-12-20T02:08Z")), true);
  assert.equal(isReportDue(cfg, now, new Date("2026-12-21T01:56:43Z")), false);
  assert.equal(isReportDue(cfg, new Date("2026-12-21T12:00Z"), null), true);
  assert.equal(isReportDue({...cfg, intervalHours:48}, now, new Date("2026-12-20T01:56Z")), false);
  assert.equal(isReportDue({...cfg, intervalHours:0.5}, now, new Date("2026-12-21T01:36Z")), true);
});
test("brief uses only reviewable prices, detailed shows full counts with bounded examples", () => {
  const executionStatus = {totalByStage:{pendingPrice:130,pendingPricePending:20,published:19}, columns:{published:[{username:"example"}]}};
  const {metrics, text} = generateExecutionReport({executionStatus,contentPreference:"detailed"});
  assert.equal(metrics.pending_price_count,20);
  assert.equal(metrics.published_count,19);
  assert.match(text,/example/);
  assert.match(text,/其余 14/);
});
test("first failure recovers without alert", async () => {
  let attempts = 0;
  const sent = [];
  await sendDueReport(cfg,now,async (_,__,content)=>sent.push(content),async ()=>{
    if (++attempts === 1) throw Error("simulated timeout");
    return "ok";
  }, noop);
  assert.deepEqual(sent,["ok"]);
});
test("locked recheck deduplicates alerts and reports, preserving chat history", async t => {
  let messages = [{role:"user",content:"existing"}], lastUtc = null;
  t.mock.method(tiktokPool, "getConnection", async () => ({
    beginTransaction:noop,commit:noop,rollback:noop,release:noop,
    async query(sql,args) {
      if (sql.startsWith("SELECT c.session_id")) return [[{...cfg,lastUtc}]];
      if (sql.startsWith("SELECT messages")) return [[{messages:JSON.stringify(messages)}]];
      if (sql.startsWith("UPDATE tiktok_campaign_report_config")) lastUtc = args[0].replace(" ","T")+"Z";
      else if (sql.startsWith("UPDATE tiktok_campaign_sessions")) messages=JSON.parse(args[0]);
      else assert.fail(sql);
    }
  }));
  const fail = async () => {throw Error("simulated failure")};
  for(let i=0;i<2;i++) await sendDueReport(cfg,now,undefined,fail,noop);
  assert.equal(lastUtc,null);
  assert.equal(messages.length,2);
  assert.ok(messages[1].reportAlertKey);
  for(let i=0;i<2;i++) await sendDueReport(cfg,now,undefined,async ()=>"ok",noop);
  assert.equal(messages.length,3);
  assert.equal(messages[0].content,"existing");
  assert.equal(messages[2].content,"ok");
  assert.equal(lastUtc,"2026-12-21T02:06:00Z");
});
test("yesterday is a full Shanghai day, including year rollover", () => {
  assert.deepEqual(previousDay(new Date("2026-12-31T16:01Z")).map(d=>d.toISOString()),
    ["2026-12-30T16:00:00.000Z","2026-12-31T16:00:00.000Z"]);
  assert.equal(isReportDue({...cfg,includeMetrics:[]}, new Date("2026-12-21T04:00Z")),true);
});
test("compact report keeps zero daily activity and hides inactive stages", () => {
  const report = formatDailyProgress("SHEIN",now,{invited:98,replied:4,quoted:0},
    {pendingPricePending:20,pendingPriceOverBudget:110,pendingShippingAddress:1,published:0});
  assert.equal(report, [
    "📊 SHEIN 执行日报｜12月21日",
    "昨日｜首次邀约 98 人 · 首次回复 4 人 · 首次报价 0 人",
    "待处理｜待审报价 20 人 · 超预算 110 人",
    "合作进展｜等待收货地址 1 人",
  ].join("\n"));
});

test("default and existing daily brief configs use compact progress without opt-in", () => {
  for (const includeMetrics of [[], ["pending_price_count"], ["yesterday_activity"]]) {
    assert.equal(usesDailyProgress({...cfg, contentPreference:"brief", includeMetrics}),true);
  }
  assert.equal(usesDailyProgress({}),true);
  for (const contentPreference of ["detailed","summary_only"]) {
    assert.equal(usesDailyProgress({...cfg,contentPreference}),false);
  }
  assert.equal(usesDailyProgress({...cfg,intervalHours:6}),false);
});
