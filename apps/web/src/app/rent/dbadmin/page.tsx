import { DbadminPanel } from "./dbadmin-panel";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "rent-a-dbadmin: an AI Postgres DBA billed at usage, on c0mpute",
  description:
    "Rent an AI database administrator for your Postgres database. On a daily or weekly schedule it runs a read-only health check (bloat, missing and unused indexes, slow queries, connections, cache) and reports ranked findings with the exact SQL to fix each one. Billed at usage plus 5% from your c0mpute balance, about a cent per check.",
  alternates: { canonical: "https://c0mpute.com/rent/dbadmin" },
};

export default function RentDbadminPage() {
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-8">
      <header className="space-y-3">
        <h1 className="text-2xl font-bold accent">rent-a-dbadmin</h1>
        <p className="comment">// an AI Postgres DBA that checks your database and tells you exactly what to fix</p>
        <p className="text-sm leading-7">
          Give it a connection URL for a <strong>read-only</strong> role. Daily or weekly (or when you press run) it connects from a sandboxed c0mpute
          exec host in a read-only session and checks table and index sizes, bloat and vacuum, foreign keys without an index, indexes nothing uses,
          sequential scans on big tables, the cache hit ratio, connections, long-running and slowest queries (with pg_stat_statements). You get ranked
          findings, each with the exact SQL that fixes it, and a written review from a model on the c0mpute network.
        </p>
        <p className="text-sm leading-7">
          <strong className="accent">It never changes your database.</strong> Every session is <code>default_transaction_read_only</code> with a 15 s
          statement timeout; fixes are for you to run. The URL is stored encrypted and deleted when you stop it.
        </p>
        <p className="text-sm leading-7">
          <strong className="accent">Price: usage + 5%.</strong> The model&apos;s tokens at the network&apos;s posted price, plus the probe&apos;s exec
          time ($0.001 + $0.0001 a second) with a 5% fee. About a cent a check. A check that cannot reach your database costs nothing. You set a total
          spend cap.
        </p>
      </header>
      <DbadminPanel />
      <section className="text-sm leading-7 space-y-2">
        <h2 className="font-bold">make a read-only role</h2>
        <pre className="text-xs overflow-x-auto p-3 border border-[var(--color-rule)]">{`CREATE ROLE c0mpute_dba LOGIN PASSWORD '...';
GRANT pg_read_all_stats TO c0mpute_dba;          -- sizes, activity, pg_stat_statements
GRANT CONNECT ON DATABASE yourdb TO c0mpute_dba;
GRANT USAGE ON SCHEMA public TO c0mpute_dba;
-- the URL: postgres://c0mpute_dba:...@db.example.com:5432/yourdb?sslmode=require`}</pre>
        <p>The host must accept connections from the internet (allow-list our exec hosts if you firewall it). Private and local addresses are refused.</p>
      </section>
      <section className="text-sm leading-7 space-y-2">
        <h2 className="font-bold">from an agent or the API</h2>
        <p>
          API: <code>POST /api/v1/dbadmins {"{url, goals, cadence, cap_usd}"}</code>, then <code>GET /api/v1/dbadmins/&lt;id&gt;</code> for findings and
          reports; <code>POST /api/v1/dbadmins/&lt;id&gt; {"{action: \"run\"}"}</code> to check now. MCP (<code>https://c0mpute.com/api/mcp</code>):{" "}
          <code>rent_dbadmin</code>, <code>dbadmin_status</code>, <code>dbadmin_control</code>, <code>list_dbadmins</code>.
        </p>
      </section>
    </div>
  );
}
