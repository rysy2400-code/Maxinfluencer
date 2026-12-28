import { PLATFORM_FEE_RATE } from "../billing/platform-fee.js";
import addressparser from "nodemailer/lib/addressparser/index.js";
import { REPLY_HANDOFF_MAILBOX as bin } from "../email/influencer-thread-mail.js";

export const enabled = () => process.env.BIN_REFERRALS_ENABLED === "1";
export const offersEnabled = () => enabled() && PLATFORM_FEE_RATE > 0.05;
export const cleanId = (value) =>
  String(value || "")
    .trim()
    .replace(/^<|>$/g, "");
export function address(value) {
  const s = String(value || "")
    .trim()
    .toLowerCase();
  return s.length <= 254 && /^[a-z0-9_+.'%-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(s)
    ? s
    : "";
}

export function recipients(raw) {
  const lines = String(raw || "")
    .split(/\r?\n\r?\n/)[0]
    .replace(/\r?\n[ \t]+/g, " ")
    .split(/\r?\n/);
  const get = (name) =>
    lines
      .filter((x) => x.toLowerCase().startsWith(name + ":"))
      .flatMap((x) => addressparser(x.slice(name.length + 1)))
      .map((x) => address(x.address))
      .filter(Boolean);
  return { to: get("to"), cc: get("cc") };
}

export function introductionTarget(raw) {
  const { to, cc } = recipients(raw);
  const all = [...new Set([...to, ...cc])];
  return all.length === 2 && all.includes(bin)
    ? all.find((x) => x !== bin && !x.endsWith("@binfluencer.xyz"))
    : null;
}

export const confirm = (text) =>
  /^(?:confirm publish|确认发布)[.!。！]?$/i.test(text.trim());
