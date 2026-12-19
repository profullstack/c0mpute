# Preview inference fleet maintenance

Which models would lose their last provider on your account if you restarted
these workers together? The preview reads fleet reports and groups workers
into suggested batches. It never schedules work or changes a node.

## Run it

In a checkout with Bun and a signed-in CLI, this works with the existing
`fleet ls` API, including c0mpute 0.3.199.

```sh
bun bin/fleet-plan.ts --all
bun bin/fleet-plan.ts --tag rack-a --json
```

With the updated CLI and server, use `c0mpute fleet plan --all`. Replace
`--all` with one tag or a space-separated list of node IDs. In the dashboard,
select nodes and choose **preview maintenance**. In the TUI Fleet tab, press
**v** to preview the selection or highlighted node. Esc closes the preview.

The authenticated API accepts a JSON body at `POST /api/v1/fleet/plan`.
The MCP tool `fleet_plan` takes the same arguments. Use one selector.

```json
{"tag":"rack-a"}
```

## Read the plan

Suppose A and B both report model X. Only C reports Y. Taking all three
offline would leave both models uncovered. The preview proposes A and B in
separate batches and holds C until another worker reports Y.

- `models` shows provider counts before and after taking the entire selection
  offline at once. `gaps` lists the model IDs that fall to zero.
- `held` lists selected nodes left out of the batches and explains why.
  `excluded` lists workers omitted from the provider counts.
- `batches` assumes every earlier batch has recovered. Selecting a batch on
  the dashboard only changes the checked boxes. After maintenance, wait for
  fresh reports and verify the affected models with real requests. Preview
  the remaining nodes again before continuing.

Counts use distinct, verified nodes on this account, including workers outside
the selected tag. Each must be online, unpaused, free of pending commands
and have a signed report at most 180 seconds old. The planner uses the exact
model IDs reported by the runtime. A worker reporting the maximum 64 IDs
can count as a provider for those IDs but stays out of batches because its
inventory may be incomplete.

Two IDs can point to the same physical GPU or inference server. Check failure
domains, available throughput, active jobs, hosted replicas and storage
separately. The preview cannot guarantee availability or migrate workloads.

## Why this fits c0mpute

The TalosCon agenda includes data center migration and private AI management.
Talos Director coordinates host maintenance and Talos Cupar manages model and
GPU placement. c0mpute already elects app primaries and repairs replicas
through the peer network. Operators can use the same principle of checking
coverage before maintenance without handing the scheduler control of their
machines. This implementation uses c0mpute's own signed worker reports and
fleet selectors. It needs no Talos software or service.

A useful next step is to distinguish independent inference runtimes, then
verify a second worker can answer a probe before proposing a restart. Live
VM migration across unrelated peers would require compatible hosts, trusted
state transfer and explicit operator consent.

Public references reviewed on 2026-12-19

- https://www.taloscon.com/index.html
- https://www.siderolabs.com/blog/introducing-talos-director
- https://www.siderolabs.com/talos-linux-for-ai
- https://c0mpute.com/docs#fleet
- https://c0mpute.com/protocol
