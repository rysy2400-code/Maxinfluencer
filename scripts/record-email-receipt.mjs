import pool from "../lib/db/mysql-tiktok.js";
import { recordReceipt, enabledOrders } from "../lib/referrals/orders.js";
try {
  const [flag, thread, invoice, reference, amount] = process.argv.slice(2);
  if (!enabledOrders() || flag !== "--verified-bank-receipt" || !amount)
    throw Error(
      "Require --verified-bank-receipt THREAD INVOICE BANK_REFERENCE USD_AMOUNT",
    );
  await recordReceipt({ thread, invoice, reference, amount });
  console.log("Verified receipt recorded", invoice);
} finally {
  await pool.end();
}
