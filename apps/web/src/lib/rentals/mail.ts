// The email a renter gets when their box is up: the random user name, the password,
// where it is and how to connect, and when it ends. Sent through the site mailer
// (Resend, from hello@c0mpute.com) with the network cross-promo block.

import { promoBlock } from "@profullstack/cross-promo";
import type { GalleryMail } from "../gallery/email";
import type { Rental } from "./store";
import type { RentalView } from "./service";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const NAMES: Record<string, string> = { shell: "Linux shell", w3bs: "W3BS OS box", desktop: "desktop", mac: "Mac", browser: "browser" };
const when = (iso: string | null) => (iso ? new Date(iso).toUTCString().replace(" GMT", " UTC") : "when you stop it");

/** The lines of the email: what it is, the login, how to connect, when it ends. */
export function rentalMailLines(r: Rental, v: RentalView, site: string): { subject: string; rows: [string, string][]; steps: string[]; notes: string[] } {
  const what = r.kind === "desktop" && r.desktop ? `${r.desktop.toUpperCase() === "KDE" ? "KDE" : r.desktop === "gnome" ? "GNOME" : "Xfce"} desktop` : NAMES[r.kind] ?? r.kind;
  const rows: [string, string][] = [["Rental", r.id]];
  const user = v.user;
  const ssh = r.kind === "shell" || r.kind === "w3bs";
  if (ssh || r.kind === "mac" || r.vm_user) rows.push(["User name", user]);
  if (!ssh && v.password) rows.push(["Password", v.password]);
  if (v.address) rows.push(["Address", v.address]);
  rows.push(["Ends", when(r.expires_at)]);
  const steps: string[] = [];
  if (ssh) {
    if (v.connect) steps.push(`Connect with the SSH key you gave when you rented it: ${v.connect}`);
    steps.push(`Or through the c0mpute network from any machine with the c0mpute CLI: c0mpute rent ssh ${r.id}`);
  } else if (r.kind === "browser") {
    if (v.connect) steps.push(`Open your browser: ${v.connect}`);
  } else {
    if (v.connect) steps.push(`Open it in your web browser: ${v.connect}`);
    steps.push(`Or with a VNC client${r.kind === "mac" ? " or macOS Screen Sharing" : ""}: run c0mpute rent connect ${r.id} and open the address it prints${r.kind === "mac" ? `, then sign in as ${user} with the password above` : " with the password above"}.`);
  }
  steps.push(`Extend it, stop it or see these details again: ${site.replace(/\/+$/, "")}/rent`);
  const notes = [
    r.kind === "mac" || r.vm_user ? "This account is yours alone on this box, with administrator rights. Nobody else has its password, and the box is erased when the rental ends." : "The box is erased when the rental ends.",
    "Keep this email private: anyone with the password can use the box until it ends.",
  ];
  return { subject: `Your c0mpute ${what} is ready: ${r.id}`, rows, steps, notes };
}

export async function renderRentalMail(to: string, r: Rental, v: RentalView, site: string): Promise<GalleryMail> {
  const { subject, rows, steps, notes } = rentalMailLines(r, v, site);
  let promo = { text: "", html: "" };
  try {
    promo = await promoBlock({ site: "c0mpute.com", audience: ["developers", "makers"], seed: to });
  } catch {
    // The catalog is optional; the login details are not.
  }
  const text = [
    "Your box on c0mpute is up. Here is everything you need to sign in.",
    "",
    ...rows.map(([k, val]) => `${k}: ${val}`),
    "",
    "How to connect",
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    "",
    ...notes,
    "",
    "c0mpute, the peer-to-peer compute network",
    promo.text,
  ].join("\n").trim();
  const link = (s: string) => esc(s).replace(/(https:\/\/[^\s)`]+)/g, '<a href="$1">$1</a>');
  const html = `<div style="font-family:ui-sans-serif,system-ui,sans-serif;font-size:15px;color:#111;max-width:600px">
<p style="margin:0 0 14px;line-height:1.55">Your box on c0mpute is up. Here is everything you need to sign in.</p>
<table style="border-collapse:collapse;margin:0 0 16px">${rows.map(([k, val]) => `<tr><td style="padding:4px 14px 4px 0;color:#555">${esc(k)}</td><td style="padding:4px 0;font-family:ui-monospace,monospace">${esc(val)}</td></tr>`).join("")}</table>
<p style="margin:0 0 8px;font-weight:600">How to connect</p>
<ol style="margin:0 0 14px;padding-left:20px;line-height:1.55">${steps.map((s) => `<li style="margin:0 0 6px">${link(s)}</li>`).join("")}</ol>
${notes.map((n) => `<p style="margin:0 0 10px;line-height:1.5;font-size:13px;color:#444">${esc(n)}</p>`).join("")}
<p style="margin:18px 0 0;color:#666;font-size:13px">c0mpute, the peer-to-peer compute network</p>
${promo.html}
</div>`;
  return { to, subject, text, html };
}
