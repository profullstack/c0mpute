# DIP 0044: rent-a-mac

Status: live, waitlist only (2026-11-30). No Mac host exists yet; c0mpute.com/rent/mac takes emails until one does.

## What

c0mpute.com rents a macOS VM on a dedicated Apple silicon Mac by the day, for software development, building and
testing. The renter opens it from a phone or any browser with the c0mpute.com/desktop app (noVNC), or with any VNC
client or macOS Screen Sharing through `c0mpute rent connect`, and signs in to macOS as a user of their own (named from their c0mpute account; `c0` on hosts from before own user names) with the rental's
password. Billed from the c0mpute balance at **2x our cost per day**.

Surfaces: web `/rent/mac`, `/solutions/mac`; API `GET /api/v1/rentals/mac` (is one free, the price) and
`POST /api/v1/rentals {kind: "mac", days, accept_apple_sla: true}` (+ the DIP 0038 `/<id>`, `/extend`, `/stop`);
CLI `c0mpute rent mac --days N --accept-apple-sla`, `c0mpute rent connect <id>`; MCP `rent_box` with kind `mac`;
notify-me `POST /api/v1/notify {topic: "rent-mac"}`.

## Apple's license (the constraint everything follows)

The macOS Software License Agreement (macOS Tahoe 26, https://www.apple.com/legal/sla/docs/macOSTahoe.pdf):

- 2B(iii): up to two additional macOS instances in VMs "on each Apple-branded computer", for development,
  testing, macOS Server or personal non-commercial use, and not for "service bureau, time-sharing, terminal
  sharing, relay service or other similar types of services" except as section 3 allows.
- 3A: a Mac may be leased "for the sole purpose of providing Permitted Developer Services" (continuous
  integration, software development, building from source, automated testing, developer tools); "each lease
  period must be for a minimum period of twenty-four (24) consecutive hours"; the lessee "must have sole and
  exclusive use and control of the Apple Software and the Apple-branded hardware on which it is installed"; each
  lessee agrees to the license; and "Each Lessor must provide Apple with advance notice prior to leasing"
  (https://developer.apple.com/contact/macos-license/).
- 3D: for a leased copy, "a Lessor may only virtualize a single instance or copy of the Apple Software as a
  provisioning tool".

How the code follows it (we quote the license, we do not interpret it beyond this):

| Rule | Enforced by |
| --- | --- |
| Apple-branded hardware only | `rent_mac::apple_hardware`: macOS, aarch64, a Mac model from `sysctl hw.model`. Elsewhere the `mac` kind compiles but is never offered. |
| One VM per leased Mac (3D) | `rent_mac::VMS_PER_HOST = 1`; the node refuses a second (`this Mac is leased`); c0mpute.com hands a host a Mac only when its signed poll says `mac_free: 1` and it has no Mac rental. |
| Sole use of the Mac (3A(iii)) | `rent::mac_dedicated`: a Mac host runs `roles = ["rent"]` and `[rent] kinds = ["mac"]` only, or Macs are not offered. |
| 24-hour minimum (3A(ii)) | Whole days, 1 to 30. A renter who stops early keeps the Mac reserved until the paid time runs out (`rent_mac::holds_slot`, kept in the node's state file), so no one else leases it inside their lease. |
| Developer use + agreement (3A(i)) | `accept_apple_sla: true` is required to rent (web checkbox, `--accept-apple-sla`, MCP arg); the accepted terms version and time are stored on the rental (`terms`). |
| Advance notice to Apple | c0mpute.com sells no Mac until `C0MPUTE_RENT_MAC_APPLE_NOTICE` holds the date the notice was sent (an ISO date). |

## Money

Same as DIP 0038: Infernet `usage-charge`, house kind **`rent.mac`** (provider `house`), nothing charged until the
host reports the VM running, idempotent chunks `rent:<id>:start:<n>`, extensions `rent:<id>:x<days_paid>:<n>`, no
refund for days left.

- Price per day = 2 x `C0MPUTE_RENT_MAC_HOST_USD_PER_DAY` (our cost of one Mac host for a day; the whole Mac is the
  lessee's, so one rental carries the whole host). **Default $6**: a Scaleway Mac mini M4 (M4-S, 16 GB) is EUR 0.22
  an hour, about $5.70 a day, the cheapest current-generation Apple silicon we could rent by the day. So the
  default price is **$12/day**.
- The price is stored on the rental (`price_usd_per_day`), so a later cost change never reprices a running lease.
- Chunks shrink so each charge stays within Infernet's $50 cap (4 days per charge at $12).

## Host side (`c0mpute-core/src/rent_mac.rs`)

Runtime: a VM tool CLI over Apple's Virtualization.framework. **Lume** (trycua/cua, MIT) is the default. Tart moved
to FSL-1.1 (Functional Source License, Apache 2.0 after two years) in June 2026, which bars "Competing Use"; a paid
VM rental may be that, so we do not depend on it. `[rent.mac] runtime = "tart"` exists for operators whose own
reading of that license allows it. We drive the CLI as a subprocess, like docker: no new Rust dependency, and the
code builds everywhere.

Per rental:

1. `lume clone <base_image> c0mpute-<rental id>` (APFS clone of the operator's prepared base VM), optional
   `lume set` for `[rent.mac] cpus` / `memory_gb`.
2. `lume run <vm> --no-display`, in its own process group so a worker restart does not take the VM down.
3. Wait for the guest's address (`lume get --format json` `ipAddress`), then its SSH.
4. Provision over SSH as the base image's admin (the password and user name on stdin, never in an argv on the host):
   create the renter's own user (never the setup admin or a system account; `c0` for older orders)
   as an administrator of their own VM with the rental password, turn Screen Sharing on, and delete the host's key
   from the guest so the host cannot log in to the renter's machine.
5. Wait for Screen Sharing on `<guest ip>:5900`. The desktop admit list (`desktop::Admit::set_targets`) now maps
   the rental id to that address; the `/c0mpute/desktop/1` stream and the gateway's `/desktop/v1/ws` bridge are the
   unchanged DIP 0038 path.

Stop, expiry and strays: the node stops and deletes the VM (`lume stop`, `lume delete --force`) when the renter
stops, at expiry, or when c0mpute.com no longer lists it, and deletes any `c0mpute-rent_*` VM it does not track. A
VM has no in-guest expiry file: if the worker is down at expiry the VM runs until it is back (nothing more is
charged either way).

Auth on the wire: macOS Screen Sharing offers Apple Remote Desktop auth (RFB 003.889, security type 30, user +
password); noVNC supports it since 1.4.0 (we ship 1.7.0). The desktop link carries `u: "c0"` for a Mac and the app
passes `{username, password}`. The same change lets the app take the 16-character passwords c0mpute.com issues
(it rejected anything over 8, which broke real rent-a-desktop links).

### Preparing a Mac host

1. Apple silicon Mac, current macOS, the c0mpute node, then `c0mpute rent host enable mac` (step 4 below): it
   installs Lume when it is missing (the `lume` plugin, `c0mpute install lume`, which runs Lume's installer with
   `--no-background-service`: the node drives the CLI, and `lume serve` would take port 7777) and pins its path in
   `[rent.mac] binary`, since `~/.local/bin` is usually not on a worker's PATH. A Homebrew `lume` is used as is.
2. `lume create c0mpute-mac-base --os macos --ipsw latest`, then in the VM: an admin account `admin` with
   passwordless sudo (`/etc/sudoers.d/admin`), Remote Login on with the host's key
   (`ssh-keygen -t ed25519 -N '' -f "<data dir>/rent/mac_ed25519"`, the `.pub` in `~admin/.ssh/authorized_keys`),
   Screen Sharing allowed for all users, no personal data. Shut it down.
3. Load the VM network guard (`rent_mac::pf_rules`): pass DNS to the host, block the host, private ranges,
   link-local and outbound mail (25, 465, 587) from `192.168.64.0/24` on `bridge100`; then
   `[rent.mac] isolated = true`.
4. `c0mpute rent host enable mac` (Apple hardware check; sets `roles = ["rent"]`, `[rent] kinds = ["mac"]`),
   `c0mpute rent host status` until it says ready, then restart the worker. A house Mac: add its peer id to
   `C0MPUTE_RENT_HOSTS`. A peer's Mac: `c0mpute node link` instead (see "Peer Macs").

## Peer Macs (2026-11-30)

Anyone's Apple silicon Mac can host, not only ours (Anthony: "let preshy rent his macbook out").

- c0mpute.com accepts a rental-host poll from a node that is not in `C0MPUTE_RENT_HOSTS` only when it offers
  `mac` and is linked to an account (`c0mpute node link`, the fleet link's verified owner). Such a node is handed
  Macs and nothing else (its reported kinds are cut to `mac`); Linux boxes stay on our own nodes.
- Money: a Mac rental on a peer's node is charged as Infernet node kind **`rent.mac.peer`** with provider
  `c0mpute:<peer id>`: the Mac's owner is credited the day price minus the house fee, through the same
  provider-earnings path as other node work (meta carries `operator_usd` / `house_fee_usd`). A Mac in
  `C0MPUTE_RENT_HOSTS` keeps house kind `rent.mac`.
- Everything else is unchanged: one VM per Mac, whole days, sole use, `accept_apple_sla`, and nothing sold until
  `C0MPUTE_RENT_MAC_APPLE_NOTICE` is set. The peer's Mac is the lessor's hardware for the license's purposes; the
  notice gate stays ours.

## Not done

- No Mac host is running; the page is a waitlist (`notify_leads`, admin export
  `GET /api/v1/books/leads?notify=rent-mac`) until one is and Apple has the notice.
- The base image's macOS version and specs are the operator's; the page does not promise a version.
- macOS 15 and 26 guests may need a random locally administered MAC address for Screen Sharing to connect
  (reported on Apple's developer forums); verify on the first host.
- The VM's disk is not size-capped beyond the base image's disk.
