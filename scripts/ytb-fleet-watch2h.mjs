#!/usr/bin/env node
/**
 * YTB 舰队 2 小时巡检循环：
 *  - 读 DB：每台 YTB 机的消费(succeeded/failed/processing) + 产出(sf/br/an/rec)
 *  - 判定：ZERO_OUTPUT_SINK(消费但零产出) / NO_ANALYSIS / 心跳停 / CDP 断
 *  - 自愈：对异常机 SSH 执行（lite 模式）���启 worker→重启 9222 chrome→仍不行则停 worker
 *  - 每轮追加到 /tmp/ytb-watch2h.log，并写 JSON 快照
 *
 * 用法: MYSQL_HOST=127.0.0.1 MYSQL_PORT=13306 node scripts/ytb-fleet-watch2h.mjs [总时长min=120] [轮间隔min=10]
 */
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import fs from "node:fs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env"), quiet: true });
dotenv.config({ path: path.join(root, ".env.local"), quiet: true });
const { queryTikTok, tiktokPool } = await import("../lib/db/mysql-tiktok.js");

const TOTAL_MIN = Number(process.argv[2] || "120") || 120;
const INTERVAL_MIN = Number(process.argv[3] || "10") || 10;
const LOG = "/tmp/ytb-watch2h.log";
const SNAP = "/tmp/ytb-watch2h.json";
const LINUX_PASS = process.env.CRAWLER_LINUX_PASSWORD || "Dzj119020007.";
const JUMP = process.env.CRAWLER_LINUX_JUMP_HOST || "maxin-web";
const DO_FIX = process.env.YTB_WATCH_FIX !== "0";

function log(...a) {
  const line = `[${new Date().toISOString()}] ${a.join(" ")}`;
  console.log(line);
  fs.appendFileSync(LOG, line + "\n");
}

async function snapshot(windowMin) {
  const health = await queryTikTok(`
    SELECT h.worker_ip, h.worker_host, h.worker_alive, h.cdp_9222_rpc_ok, h.cdp_9222_ok,
           h.cdp_9222_fail_streak, h.reported_release_sha,
           TIMESTAMPDIFF(SECOND,h.last_seen_at,NOW()) seen_age
    FROM tiktok_crawler_worker_health h
    JOIN (SELECT worker_ip, MAX(last_seen_at) mx FROM tiktok_crawler_worker_health
          WHERE reported_platforms LIKE '%youtube%' GROUP BY worker_ip) m
      ON m.worker_ip=h.worker_ip AND m.mx=h.last_seen_at
    WHERE h.reported_platforms LIKE '%youtube%'`);
  const tasks = await queryTikTok(`
    SELECT worker_ip, worker_host, COUNT(*) n, SUM(status='succeeded') ok, SUM(status='failed') fail,
           SUM(status='processing') proc, SUM(progress_search_found_count) sf,
           SUM(progress_profile_browsed_count) br, SUM(progress_analyzed_count) an,
           SUM(progress_recommended_count) rec, SUM(progress_new_recommended_insert_count) newrec,
           MAX(updated_at) last_act
    FROM tiktok_influencer_search_task
    WHERE platform='youtube' AND worker_ip IS NOT NULL AND worker_ip<>''
      AND updated_at>=DATE_SUB(NOW(),INTERVAL ${windowMin} MINUTE)
    GROUP BY worker_ip, worker_host`);
  const hBy = new Map(health.map((h) => [h.worker_ip, h]));
  const tBy = new Map(tasks.map((t) => [t.worker_ip, t]));
  const ips = [...new Set([...hBy.keys(), ...tBy.keys()].filter(Boolean))];
  return ips.map((ip) => {
    const h = hBy.get(ip), c = tBy.get(ip);
    const n = Number(c?.n||0), ok = Number(c?.ok||0), proc = Number(c?.proc||0);
    const sf = Number(c?.sf||0), br = Number(c?.br||0), an = Number(c?.an||0), rec = Number(c?.rec||0);
    const seen = h ? Number(h.seen_age) : null;
    const rpcOk = h ? Number(h.cdp_9222_rpc_ok) === 1 || Number(h.cdp_9222_ok) === 1 : false;
    let bad = null;
    if (!h || seen > 600) bad = "heartbeat";
    else if (Number(h.worker_alive) === 0) bad = "worker_dead";
    else if (n === 0 && (c?.last_act == null)) bad = "idle";
    else if (ok >= 3 && br === 0 && an === 0 && rec === 0) bad = "zero_output";
    return { ip, host: h?.worker_host||c?.worker_host||null, seen, alive: h?Number(h.worker_alive):null, rpcOk,
      n, ok, proc, sf, br, an, rec, newrec: Number(c?.newrec||0), bad };
  });
}

