import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Agent, fetch } from "undici";
import { load } from "cheerio";
import { productUrl } from "../campaign/creation-draft.js";

const blocked = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
])
  blocked.addSubnet(address, bits);

// Resolve once per hop, then pin the connection. Never forward cookies or credentials.
async function readPage(raw, signal, hops = 0) {
  const url = new URL(productUrl(raw));
  if (hops > 4 || isIP(url.hostname.replace(/^\[|\]$/g, "")))
    throw new Error("请使用产品网站域名");
  const { address } = await lookup(url.hostname, { family: 4 });
  // Some developer machines route HTTPS domains via a local TUN fake-IP pool.
  // Require explicit opt-in and TLS hostname verification for that range only.
  const tunnel =
    process.env.CAMPAIGN_SEARCH_TUN === "1" &&
    url.protocol === "https:" &&
    /^198\.(18|19)\./.test(address);
  if (!tunnel && blocked.check(address)) throw new Error("非公开地址");
  const dispatcher = new Agent({
    connect: { family: 4, lookup: (_host, _opts, cb) => cb(null, address, 4) },
  });
  try {
    const res = await fetch(url, {
      dispatcher,
      signal,
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; MaxinAI/1.0)" },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.has("location")) {
      return readPage(
        new URL(res.headers.get("location"), url).href,
        signal,
        hops + 1,
      );
    }
    if (!res.ok || !res.headers.get("content-type")?.includes("html"))
      throw new Error("无法读取网页");
    const chunks = [];
    let bytes = 0;
    for await (const chunk of res.body) {
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes >= 1500000) break;
    }
    return load(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await dispatcher.destroy();
  }
}

export async function webSearch({ url, query }) {
  const signal = AbortSignal.timeout(12000);
  if (url) {
    try {
      const $ = await readPage(url, signal);
      $("style,script,noscript,nav,footer,svg").remove();
      const title = $("title").first().text().trim().slice(0, 250);
      const description = $('meta[name="description"]')
        .attr("content")
        ?.slice(0, 700);
      const body = $("body").text().replace(/\s+/g, " ").trim().slice(0, 4500);
      if (
        (title || description || body) &&
        !/captcha|just a moment|access denied/i.test(title)
      ) {
        return [
          {
            url,
            title,
            description,
            body,
            image: productUrl($('meta[property="og:image"]').attr("content")),
          },
        ];
      }
    } catch {
      /* try keyword lookup without disclosing URL parameters */
    }
  }
  const term = String(query || (productUrl(url) && new URL(url).hostname) || "")
    .trim()
    .slice(0, 120);
  if (!term) return [];
  try {
    const $ = await searchPage(term, true);
    const results = $("item")
      .slice(0, 5)
      .toArray()
      .flatMap((row) => {
        const url = productUrl($(row).find("link").text());
        return url
          ? [
              {
                url,
                title: $(row).find("title").text().slice(0, 200),
                description: $(row).find("description").text().slice(0, 500),
              },
            ]
          : [];
      });
    if (results.length) return results;
  } catch {
    /* fallback below */
  }
  try {
    const $ = await searchPage(term, false);
    const results = $(".result")
      .slice(0, 5)
      .toArray()
      .flatMap((row) => {
        const a = $(row).find(".result__a");
        const link = new URL(a.attr("href") || "/", "https://duckduckgo.com");
        const url = productUrl(link.searchParams.get("uddg") || link.href);
        return url
          ? [
              {
                url,
                title: a.text().slice(0, 200),
                description: $(row)
                  .find(".result__snippet")
                  .text()
                  .slice(0, 500),
              },
            ]
          : [];
      });
    if (results.length) return results;
  } catch {
    /* no usable results */
  }
  return [];
}

async function searchPage(term, xml) {
  const endpoint = xml
    ? "https://www.bing.com/search?format=rss&q="
    : "https://html.duckduckgo.com/html/?q=";
  const response = await fetch(endpoint + encodeURIComponent(term), {
    signal: AbortSignal.timeout(12000),
    redirect: "error",
    headers: { "User-Agent": "Mozilla/5.0 (compatible; MaxinAI/1.0)" },
  });
  if (!response.ok) throw new Error("搜索暂时不可用");
  return load(await response.text(), { xml });
}
