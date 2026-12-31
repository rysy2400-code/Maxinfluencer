import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { PDFDocument, rgb } from "pdf-lib";
import XLSX from "xlsx";
import { BILLING_ISSUER as issuer } from "../billing/issuer-config.js";
import { embedInvoiceFont } from "../billing/invoice-font.js";
import { wrapTextLines } from "../billing/invoice-pdf-layout.js";
import { DEFAULT_SIGNATURE_PNG } from "../contract/contract-pdf.js";

export function cents(value) {
  const v = String(value ?? "").trim();
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(v)) throw Error("Invalid USD amount");
  return Math.round(Number(v) * 100);
}
export function price(net) {
  if (!Number.isSafeInteger(net) || net <= 0) throw Error("Missing net fee");
  return Math.round((net * 5) / 4);
}
export const usd = (n) => "USD " + (n / 100).toFixed(2);
export const disclaimer =
  "Prices and deliverables are indicative. We will verify them with interested creators. The signed agreement governs the final terms.";
const safe = (x) =>
  typeof x === "string"
    ? x.replace(/[\r\n\t]/g, " ").slice(0, 400)
    : typeof x === "number"
      ? x
      : "";
export function shortlist(rows, brief, batch) {
  const book = XLSX.utils.book_new();
  const headers = [
    "Creator ID",
    "Creator",
    "Platform",
    "Profile URL",
    "Location",
    "Language",
    "Category",
    "Followers",
    "Avg. Views",
    "Median Views",
    "Target Audience %",
    "Proposed Deliverables",
    "Estimated Price",
    "Currency",
    "Estimated CPM",
    "Why We Recommend",
    "Client Decision",
    "Client Notes",
  ];
  const data = rows.map((r) => {
    const a = r.profile;
    const url =
      /^https:\/\/(?:www\.)?(?:youtube\.com|instagram\.com|tiktok\.com|x\.com)\//i.test(
        a.profileUrl || "",
      )
        ? a.profileUrl
        : "";
    return [
      r.code,
      "@" + r.handle,
      a.platform,
      url,
      a.residenceCountry || a.country,
      a.language,
      a.category,
      a.followers ?? a.followerCount,
      a.avgViews,
      a.medianViews,
      a.targetAudiencePercent,
      r.deliverables,
      r.total ? r.total / 100 : "TBC",
      "USD",
      r.total && a.avgViews > 0
        ? Math.round((r.total * 1000) / a.avgViews) / 100
        : "",
      r.reason,
      "",
      "",
    ].map(safe);
  });
  const sheet = XLSX.utils.aoa_to_sheet([headers, ...data]);
  sheet["!cols"] = [
    14, 24, 15, 48, 16, 16, 21, 14, 15, 16, 21, 44, 19, 11, 18, 48, 22, 42,
  ].map((wch) => ({ wch }));
  sheet["!autofilter"] = { ref: sheet["!ref"] };
  data.forEach((r, i) => {
    if (r[3]) sheet["D" + (i + 2)].l = { Target: r[3] };
  });
  XLSX.utils.book_append_sheet(book, sheet, "Creator Shortlist");
  const info = XLSX.utils.aoa_to_sheet([
    ...Object.entries(brief).map((pair) => pair.map(safe)),
    ["Pricing", disclaimer],
  ]);
  info["!cols"] = [{ wch: 24 }, { wch: 135 }];
  XLSX.utils.book_append_sheet(book, info, "Campaign Brief");
  return {
    filename: "Creator_Shortlist_" + String(batch).padStart(3, "0") + ".xlsx",
    contentType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    content: XLSX.write(book, { bookType: "xlsx", type: "buffer" }),
  };
}

