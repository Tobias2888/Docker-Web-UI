# Bandwidth limits

You can cap how fast a container may download from and upload to the internet.

- **Per container:** the *Bandwidth limit* card on the container page.
- **Per stack:** the *Default bandwidth limit* card on the stack's *Config* tab. It applies to each container of the stack that has no limit of its own; a container's own limit always wins.

Values are in Mbit/s. Leave a field empty for unlimited. Both need `manage` on the stack; for containers outside a managed stack, the role `global_operator`, `global_maintainer` or `admin`.

## What is limited

Only internet traffic. Traffic to private and local addresses is not touched, so a container talking to its database, another container or your NAS keeps full speed:

`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `fc00::/7`, `fe80::/10`, `::1`.

## How it works

Docker has no bandwidth setting, so Docker Web UI uses Linux traffic control (`tc`) inside the container's network namespace:

- **Upload:** an HTB qdisc shapes outgoing traffic to public addresses.
- **Download:** an ingress policer drops incoming traffic from public addresses above the limit (TCP slows down to match). No kernel module beyond the usual `sch_htb`/`sch_ingress` is needed.

The work is done by a short-lived helper container (`dwui-nettools:1`, Alpine plus `iproute2`) that joins the container's network with the `NET_ADMIN` capability, runs `tc`, and is removed. The image is built on each server the first time it's needed, so that server needs to reach the Alpine package mirror once. Docker Web UI itself needs no extra privileges, and SSH servers work the same as the local one.

Limits are stored in the database by container name (stacks: by stack name), so they survive restarts and `docker compose up` recreating the container. They are applied again every time a container starts, and once for all containers whenever Docker Web UI connects to a server.

## What can't be limited

- Containers with `network_mode: host`: limiting them would throttle the whole server.
- Containers with `network_mode: none` or `network_mode: container:…` (set the limit on the container whose network is shared).

A stopped container keeps its limit; it's applied when the container starts.
