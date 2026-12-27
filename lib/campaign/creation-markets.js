import {
  LABEL_TO_ISO,
  ISO_TO_ZH_LABEL,
} from "../influencer/iso-country-registry.js";
import { SUPPORTED_CAMPAIGN_COUNTRIES as supported } from "../influencer/campaign-country-codes.js";

// Product presets, not a claim about every speaker's residence. Show all markets before publishing.
const presets = {
  欧洲: "AL AD AT AX BY BE BA BG HR CZ DK EE FO FI FR DE GI GR GG VA HU IS IE IM IT JE LV LI LT LU MT MD MC ME NL MK NO PL PT RO RU SM RS SK SI ES SE CH UA GB",
  东亚: "JP KR KP MN HK MO TW",
  东南亚: "BN KH ID LA MY MM PH SG TH TL VN",
  拉美: "AR BO BR CL CO CR CU DO EC SV GT HT HN MX NI PA PY PE PR UY VE",
  英语区: "US GB CA AU NZ IE",
  葡萄牙语区: "BR PT AO MZ CV GW ST TL GQ",
  全球: [...supported].join(" "),
};
const aliases = {
  europe: "欧洲",
  "east asia": "东亚",
  "southeast asia": "东南亚",
  "latin america": "拉美",
  拉丁美洲: "拉美",
  英语市场: "英语区",
  葡语区: "葡萄牙语区",
  worldwide: "全球",
  global: "全球",
};
export const marketGroups = Object.keys(presets);
export const platforms = ["TikTok", "YouTube", "Instagram", "X"];
const names = new Map(
  Object.entries({
    tk: "TikTok",
    tt: "TikTok",
    yt: "YouTube",
    ytb: "YouTube",
    ins: "Instagram",
    ig: "Instagram",
    twitter: "X",
  }),
);
for (const name of platforms) names.set(name.toLowerCase(), name);

function parts(value) {
  return [value].flat().flatMap((x) =>
    typeof x === "string"
      ? x
          .split(/[、，,;；/\n+&]|以及|和(?=日本|美国|欧洲|东亚|英国|全球)/)
          .map((s) => s.trim())
          .filter(Boolean)
      : x == null
        ? []
        : ["?"],
  );
}

export function resolveCreationMarkets(raw, excluded = []) {
  const unknown = [];
  function expand(value) {
    const codes = new Set();
    for (const token of parts(value)) {
      const key = token.toLowerCase();
      const group = presets[aliases[key] ?? token];
      if (typeof group === "string") {
        for (const code of group.split(" "))
          if (supported.has(code)) codes.add(code);
        continue;
      }
      const code =
        { uk: "GB", usa: "US" }[key] ??
        LABEL_TO_ISO[key] ??
        LABEL_TO_ISO[token] ??
        token.toUpperCase();
      if (supported.has(code)) codes.add(code);
      else unknown.push(token);
    }
    return codes;
  }
  const include = expand(raw);
  for (const code of expand(excluded)) include.delete(code);
  const countries = [...include];
  return {
    countries,
    region: countries.map((c) => ISO_TO_ZH_LABEL[c]),
    unknown,
  };
}

export function resolveCreationPlatforms(raw) {
  const list = parts(raw)
    .flatMap((s) => s.split(/和|\s+/))
    .filter(Boolean);
  const canonical = list.map((s) => names.get(s.toLowerCase()));
  return canonical.includes(undefined) ? [] : [...new Set(canonical)];
}
