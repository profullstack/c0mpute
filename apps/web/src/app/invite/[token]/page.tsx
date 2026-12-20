import { roomService } from "@/lib/rooms/server";
import { AcceptInvite } from "./accept";

export const metadata = { title: "invite — c0mpute", robots: { index: false, follow: false }, referrer: "no-referrer" as const };
export const dynamic = "force-dynamic";

const STATES: Record<string, string> = {
  accepted: "This invite was already used. If that was you, open your rooms; otherwise ask for a new one.",
  revoked: "This invite was withdrawn. Ask the person who sent it for a new one.",
  expired: "This invite has expired. Ask the person who sent it for a new one.",
};

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const p = await roomService().invitePreview(token).catch(() => null);
  return (
    <div className="max-w-xl mx-auto px-4 sm:px-6 py-16 space-y-6 text-sm leading-7">
      <h1 className="text-2xl font-bold accent">team invite</h1>
      {!p ? (
        <p role="alert">This invite link is not valid. Check that you opened the whole link from the email.</p>
      ) : (
        <>
          <p>
            <b>{p.inviter_name || "Someone"}</b> invited you to the team <b>{p.org_name}</b> on c0mpute
            {p.room_id ? ", and to a group chat there" : ""}: your teammates, ChatGPT and Claude in one conversation, by text or on a call.
          </p>
          {p.state !== "pending" ? (
            <p role="alert" className="border border-[var(--color-warn)] text-[var(--color-warn)] p-3">
              {STATES[p.state]}
            </p>
          ) : (
            <AcceptInvite token={token} />
          )}
          <p className="comment">// the link works once. Whoever accepts it while signed in joins the team, so do not forward it.</p>
        </>
      )}
    </div>
  );
}