function linuxRun(ip, remoteScript, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const args = ["-p", LINUX_PASS, "ssh",
      "-o","StrictHostKeyChecking=no","-o","UserKnownHostsFile=/dev/null",
      "-o","ConnectTimeout=12","-o",`ProxyJump=${JUMP}`,"ubuntu@"+ip,"bash -s"];
    const child = spawn("sshpass", args, { stdio: ["pipe","pipe","pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} reject(new Error("ssh_timeout")); }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", () => { clearTimeout(timer); resolve(out || err); });
    child.stdin.write(remoteScript);
    child.stdin.end();
  });
}

const REPAIR = `set +e
cd /opt/maxinfluencer || exit 1
FIX_MODE=\${FIX_MODE:-restart}
# 保证 lite 模式（走 innertube API，不打开搜索页）
for EF in .env .env.local; do
  [ -f "$EF" ] || continue
  if grep -q '^SCRAPER_MODE=' "$EF"; then grep -q '^SCRAPER_MODE=lite' "$EF" || sed -i 's/^SCRAPER_MODE=.*/SCRAPER_MODE=lite/' "$EF"
  else printf 'SCRAPER_MODE=lite\\n' >> "$EF"; fi
done
sudo -n systemctl restart maxin-worker >/dev/null 2>&1
sleep 8
if [ "$FIX_MODE" = "restart-chrome" ]; then
  touch /opt/maxinfluencer/signals/restart-chrome-9222.flag 2>/dev/null || true
  sudo -n systemctl restart maxin-cdp-9222 >/dev/null 2>&1
  sleep 12
fi
if [ "$FIX_MODE" = "stop" ]; then sudo -n systemctl stop maxin-worker >/dev/null 2>&1; fi
echo "DONE worker=$(systemctl is-active maxin-worker) chrome=$(systemctl is-active maxin-cdp-9222) sm=$(grep -h '^SCRAPER_MODE=' .env .env.local 2>/dev/null | head -1 | cut -d= -f2)"
`;

async function fixLinux(ip, mode) {
  try {
    const out = await linuxRun(ip, `FIX_MODE=${mode}\n` + REPAIR);
    return out.trim().split("\n").pop();
  } catch (e) {
    return "FIX_ERR " + String(e.message||e).slice(0,80);
  }
}

const started = Date.now();
let round = 0;
log(`=== WATCH START total=${TOTAL_MIN}m interval=${INTERVAL_MIN}m fix=${DO_FIX} ===`);
while (Date.now() - started < TOTAL_MIN * 60_000) {
  round++;
  let snap;
  try {
    snap = await snapshot(INTERVAL_MIN + 5);
  } catch (e) {
    log(`round=${round} SNAPSHOT_ERR ${e?.message||e}`);
    await new Promise((r)=>setTimeout(r, 60_000));
    continue;
  }
  const zero = snap.filter((r) => r.bad === "zero_output");
  const hb = snap.filter((r) => r.bad === "heartbeat" || r.bad === "worker_dead");
  const recTotal = snap.reduce((a,r)=>a+r.rec,0);
  const okTotal = snap.reduce((a,r)=>a+r.ok,0);
  const failTotal = snap.reduce((a,r)=>a+(r.n-r.ok-r.proc),0);
  fs.writeFileSync(SNAP, JSON.stringify({ at: new Date().toISOString(), round, snap }, null, 1));
  log(`round=${round} machines=${snap.length} ok=${okTotal} rec=${recTotal} zero_output=${zero.length} heartbeat_bad=${hb.length} producing=${snap.filter(r=>r.rec>0).length}`);
  if (zero.length) log(`  zero_output: ${zero.map(r=>r.ip).join(",")}`);
  if (hb.length) log(`  heartbeat_bad: ${hb.map(r=>r.ip+"("+(r.seen==null?"none":r.seen+"s")+")").join(",")}`);

  if (DO_FIX) {
    for (const r of zero) {
      if (!/^10\.61\./.test(r.ip)) continue; // 仅 Linux 机走密码通道；Windows 机走另一套
      const res = await fixLinux(r.ip, "restart");
      log(`  FIX zero_output ${r.ip} -> ${res}`);
    }
    for (const r of hb) {
      if (!/^10\.61\./.test(r.ip)) continue;
      const res = await fixLinux(r.ip, "restart-chrome");
      log(`  FIX heartbeat ${r.ip} -> ${res}`);
    }
  }
  const elapsed = (Date.now()-started)/60_000;
  if (elapsed + INTERVAL_MIN > TOTAL_MIN) break;
  await new Promise((r)=>setTimeout(r, INTERVAL_MIN*60_000));
}
log("=== WATCH END ===");
await tiktokPool.end();
