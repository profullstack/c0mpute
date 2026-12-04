# Set up a node as an operator, in one command

`bin/c0mpute-node-operator.sh` (served at <https://c0mpute.com/operator.sh>) turns a Linux machine into a
c0mpute node that stores, hosts sites and rents out desktops. It asks for the sudo password once, at the
start, and then runs to the end without another question.

On a machine where you are signed in to c0mpute, make a one-time enrollment token:

```sh
c0mpute fleet token create --name work-laptop --expires 30m --max-uses 1
```

On the new machine, as the user the node should run as:

```sh
curl -fsSL https://c0mpute.com/operator.sh | bash -s -- --enroll c0e_...
```

Useful flags (all optional; `--help` lists every one):

| flag | what it does |
|---|---|
| `--name work.losgatos.example.com` | the node's name |
| `--rate 0.06` | your price for a desktop per hour (default: the site's rate) |
| `--max-rentals 4` | rentals at once (default: by RAM, 1 to 4) |
| `--hosting-gib 100` | disk offered for site hosting |
| `--kinds desktop,shell` | what to rent out; `shell` needs a public address and open ports |
| `--no-rent` | storage and hosting only: no rentals, no guard |
| `--tailscale-authkey tskey-...` | join your tailnet |
| `--w3bs-token fj_...` | join your fleet on w3bs.org/fleet |
| `--authorize-key "ssh-ed25519 ..."` | let that key SSH in as you |

## What it sets up

1. Docker if it is missing, and your user in the `docker` group.
2. c0mpute itself (`install.sh`), linked to your account with the token.
3. Roles `storage`, `hosting` and `rent` in `config.toml` (a backup is written beside it).
4. The root egress guard (`c0mpute-apps-guard` service and timer), which keeps rented boxes off your LAN,
   off the machine itself and off cloud metadata addresses. Its binary is a root-owned copy in
   `/usr/local/libexec/c0mpute-guard/`.
5. `c0mpute-guard-sync.path`, which copies a new c0mpute binary into that directory when c0mpute upgrades
   itself. The worker trusts only a guard of its own version, so without this, rentals stop quietly after
   every upgrade. Your user is already root-equivalent on the machine (docker group, sudo), so this gives
   it no new power; `--no-guard-sync` leaves it out.
6. The worker as a service that survives reboots, restarted so it starts renting.
7. Checks: linked, guard trusted, worker hosting. It exits non-zero and names the line if one fails.

It is safe to run again: every step checks what is already there.

## Which nodes may rent

c0mpute.com gives Linux rentals only to its own nodes: the ones in `C0MPUTE_RENT_HOSTS`, and any node
linked to one of the site's own (admin) accounts. So a machine set up with a token from such an account
starts taking desktop orders within about five minutes, with nothing to change on the site.

## What you are agreeing to

A rented desktop is a container on your machine. The guard blocks it from your LAN and from the host, but
its internet traffic leaves from that machine's connection. Do not run this where that is not acceptable.
