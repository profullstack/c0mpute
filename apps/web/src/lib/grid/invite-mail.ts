// The team invite email: one plain message naming who invited you and the
// team, with the one-time link. Sent through the site mailer (Resend, from
// hello@c0mpute.com) with the network cross-promo block.
//
// The inviter's name and the team name are written by users and land in mail
// we send, so they are cut to one short line with no links before they are
// used, and escaped in the HTML.

import { promoBlock } from "@profullstack/cross-promo";
import { resendMailer, type GalleryMail, type Mailer } from "../gallery/email";
import { INVITE_DAYS } from "./invites";

export type InviteMail = GalleryMail;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** One short line of a user-written name: no control characters, no links, at most 60 characters. */
export function mailSafeName(v: string | null | undefined, fallback: string): string {
  const s = (v ?? "")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ")
    .replace(/\b(?:https?:\/\/|www\.)\S*/gi, "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60)
    .trim();
  return s || fallback;
}

export const inviteUrl = (site: string, token: string) => `${site.replace(/\/+$/, "")}/invite/${encodeURIComponent(token)}`;

export async function renderInviteMail(o: { to: string; site: string; token: string; inviter: string | null; org: string; room: boolean }): Promise<InviteMail> {
  const inviter = mailSafeName(o.inviter, "Someone");
  const org = mailSafeName(o.org, "a team");
  const url = inviteUrl(o.site, o.token);
  const paras = [
    o.room
      ? `${inviter} invited you to a group chat on c0mpute, in the team "${org}". It is a shared conversation: your teammates and AI models (ChatGPT, Claude and open models) in one room, by text or on a call.`
      : `${inviter} invited you to the team "${org}" on c0mpute, where teammates share group chats with AI models (ChatGPT, Claude and open models), by text or on a call.`,
    `Accept the invite: ${url}`,
    `The link works once and expires in ${INVITE_DAYS} days. You will be asked to sign in or create a c0mpute account first. If you were not expecting this, ignore this email and nothing happens.`,
  ];
  let promo = { text: "", html: "" };
  try {
    promo = await promoBlock({ site: "c0mpute.com", audience: ["developers", "makers"], seed: o.to });
  } catch {
    // The catalog is optional; the email is not.
  }
  const text = [...paras, "c0mpute, the peer-to-peer compute network", promo.text].filter(Boolean).join("\n\n");
  const p = (s: string) => `<p style="margin:0 0 14px;line-height:1.55">${esc(s)}</p>`;
  const html = `<div style="font-family:ui-sans-serif,system-ui,sans-serif;font-size:15px;color:#111;max-width:600px">
${p(paras[0])}
<p style="margin:0 0 14px;line-height:1.55"><a href="${esc(url)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;border-radius:6px;padding:10px 16px">Accept the invite</a></p>
<p style="margin:0 0 14px;line-height:1.55;font-size:13px;color:#444">Or open this link: <a href="${esc(url)}">${esc(url)}</a></p>
${p(paras[2])}
<p style="margin:18px 0 0;color:#666;font-size:13px">c0mpute, the peer-to-peer compute network</p>
${promo.html}
</div>`;
  return { to: o.to, subject: `${inviter} invited you to ${org} on c0mpute`, text, html };
}

let mailer: Mailer | null = null;
export const inviteMailer = (): Mailer => mailer ?? resendMailer;
/** Tests swap the mailer. */
export function setInviteMailer(m: Mailer | null) {
  mailer = m;
}
