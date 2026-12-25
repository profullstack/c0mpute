import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CodeBlock } from "@/components/CodeBlock";
import { FREE_TASK_RUNS, taskBySlug, TASKS } from "@/lib/models/tasks";
import { pageOg } from "@/lib/og";
import { TaskForm } from "./task-form";

type Props = { params: Promise<{ task: string }> };

export const generateStaticParams = () => TASKS.map((t) => ({ task: t.slug }));

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const t = taskBySlug((await params).task);
  if (!t) return {};
  const path = `/tasks/${t.slug}`;
  return { title: t.title, description: t.description, alternates: { canonical: `https://c0mpute.com${path}` }, ...pageOg(t.title, t.description, path) };
}

export default async function TaskPage({ params }: Props) {
  const t = taskBySlug((await params).task);
  if (!t) notFound();
  const file = t.fields.find((f) => f.type === "image" || f.type === "audio");
  const call = file
    ? `jq -n --rawfile f <(base64 -w0 ${file.type === "image" ? "photo.jpg" : "talk.mp3"}) '{"${file.name}": $f, ${t.example}}' |\n  curl -sS https://c0mpute.com/v1/tasks/${t.slug} \\\n    -H "Authorization: Bearer $C0MPUTE_API_KEY" -H "content-type: application/json" -d @-`
    : `curl -sS https://c0mpute.com/v1/tasks/${t.slug} \\\n  -H "Authorization: Bearer $C0MPUTE_API_KEY" -H "content-type: application/json" \\\n  -d '{"series": [112, 118, 132, 129, 121, 135, 148, 148], ${t.example}}'`;
  return (
    <div className="max-w-4xl mx-auto px-6 py-16 space-y-10">
      <header className="space-y-3">
        <p className="comment">
          <Link href="/tasks">// tools</Link>
        </p>
        <h1 className="text-2xl font-bold accent">{t.title}</h1>
        <p className="leading-relaxed">{t.description}</p>
        <p className="text-sm">
          ${t.priceUsd} per {t.unit}. The first {FREE_TASK_RUNS} runs a day are free with an account.
        </p>
      </header>
      <TaskForm slug={t.slug} fields={t.fields} models={t.models} />
      <section className="space-y-3">
        <h2 className="text-lg font-bold accent">by API</h2>
        <CodeBlock>{call}</CodeBlock>
        <p className="text-sm leading-6">
          The answer holds {t.output}. Get a key at <Link href="/account">/account</Link>.
        </p>
      </section>
      <section className="space-y-3">
        <h2 className="text-lg font-bold accent">good to know</h2>
        <ul className="list-disc pl-6 text-sm leading-6">
          {t.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
          <li>The first run after a quiet spell can take a few minutes while a node loads the model.</li>
          <li>Your file goes to one node on the network, which runs the model. Do not send anything secret.</li>
          <li>
            Models:{" "}
            {t.models.map((m, i) => (
              <span key={m}>
                {i > 0 && ", "}
                <a href={`https://huggingface.co/${m}`}>{m}</a>
              </span>
            ))}
          </li>
        </ul>
      </section>
      <nav className="text-sm" aria-label="Other tools">
        More:{" "}
        {TASKS.filter((o) => o.slug !== t.slug).map((o, i) => (
          <span key={o.slug}>
            {i > 0 && " · "}
            <Link href={`/tasks/${o.slug}`}>{o.label}</Link>
          </span>
        ))}
      </nav>
    </div>
  );
}
