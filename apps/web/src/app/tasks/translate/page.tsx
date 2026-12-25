import type { Metadata } from "next";
import Link from "next/link";
import { CodeBlock } from "@/components/CodeBlock";
import { MAX_TRANSLATE_CHARS, TRANSLATE_MODEL } from "@/lib/models/translate";
import { pageOg } from "@/lib/og";
import { TranslateForm } from "./translate-form";

const title = "Translate text with an open model";
const description = "Translate emails, product text and documents between major languages with Tencent's open Hy-MT3 model. In the browser or through an OpenAI-compatible API.";

export const metadata: Metadata = { title, description, alternates: { canonical: "https://c0mpute.com/tasks/translate" }, ...pageOg(title, description, "/tasks/translate") };

export default function TranslatePage() {
  return (
    <div className="max-w-4xl mx-auto px-6 py-16 space-y-10">
      <header className="space-y-3">
        <p className="comment">
          <Link href="/tasks">// tools</Link>
        </p>
        <h1 className="text-2xl font-bold accent">{title}</h1>
        <p className="leading-relaxed">{description}</p>
        <p className="text-sm">Billed like a chat message, by the length of the text.</p>
      </header>
      <TranslateForm />
      <section className="space-y-3">
        <h2 className="text-lg font-bold accent">by API</h2>
        <CodeBlock>{`curl -sS https://c0mpute.com/v1/chat/completions \\
  -H "Authorization: Bearer $C0MPUTE_API_KEY" -H "content-type: application/json" \\
  -d '{"model": "${TRANSLATE_MODEL}", "messages": [{"role": "user", "content":
       "Translate the following text into Spanish. Note that you should only output the translated result without any additional explanation:\\n\\nThe invoice is due on Friday."}]}'`}</CodeBlock>
      </section>
      <section className="space-y-3">
        <h2 className="text-lg font-bold accent">good to know</h2>
        <ul className="list-disc pl-6 text-sm leading-6">
          <li>Have a speaker check anything that matters. In our test a Swahili translation got the day of the week wrong.</li>
          <li>Up to {MAX_TRANSLATE_CHARS.toLocaleString("en-US")} characters at a time.</li>
          <li>Your text goes to one node on the network, which runs the model. Do not send anything secret.</li>
        </ul>
      </section>
    </div>
  );
}
