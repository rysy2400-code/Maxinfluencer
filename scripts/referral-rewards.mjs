// For verified settlement records only. This command never transfers funds.
import pool from "../lib/db/mysql-tiktok.js";
import { enabled } from "../lib/referrals/program.js";
import { discoverRewards, reconcile } from "../lib/referrals/rewards.js";
try {
  if (!enabled()) throw Error("Referral program disabled");
  const [action, id, reference, fee, completedAt] = process.argv.slice(2);
  if (action === "sync") {
    const result = await discoverRewards();
    console.log("Reward candidates processed", result.affectedRows);
  } else {
    if (!/^[1-9]\d*$/.test(id || "")) throw Error("Specify an execution ID");
    const result = await reconcile(id, action, reference, fee, completedAt);
    console.log(
      result.execution_id,
      result.status,
      result.currency,
      result.reward,
    );
  }
} finally {
  await pool.end();
}
