import { RoomsApp } from "./rooms-app";
import { pageOg } from "@/lib/og";

const DESCRIPTION =
  "Group chat for your team with ChatGPT and Claude in the same room. Invite people by email, ask one model or all of them, and take the room onto a call where the models speak.";

export const metadata = {
  title: "team rooms — c0mpute chat",
  description: DESCRIPTION,
  alternates: { canonical: "https://c0mpute.com/chat/rooms" },
  ...pageOg("Your team, ChatGPT and Claude in one room", DESCRIPTION, "/chat/rooms"),
};

export const dynamic = "force-dynamic";

export default async function RoomsPage({ searchParams }: { searchParams: Promise<{ room?: string }> }) {
  const { room } = await searchParams;
  return <RoomsApp initialRoom={room && /^room_[0-9a-f]{18}$/.test(room) ? room : null} />;
}
