import type { Metadata } from "next";
import Link from "next/link";
import { FREE_TASK_RUNS, TASKS } from "@/lib/models/tasks";
import { pageOg } from "@/lib/og";

const title = "Image, 3D, audio and forecast tools on open models";
const description = "Remove a background, upscale a photo, turn it into a 3D model, find objects, tell speakers apart or forecast a series. In the browser or by API, on the c0mpute network.";

export const metadata: Metadata = { title, description, alternates: { canonical: "https://c0mpute.com/tasks" }, ...pageOg(title, description, "/tasks") };

export default function TasksPage() {
  return (
    <div className="max-w-4xl mx-auto px-6 py-16 space-y-10">
      <header className="space-y-3">
        <p className="comment">// one job each</p>
        <h1 className="text-2xl font-bold accent">Tools that do one thing</h1>
        <p className="leading-relaxed">
          Open models on the c0mpute network. Try each in the browser, or call it with one request. {FREE_TASK_RUNS} runs a day are free with an
          account; after that you pay per run, and the node that did the work earns from it.
        </p>
      </header>
      <ul className="grid gap-4 sm:grid-cols-2">
        {TASKS.map((t) => (
          <li key={t.slug} className="border border-[var(--color-rule)] p-4 space-y-2">
            <h2 className="font-bold">
              <Link href={`/tasks/${t.slug}`}>{t.title}</Link>
            </h2>
            <p className="text-sm leading-6">{t.description}</p>
            <p className="text-sm accent">
              ${t.priceUsd} per {t.unit}
            </p>
          </li>
        ))}
        <li className="border border-[var(--color-rule)] p-4 space-y-2">
          <h2 className="font-bold">
            <Link href="/tasks/translate">Translate text</Link>
          </h2>
          <p className="text-sm leading-6">Emails, product text and documents between major languages, with Tencent&apos;s open Hy-MT3 model.</p>
          <p className="text-sm accent">billed like a chat message</p>
        </li>
      </ul>
    </div>
  );
}
