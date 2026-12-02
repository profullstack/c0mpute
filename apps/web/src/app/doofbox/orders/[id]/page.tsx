import Link from "next/link";
import { OrderView } from "./order-view";

export const dynamic = "force-dynamic";

export const metadata = { title: "your doofbox — c0mpute", robots: { index: false } };

export default async function DoofboxOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-6">
      <p className="text-sm">
        <Link href="/doofbox">← doofbox</Link>
      </p>
      <OrderView id={id} />
    </div>
  );
}
