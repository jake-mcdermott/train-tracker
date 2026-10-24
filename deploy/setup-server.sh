#!/usr/bin/env bash
# One-off setup for a fresh Hetzner Cloud server (Fedora image) to run Live
# Dublin Trains. Run as root on the server:
#   ssh root@SERVER_IP 'bash -s' < deploy/setup-server.sh
# It installs Podman and Tailscale, turns on automatic security updates, and
# creates an unprivileged "trains" user that the app runs as.
set -euo pipefail

echo "== Updates and packages"
dnf -y upgrade
dnf -y install podman rsync dnf-automatic
# Updates install themselves every day (dnf5 on Fedora 41+, older dnf before).
mkdir -p /etc/dnf
printf '[commands]\napply_updates = yes\nreboot = when-needed\n' > /etc/dnf/automatic.conf
systemctl enable --now dnf5-automatic.timer 2>/dev/null \
  || systemctl enable --now dnf-automatic-install.timer 2>/dev/null \
  || systemctl enable --now dnf-automatic.timer

echo "== Tailscale"
curl -fsSL https://tailscale.com/install.sh | sh
systemctl enable --now tailscaled

echo "== App user"
id trains >/dev/null 2>&1 || useradd --create-home --shell /bin/bash trains
mkdir -p /home/trains/.ssh /home/trains/app /home/trains/.config/containers/systemd
# Let the same SSH key that reaches root reach the trains user (for deploys).
cp /root/.ssh/authorized_keys /home/trains/.ssh/authorized_keys
chmod 700 /home/trains/.ssh && chmod 600 /home/trains/.ssh/authorized_keys
chown -R trains:trains /home/trains
# Keep the trains user's services running without anyone logged in.
loginctl enable-linger trains

echo "== SSH: keys only"
# A drop-in that sorts before the cloud image's own (first setting wins), so
# passwords stay off whatever 50-cloud-init.conf says.
mkdir -p /etc/ssh/sshd_config.d
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' \
  > /etc/ssh/sshd_config.d/10-keys-only.conf
sshd -t
systemctl reload sshd

cat <<'MSG'

Done. Next:
  1. tailscale up                 (on this server; log in with the link it prints)
  2. From your PC, in ~/Projects/train-tracker:
       SERVER=SERVER_IP ./deploy/push.sh
  3. On this server:  tailscale funnel --bg 3100
     Note the https://<name>.<tailnet>.ts.net address it prints.
MSG
