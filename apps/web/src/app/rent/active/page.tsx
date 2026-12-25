import { ActiveList } from "./active-list";

export const metadata = { title: "active rentals — c0mpute", robots: { index: false } };

export default function ActiveRentalsPage() {
  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-12 space-y-6 text-sm">
      <header className="space-y-1">
        <h1 className="text-2xl font-bold accent">active rentals</h1>
        <p className="comment">// everything rented on c0mpute right now</p>
      </header>
      <ActiveList />
    </div>
  );
}
