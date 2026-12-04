# A rented desktop as a real VM (DIP 0049): QEMU/KVM in a container, so the
# node's network guard, port publishing and expiry work exactly as they do for
# the container desktop, and the renter gets a whole machine with root.
#
#   rent/desktop-vm/build-base.sh kde out/base.qcow2
#   docker build -f rent/desktop-vm/Dockerfile --build-arg FLAVOR=kde -t c0mpute-desktop-vm:kde .
#
# Run by the node with --device /dev/kvm and the kvm group added.
FROM debian:13-slim
RUN apt-get update -q \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends qemu-system-x86 qemu-utils socat ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 1000 --create-home --shell /bin/sh c0vm \
 && mkdir -p /vm/run && chown 1000:1000 /vm/run
ARG FLAVOR=xfce
COPY --chmod=0644 out/base.qcow2 /vm/base.qcow2
COPY --chmod=0755 rent/desktop-vm/entrypoint.sh /usr/local/bin/desktop-vm
COPY --chmod=0755 rent/desktop-vm/screen.sh /usr/local/bin/desktop-vm-screen
RUN echo "$FLAVOR" > /vm/flavor
USER 1000
EXPOSE 5901
ENTRYPOINT ["/usr/local/bin/desktop-vm"]
