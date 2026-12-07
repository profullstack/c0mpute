# DIP 0049: pick your desktop, get your own VM

Status: live (2026-12-04, node 0.3.170)

## What

A rent-a-desktop order (DIP 0038, metered by DIP 0048) can name the desktop environment:

```sh
c0mpute rent desktop --desktop kde          # or gnome, or xfce
POST /api/v1/rentals {"kind": "desktop", "desktop": "kde", "minutes": 120}
```

With a name, the renter gets **a whole virtual machine of their own**: Debian 13 with that desktop, logged in as
a normal user with **passwordless sudo**. The user is named after their account. Without a name nothing changes:
the standard desktop is still the Xfce container, with no root.

Free minutes, block metering, the price match and the browser viewer (c0mpute.com/desktop) are DIP 0048's,
unchanged. A VM desktop costs the host's same hourly rate.

## Why a VM

Renters asked for root and for a choice of desktop. Root in the container desktop would mean handing out
capabilities on the host's kernel, on machines that are someone's home. GNOME and KDE also want a real init and
a real session, which the container does not have. A VM gives both: root is inside the guest's own kernel, and
the desktop is a stock distribution install started by its own display manager.

## How it runs: QEMU in the container we already have

The VM is not a new runtime on the host. It is **QEMU/KVM inside a rental container**:

- image `ghcr.io/profullstack/c0mpute-desktop-vm:<flavor>` (`rent/desktop-vm/`): Debian slim, QEMU, and the
  base disk of that desktop. The entrypoint makes a copy-on-write overlay of the disk and boots it with
  `-enable-kvm`, QEMU's own VNC server on 5901, and a USB tablet so the pointer tracks.
- the node starts it with the container desktop's exact flags plus `--device /dev/kvm` and the group that owns
  that device, 6 GiB and 4 CPUs (the guest gets the limits less QEMU's share), and `C0_USER`.

So everything the container desktop relies on still holds, with no new code path:

| | how |
|---|---|
| Network guard | the container sits on the guarded `c0mpute-apps` bridge; the VM's traffic is QEMU's user-mode NAT, which leaves from the container, so the same rules apply: no private ranges, no metadata, nothing to the host, no outbound mail |
| Reached over the network only | QEMU's VNC is published on the host's loopback port; `/c0mpute/desktop/1` and the gateway bridge are unchanged |
| Expiry | the container's CMD waits on the expiry file and ends the container, and the VM with it |
| Hardening | `--cap-drop ALL`, `no-new-privileges`, uid 1000; the only addition is the KVM device |
| Password | the rental's password is the VNC password (its first 8 characters, as VNC auth works) and the renter's login password |

## The renter's user

The site sends `user` with the order: the account's username when the guest would accept it (a lowercase
letter, then letters, digits, `_` or `-`, at most 32), else `c0-` and six characters of the account id. The
host passes the name and the password to the guest as **systemd credentials** (SMBIOS type 11,
`io.systemd.credential.binary:c0.user` / `c0.password`); nothing is written into the image. A oneshot unit in
the guest (`c0-rental-setup`, before the display manager) creates the user, writes
`<user> ALL=(ALL) NOPASSWD:ALL`, and sets auto-login for LightDM, SDDM or GDM, whichever the image has.

Nothing persists: the overlay disk lives in the container and is deleted with it.

## Hosts

VM desktops are opt-in per host, `[rent] desktops = ["xfce", "kde", "gnome"]` (operator.sh `--desktops`). A host
reports a flavor in its signed poll (`desktops`) only when the `desktop` kind is ready, the machine has
`/dev/kvm`, and that image is pulled. The images are 1 to 3 GiB each.

The site gives a VM order only to a host that reports its flavor, and the price match for it is among such
hosts only. When no ready host has the flavor the order is refused at once (409 `no_host`, with the flavors
that are on offer) instead of waiting out the 30-minute pending timeout. A node older than this DIP reports no
flavors, so it is never handed a VM order it would have run as a container.

A machine with no KVM (a VPS without nested virtualization) keeps serving the container desktop.

## Images

`rent/desktop-vm/build-base.sh <flavor> out/base.qcow2` boots Debian's own `generic` cloud image once under KVM
with cloud-init told (over SMBIOS, from a loopback-only seed server) to install the desktop and the setup
unit, disable cloud-init and power off. No root is needed to build. `desktop-vm.yml` builds all three, runs
`smoke.sh` (the node's flags, wait for the guest to make the user, VNC answers, a drawn desktop on the
screen via QEMU's monitor) and pushes them. The node pins the digests.

## Not in this DIP

- Persistent disks: a VM is new every time.
- Shells as VMs. (Shells on hosts with no public address: done in DIP 0038, "Shell access over the c0mpute network".)
- GPU passthrough, sound, clipboard sharing.
