#!/usr/bin/env node
/**
 * YTB 专属机器监控：是否正常消费任务 + 是否有推荐红人产出。
 * 用法: node scripts/ytb-fleet-monitor.mjs [窗口分钟=60] [--json]
 */
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env"), quiet: true });
dotenv.config({ path: path.join(root, ".env.local"), quiet: true });
const { queryTikTok, tiktokPool } = await import("../lib/db/mysql-tiktok.js");

const MIN = Number(process.argv[2] || "60") || 60;
const AS_JSON = process.argv.includes("--json");
const ONLINE_TIMEOUT_SEC = Number(process.env.YTB_MONITOR_ONLINE_TIMEOUT_SEC || "180") || 180;
const ts = (v) => (v ? (v instanceof Date ? v.toISOString() : String(v)) : null);

const healthRows = await queryTikTok(`
  SELECT h.worker_ip, h.worker_host, h.worker_alive, h.worker_loop_ok,
         h.cdp_9222_ok, h.cdp_9222_rpc_ok, h.cdp_9222_fail_streak,
         h.last_seen_at, h.last_error, h.reported_release_sha,
         TIMESTAMPDIFF(SECOND, h.last_seen_at, NOW()) AS seen_age_s
  FROM tiktok_crawler_worker_health h
  JOIN (SELECT worker_ip, MAX(last_seen_at) mx FROM tiktok_crawler_worker_health
        WHERE reported_platforms LIKE '%youtube%' GROUP BY worker_ip) m
    ON m.worker_ip=h.worker_ip AND m.mx=h.last_seen_at
  WHERE h.reported_platforms LIKE '%youtube%'`);
const healthByIp = new Map();
for (const h of healthRows) if (!healthByIp.has(h.worker_ip)) healthByIp.set(h.worker_ip, h);

const taskRows = await queryTikTok(`
  SELECT worker_ip, worker_host, COUNT(*) n,
    SUM(status='succeeded') ok, SUM(status='failed') fail, SUM(status='processing') proc,
    SUM(progress_search_found_count) sf, SUM(progress_profile_browsed_count) br,
    SUM(progress_analyzed_count) an, SUM(progress_recommended_count) rec,
    SUM(progress_new_recommended_insert_count) newrec, MAX(updated_at) last_act
  FROM tiktok_influencer_search_task
  WHERE platform='youtube' AND worker_ip IS NOT NULL AND worker_ip<>''
    AND updated_at >= DATE_SUB(NOW(), INTERVAL ${MIN} MINUTE)
  GROUP BY worker_ip, worker_host`);
const taskByIp = new Map();
for (const r of taskRows) if (!taskByIp.has(r.worker_ip)) taskByIp.set(r.worker_ip, r);

const queue = await queryTikTok(`
  SELECT status, COUNT(*) c, MIN(created_at) oldest
  FROM tiktok_influencer_search_task
  WHERE platform='youtube' AND status IN ('pending','processing') GROUP BY status`);

