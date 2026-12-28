// Read-only timeline. Pricing, approvals and billing still use the original negotiation.
function displayPrice(row) {
  if (row.amount == null || row.role !== "influencer" || row.source !== "advertiser_agent_event") return row;
  const currency = row.currency?.toUpperCase() || "USD";
  if (currency === "USD") return row;
  // The worker stores amountUsd with the source currency. Only restore the
  // original when the summary explicitly pairs it with this USD equivalent.
  const match = String(row.reason || "").match(/(€|£|EUR|GBP)\s*(\d+(?:\.\d+)?)\s*[（(]\s*约(?:合)?\s*(?:USD\s*\$?|\$)\s*(\d+(?:\.\d+)?)\s*(?:USD)?[）)]/i);
  const unit = match && ({ "€": "EUR", "£": "GBP" }[match[1]] || match[1].toUpperCase());
  if (unit === currency && Number(match[3]) === Number(row.amount)) {
    return { ...row, amount: Number(match[2]), amountUsd: Number(row.amount) };
  }
  return { ...row, currency: "USD" };
}

function isSentCounter(event) {
  const { ceiling, body } = event;
  if (!event.sentAt || !body || !Number.isFinite(ceiling) || ceiling < 0) return false;
  if (ceiling === 0) return /in exchange for a complimentary product|产品置换的方式/.test(body);
  const amount = body.match(/(?:maximum fee for this collaboration is USD |最高固定费用是 )\$(\d+(?:\.\d+)?)/);
  return amount && Number(amount[1]) === ceiling;
}

function refused(reply) {
  if (/would be open|depends? on|if you can provide/i.test(reply)) return false;
  return /^(?:no(?:[.,! ]+thank| lol|[.!]|$)|不接受)|won['’]t (?:work|be able)|wouldn['’]t be (?:able|interested)|cannot accept|can['’]t accept|will not proceed|only accepting paid|(?:too|super) low|not even cover|off grid from our|无法接受|見送らせていただきます/i.test(reply);
}

export function quoteCommunication(history, events) {
  // Options reference the inbound email ID. Other legacy entries reference the
  // advertiser event ID. These are independent sequences and can collide.
  const byEmail = new Map();
  const byAction = new Map();
  for (const event of events) {
    byAction.set(String(event.id), event);
    const key = String(event.emailId);
    const prior = byEmail.get(key);
    // A retried worker can close the same email it previously classified.
    // Preserve the original offer once, without inventing a second reply.
    if (prior?.status === "counter" && event.status === "closed") {
      byEmail.set(key, { ...prior, closedAt: event.applied ? event.at : null });
    } else if (!prior || (!isSentCounter(prior) && isSentCounter(event))) {
      byEmail.set(key, event);
    }
  }
  const result = [];
  for (const row of history) {
    const event = row.source === "advertiser_agent_event" && row.role === "influencer"
      ? (row.type === "option" ? byEmail : byAction).get(String(row.sourceEventId)) : null;
    if (event) continue;
    result.push(displayPrice(row));
  }
  for (const event of byEmail.values()) {
    const { status, fee, ceiling, at, options, emailId } = event;
    const base = { role: "influencer", sourceEventId: emailId, at, source: "advertiser_agent_event" };
    const declined = status === "closed" && fee == null;
    const accepted = status === "accepted" && fee === ceiling;
    const reply = String(event.reply || "").split(/\n>|\nOn .*wrote:|\nFrom:/i)[0].trim();
    // A cash proposal contradicts an inferred acceptance of gifted work.
    const cash = accepted && ceiling === 0 &&
      reply.match(/(?:could do it for|accept your offer at)\s*(?:USD\s*|\$)(\d+(?:\.\d+)?)(?!\d|[,.]\d)/i);
    if (cash && Number(cash[1]) > 0) {
      result.push({ ...base, type: "counter", amount: Number(cash[1]), currency: "USD",
        reason: "红人回复中提出了现金金额，需确认合作条件。" });
    } else if (accepted && /depends? on|in theory|and .{0,12}% commission/i.test(reply)) {
      result.push({ ...base, type: "counter_reply", reason: "红人回复中附有条件，需确认合作条款。" });
    } else if (declined) {
      const explicit = refused(reply);
      result.push({ ...base, type: explicit ? "counter_declined" : "counter_reply",
        reason: explicit ? "红人拒绝了品牌方的还价。" : "红人回复了还价，双方尚未达成一致。" });
    } else if (accepted) {
      result.push({ ...base, type: "counter_accepted", amount: fee || null, currency: "USD",
        reason: fee === 0 ? "红人接受产品置换，待品牌审核。" : "红人接受品牌方还价，待品牌审核。" });
    } else {
      const offers = options.length ? options : [{ flatFeeUSD: fee }];
      for (const offer of offers) {
        const amount = offer.amountUsd ?? offer.flatFeeUSD;
        if (amount == null) continue;
        result.push(displayPrice({ ...base, type: status === "counter" ? "quote_submitted" : "counter",
          amount, currency: offer.currency || "USD", reason: offer.reason || offer.note || null }));
      }
    }
    if (status === "counter" && isSentCounter(event)) {
      result.push({ role: "advertiser", type: "counter", automatic: true, at: Date.parse(event.sentAt) < Date.parse(at) ? at : event.sentAt,
        sourceEventId: event.id, amount: ceiling || null, currency: "USD",
        reason: ceiling === 0 ? "报价超预算，已询问红人是否接受产品置换。" : "报价超预算，Bin 已按品牌预算上限还价。" });
    }
    if ((status === "closed" && event.applied) || event.closedAt) {
      result.push({ role: "system", type: "budget_closed", sourceEventId: event.id, at: event.closedAt || at,
        reason: declined || event.closedAt ? "双方未就预算达成一致，本次合作结束。" : "红人最新报价仍超过预算上限，本次合作结束。" });
    }
  }
  // Manual negotiations also use option entries for subsequent prices.
  const counters = result.filter(r => r.role === "advertiser" && r.type === "counter");
  return result.map(row => {
    if (row.role !== "influencer" || row.amount == null || ![undefined, null, "option", "quote_submitted"].includes(row.type)) return row;
    const later = counters.some(c => Date.parse(c.at) < Date.parse(row.at));
    return { ...row, type: later ? "counter" : "quote_submitted" };
  });
}
