import { redirect } from "next/navigation";

// The short address for the earnings page. /dashboard/earnings sends a signed-out visitor to sign in.
export default function EarningsIndex() {
  redirect("/dashboard/earnings");
}
