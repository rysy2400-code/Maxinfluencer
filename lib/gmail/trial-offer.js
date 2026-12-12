import { isBusinessMailboxProfileReady } from "../influencer/business-profile.js";

const invitation = {
  zh: "你想试试让 Bin 帮你管理 Gmail 里的品牌合作邮件吗？有新邀约时，我会在这个线程里提醒你、准备回复草稿，等你确认后再发送。愿意的话，直接回复我就行。",
  en: "Would you like to try letting Bin help with sponsorship emails in your Gmail? I can flag new brand inquiries here and draft replies for you to review. Nothing is sent until you approve. Just reply here if you’d like to try it.",
  de: "Möchtest du ausprobieren, wie Bin dich bei Kooperationsanfragen in Gmail unterstützen kann? Ich kann dich hier über neue Anfragen informieren und Antworten vorbereiten. Gesendet wird erst nach deiner Freigabe. Sag mir einfach hier Bescheid, wenn du es ausprobieren möchtest.",
  es: "¿Te gustaría probar la ayuda de Bin con los correos de colaboraciones de Gmail? Puedo avisarte de nuevas propuestas en este hilo y preparar borradores. Solo se envían después de tu aprobación. Si te interesa, responde aquí.",
  pt: "Quer experimentar a ajuda do Bin com e-mails de parcerias no Gmail? Posso avisar sobre novas propostas nesta conversa e preparar rascunhos. Só envio com a sua aprovação. Se quiser testar, basta responder aqui.",
  fr: "Souhaitez-vous essayer l’aide de Bin pour vos e-mails de partenariat dans Gmail ? Je peux signaler les nouvelles demandes ici et préparer des brouillons. Rien n’est envoyé sans votre accord. Répondez ici si vous souhaitez essayer.",
};

export function ensureGmailTrialOffer(decision, { eligible, markdown, email }) {
  const outgoing = Array.isArray(decision.outboundEmails) ? decision.outboundEmails : [];
  if (!eligible || !isBusinessMailboxProfileReady(markdown) || !/@gmail\.com$/i.test(email) ||
      decision.businessProfileFollowup?.explicitDecline || decision.profileDelta?.doNotContact ||
      decision.systemQuoteResponses?.length || outgoing.some((item) =>
        ["gmail_trial_offer", "decline_feedback"].includes(item?.businessProfileMailStep) ||
    (item?.businessProfileMailStep === "profile_questions" &&
      /[?？]|(?:could|can|would) you|please (?:share|tell|send)|(?:könntest|kannst) du|你(?:能|可以)|告诉我|pode (?:dizer|enviar)|p[oó]d[eé]is|puedes/i.test(item.body || item.bodyText || "")))) return;

  const body = invitation[String(decision.outboundLanguage || "").toLowerCase().split(/[-_]/)[0]] || invitation.en;
  const normal = outgoing.find((item) => item && (!item.businessProfileMailStep || item.businessProfileMailStep === "profile_questions") &&
    (!item.to || String(item.to).trim().toLowerCase() === email.toLowerCase()) &&
    typeof (item.body || item.bodyText) === "string" && (item.body || item.bodyText).trim());
  if (normal) {
    const original = normal.body || normal.bodyText;
    const signoff = /^\s*(?:best(?: regards)?|kind regards|warm regards|thanks|thank you|liebe grüße|mit freundlichen grüßen|un saludo|saludos|atenciosamente|cordialement|祝好)[,，.!]?\s*$/im.exec(original);
    normal.body = signoff && signoff.index > 0
      ? original.slice(0, signoff.index).trimEnd() + "\n\n" + body + "\n\n" + original.slice(signoff.index).trimStart()
      : original.trimEnd() + "\n\n" + body;
    normal.businessProfileMailStep = "gmail_trial_offer";
    normal.fallbackBody = original;
  } else {
    decision.outboundEmails = [...outgoing, { body, businessProfileMailStep: "gmail_trial_offer", gmailTrialOnly: true }];
  }
}