function classify(ip) {
  const h = healthByIp.get(ip), c = taskByIp.get(ip);
  const n = Number(c?.n||0), ok = Number(c?.ok||0), fail = Number(c?.fail||0), proc = Number(c?.proc||0);
  const sf = Number(c?.sf||0), br = Number(c?.br||0), an = Number(c?.an||0);
  const rec = Number(c?.rec||0), newrec = Number(c?.newrec||0);
  const seenAge = h ? Number(h.seen_age_s) : null;
  const heartFresh = seenAge != null && seenAge <= ONLINE_TIMEOUT_SEC;
  const alive = h ? Number(h.worker_alive) === 1 : false;
  const rpcOk = h && h.cdp_9222_rpc_ok != null ? Number(h.cdp_9222_rpc_ok)===1 : Number(h?.cdp_9222_ok||0)===1;
  const failStreak = Number(h?.cdp_9222_fail_streak||0);
  let level, reason;
  if (!h) { level="fault"; reason="NO_HEARTBEAT"; }
  else if (!heartFresh) { level="fault"; reason=`HEARTBEAT_STALE(${seenAge}s)`; }
  else if (!alive) { level="fault"; reason="WORKER_DEAD"; }
  else if (!rpcOk && failStreak>=3) { level="fault"; reason=`CDP_RPC_DOWN(streak=${failStreak})`; }
  else if (n===0) { level="idle"; reason=`IDLE(${MIN}m)`; }
  else if (ok>=3 && br===0 && an===0 && rec===0) { level="fault"; reason=`ZERO_OUTPUT_SINK(ok=${ok})`; }
  else if (ok>=3 && rec===0 && an===0) { level="degraded"; reason=`NO_ANALYSIS(ok=${ok},br=${br})`; }
  else if (ok>=5 && rec===0) { level="degraded"; reason=`NO_RECOMMEND(ok=${ok},an=${an})`; }
  else if (rec>0) { level="normal"; reason="OK"; }
  else { level="degraded"; reason="LOW_SAMPLE"; }
  return { ip, host: h?.worker_host||c?.worker_host||null, release: String(h?.reported_release_sha||"").slice(0,8)||null,
    seenAgeSec: seenAge, alive, cdpRpcOk: rpcOk, cdpFailStreak: failStreak, lastError: h?.last_error||null,
    n, ok, fail, proc, sf, br, an, rec, newrec, lastAct: ts(c?.last_act), level, reason };
}

const rows = [...new Set([...healthByIp.keys(), ...taskByIp.keys()].filter(Boolean))].map(classify);
const rank = { fault:0, degraded:1, idle:2, normal:3 };
rows.sort((a,b)=> rank[a.level]-rank[b.level] || Number(b.rec)-Number(a.rec) || String(a.ip).localeCompare(String(b.ip)));
const summary = rows.reduce((acc,r)=>{ acc[r.level]=(acc[r.level]||0)+1; acc.rec+=(r.rec||0); acc.newrec+=(r.newrec||0); acc.ok+=(r.ok||0); acc.fail+=(r.fail||0); return acc; }, {rec:0,newrec:0,ok:0,fail:0});
const named = {}; for (const r of rows) named[r.level]=(named[r.level]||0)+1;

if (AS_JSON) {
  console.log(JSON.stringify({ windowMinutes: MIN, onlineTimeoutSec: ONLINE_TIMEOUT_SEC, summary, queue, rows }, null, 2));
} else {
  console.log(`=== YTB 专属机器监控 (窗口=${MIN}m, 心跳超时=${ONLINE_TIMEOUT_SEC}s) ===`);
  console.log(`总数 ${rows.length} | fault=${named.fault||0} degraded=${named.degraded||0} idle=${named.idle||0} normal=${named.normal||0}`);
  console.log(`窗口产出: succeeded=${summary.ok} failed=${summary.fail} 推荐=${summary.rec} 新增候选=${summary.newrec}`);
  console.log(`队列: ${queue.map(q=>`${q.status}=${q.c}`).join(" ")||"(空)"}`);
  console.log("");
  console.log("ip".padEnd(17)+"host".padEnd(28)+"age".padStart(7)+" alive rpc".padEnd(11)+"n/ok/fail".padEnd(14)+"sf/br/an/rec/new".padEnd(24)+"level    reason");
  for (const r of rows) {
    const age = r.seenAgeSec==null ? "  -" : String(r.seenAgeSec);
    console.log(`${String(r.ip).padEnd(17)}${String(r.host||"").padEnd(28)}${age.padStart(7)} ${String(r.alive).padEnd(5)}${String(r.cdpRpcOk).padEnd(4)}`+
      `${`${r.n}/${r.ok}/${r.fail}`.padEnd(14)}${`${r.sf}/${r.br}/${r.an}/${r.rec}/${r.newrec}`.padEnd(24)}`+
      `${String(r.level).padEnd(9)}${r.reason}${r.lastError?" | "+r.lastError:""}`);
  }
}
await tiktokPool.end();
