# Handoff: #389 Scallion OpenVPN gateway (2026-12-25)

## Done
- Verified: gateway shipped (v0.3.182), revoke ends live session (v0.3.215), both in released 0.3.230.
- Test image `ovpn389` (debian:trixie + openvpn) built on dev2 and inference.vienna (`ssh vienna2`), files in `~/scratch/ovpn389` there.

## Blockers
- None. Scallion needs a c0mpute account: run the gateway on dev2 (has ~/.c0mpute/chat.json); inference.vienna has none. Never copy the key off dev2.

## Next steps
1. Gateway container `ovpn389-gw` on dev2 (udp 60194, then tcp), stock client container on inference.vienna, over the internet, real circuits.
2. Check: connect, DNS, HTTPS, exit IP differs, ICMP/UDP/IPv6 dropped, leak capture, two devices, revoke live, fail closed, gateway restart, rootless.
3. Fix bugs found; write results into docs/protocol/scallion-openvpn-gateway.md; correct stale "not tested" lines; PR, merge, release if Rust changed.
4. Comment on #389 (stays open: #386 independent review, phones). Doctor must keep saying not ready.
5. Promote through myna: "experimental gateway, own devices, entry sees your IP". Never claim a VPN product or anonymity.
6. Delete this file before the PR; remove containers and images on both hosts.