export async function clientPdf(client, lines, invoice = null) {
  const doc = await PDFDocument.create(),
    font = await embedInvoiceFont(doc);
  const signature = await doc.embedPng(
    await fs.readFile(DEFAULT_SIGNATURE_PNG),
  );
  let page, y;
  const start = () => {
    page = doc.addPage([595, 842]);
    y = 784;
  };
  const write = (s, size = 11) => {
    for (const line of wrapTextLines(
      String(s).replace(/[\r\n]+/g, " "),
      482,
      font,
      size,
    )) {
      if (y < 60) start();
      page.drawText(line, {
        x: 56,
        y,
        font,
        size,
        color: rgb(0.12, 0.16, 0.21),
      });
      y -= size * 1.48;
    }
  };
  const heading = (s) => {
    y -= 12;
    write(s, 13);
  };
  start();
  const id = invoice || lines[0].number;
  write(invoice ? "INVOICE" : "Creator Campaign Agreement", 18);
  write(id + "    |    " + new Date().toISOString().slice(0, 10), 10);
  heading("Parties");
  write(
    "Client: " + client.company + "   /   Representative: " + client.sender,
  );
  write(
    "Provider: " + issuer.legalName + "   /   Binfluencer   /   Bin, Founder",
  );
  heading("Campaign: " + client.brand);
  for (const l of lines) {
    write(l.number + "   " + l.code + "   @" + l.handle + "   " + usd(l.total));
    if (!invoice) {
      write(
        "Platform: " + l.platform + "   /   Publishing window: " + l.window,
      );
      write("Deliverables: " + l.deliverables);
      write("Agreed requirements: " + l.terms);
    }
  }
  heading("Total payable: " + usd(lines.reduce((n, l) => n + l.total, 0)));
  write("All service fees included. No additional platform fee.");
  if (invoice) {
    heading("Bank transfer in USD");
    write("Beneficiary: " + issuer.accountHolder);
    write("Bank: " + issuer.bankName + "   /   SWIFT: " + issuer.swiftCode);
    write("Account: " + issuer.accountNo + "   /   Reference: " + invoice);
    write(
      "Please quote the invoice number. Paid work starts after funds are verified.",
    );
  } else {
    heading("Delivery and payment");
    write(
      "We will coordinate production after cleared payment. The client reviews delivery against the agreed brief. Any additional usage, revisions, cancellation or refund terms require written agreement by both parties.",
    );
    heading("Acceptance");
    write(
      "An authorized representative may confirm by email with the agreement number, version and amount below. No scanned signature is required.",
    );
    write("Confirm " + id + " " + usd(lines[0].total));
    if (y < 150) start();
    heading("Bin, Founder    /    Binfluencer");
    page.drawImage(signature, {
      x: 56,
      y: y - 42,
      ...signature.scaleToFit(110, 40),
    });
  }
  return {
    filename: id + ".pdf",
    contentType: "application/pdf",
    content: Buffer.from(await doc.save()),
  };
}
export async function storeFiles(q, thread, files) {
  if (files.reduce((n, f) => n + f.content.length, 0) > 17 * 1024 * 1024)
    throw Error("Split attachments before sending");
  const result = [];
  for (const f of files) {
    const id = randomUUID();
    await q(
      "INSERT INTO bin_email_file(id,thread_id,filename,content_type,content) VALUES(?,?,?,?,?)",
      [id, thread, f.filename, f.contentType, f.content],
    );
    result.push({ id, name: f.filename });
  }
  return result;
}

// Ignore prices and formulas. Only explicit decisions on a returned shortlist are instructions.
export function readDecisions(attachments) {
  const lines = [];
  for (const a of attachments.slice(0, 3)) {
    if (
      !/\.xlsx$/i.test(a.filename) ||
      !Buffer.isBuffer(a.content) ||
      a.content.length > 1024 * 1024
    )
      continue;
    try {
      const sheet = XLSX.read(a.content, {
        type: "buffer",
        sheets: ["Creator Shortlist"],
        sheetRows: 51,
      }).Sheets["Creator Shortlist"];
      if (
        sheet?.A1?.v !== "Creator ID" ||
        sheet.Q1?.v !== "Client Decision" ||
        sheet.R1?.v !== "Client Notes"
      )
        continue;
      for (let i = 2; i <= 51; i++) {
        const cells = ["A", "Q", "R"].map((k) => sheet[k + i]);
        if (cells.some((c) => c?.f) || !/^C\d{3,}$/.test(cells[0]?.v)) continue;
        const decision = cells
          .slice(1)
          .map((c) => safe(c?.v))
          .join(" ")
          .trim()
          .slice(0, 300);
        if (decision) lines.push(cells[0].v + " " + decision);
      }
    } catch {
      continue;
    }
  }
  return lines.join("\n");
}
