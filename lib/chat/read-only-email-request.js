const retryableStatus = new Set([408, 429, 500, 502, 503, 504]);
class EmailRequestRejected extends Error {}

const connectionMessage = "邮件查询连接中断，请稍后再试。";

export async function requestReadOnlyCampaignEmail(sessionId, message, {
  fetchRequest = fetch,
  turnId = globalThis.crypto.randomUUID(),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  let lastServiceError = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchRequest("/api/chat", {
        method: "POST",
        credentials: "include",
        signal: AbortSignal.timeout(22000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, messages: [message], readOnlyCampaignEmail: true, turnId }),
      });
      const data = await response.json().catch(() => null);
      if (response.ok && typeof data?.reply === "string" && data.reply.trim()) return data;
      if (!response.ok && !retryableStatus.has(response.status)) {
        throw new EmailRequestRejected(data?.error || "无法查询本次合作邮件。");
      }
      if (response.status === 503 && typeof data?.error === "string") {
        lastServiceError = data.error;
      }
    } catch (error) {
      if (error instanceof EmailRequestRejected) throw error;
      // A browser can lose the connection before headers or while reading the body.
      // This endpoint has no send/update side effects, so it is safe to try again.
    }
    if (attempt < 2) await wait(attempt === 0 ? 600 : 1400);
  }
  throw new Error(lastServiceError || connectionMessage);
}
