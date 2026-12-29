import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

const url = source => "data:text/javascript," + encodeURIComponent(source);
const db = url("export const queryTikTok = sql => globalThis.testCountQuery(sql)");
register(url(`
  export function resolve(name, context, next) {
    if (context.parentURL?.endsWith("/execution-counts-cache.js") && name === "./mysql-tiktok.js")
      return {url:${JSON.stringify(db)}, shortCircuit:true};
    return next(name, context);
  }
`), import.meta.url);
const { loadExecutionCounts, loadExecutionStageCounts } = await import("../lib/db/execution-counts-cache.js");

test("all tabs and action responses share country-filtered quote counts", async t => {
  let projections = 0;
  globalThis.testCountQuery = sql => {
    if (sql.includes("AS pendingPricePending")) return [{pendingPrice:38,pendingPricePending:10,pendingPriceOverBudget:28}];
    if (sql.includes("SELECT campaign_info")) return [{campaign_info:{countries:["MX"]}}];
    if (sql.includes("AS hasAccount")) {
      projections++;
      return Array.from({length:38}, (_, i) => ({
        stage:"quote_submitted", overBudget:String(i >= 10), hasAccount:1,
        accountCountry: i < 4 || (i >= 10 && i < 13) ? null : "MX"
      }));
    }
    if (sql.includes("COUNT(*) AS total")) return [{total:13852}];
    throw Error("Unexpected query");
  };
  t.after(() => { delete globalThis.testCountQuery; });
  const results = await Promise.all([loadExecutionCounts("test"),loadExecutionStageCounts("test")]);
  for (const {totalByStage: t} of results) {
    assert.deepEqual([t.pendingPricePending,t.pendingPriceMissing,t.pendingPriceMismatch,t.pendingPriceOverBudget,t.pendingPrice],[6,7,0,25,38]);
  }
  assert.equal(projections,1);
});
