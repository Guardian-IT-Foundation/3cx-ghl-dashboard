#!/usr/bin/env bash
# First-boot setup inside the VM (run by cloud-init). Safe to re-run.
set -euo pipefail
exec > >(tee -a /var/log/stack-bootstrap.log) 2>&1
echo "== stack bootstrap $(date) =="
source /opt/stack/settings.env

# ---- Docker Engine from Docker's official repo ----
if ! command -v docker >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  cat > /etc/apt/sources.list.d/docker.sources <<SRC
Types: deb
URIs: https://download.docker.com/linux/debian
Suites: $(. /etc/os-release && echo "$VERSION_CODENAME")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
SRC
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
mkdir -p /etc/docker
echo '{ "log-driver": "local", "log-opts": { "max-size": "10m" }, "live-restore": true }' > /etc/docker/daemon.json
systemctl restart docker
usermod -aG docker "$VM_USER" || true

# ---- App source + image ----
mkdir -p /opt/app && tar -xzf /opt/stack/app.tar.gz -C /opt/app --strip-components=1
docker build -f /opt/app/deploy/Dockerfile -t calls-dashboard:1.0 /opt/app

# ---- Base stack: Traefik + socket proxy + Portainer ----
cp /opt/app/deploy/portainer/base-stack.yml /opt/app/deploy/portainer/tenant-stack.yml /opt/stack/
mkdir -p /opt/stack/dynamic && cp /opt/app/deploy/traefik/dynamic/* /opt/stack/dynamic/
# admin allow-list
python3 - <<PY
import re
p='/opt/stack/dynamic/middlewares.yml'; s=open(p).read()
ips=[x.strip() for x in "$ADMIN_IPS".split(',') if x.strip()]
block='\n'.join(f'          - {ip}' for ip in ips)
s=re.sub(r'(sourceRange:\n)(?:\s+- .*\n)+', lambda m: m.group(1)+block+'\n', s, count=1)
open(p,'w').write(s)
PY
HT=$(docker run --rm httpd:2.4-alpine htpasswd -nbB admin "$TRAEFIK_PASS" | tr -d '\r\n')
cat > /opt/stack/base.env <<ENV
ACME_EMAIL=$ACME_EMAIL
PORTAINER_HOST=portainer.$BASE_DOMAIN
TRAEFIK_HOST=traefik.$BASE_DOMAIN
TRAEFIK_DASHBOARD_USER='$HT'
ENV
chmod 600 /opt/stack/base.env /opt/stack/portainer_admin_password
cd /opt/stack && docker compose -f base-stack.yml --env-file base.env up -d

# ---- Optional first tenant ----
if [ -f /opt/stack/first-tenant.env ]; then
  set -a; source /opt/stack/first-tenant.env; set +a
  if [ -n "${DASHBOARD_ADMIN_PASS:-}" ]; then   # turn the generated password into a scrypt hash, drop the plain text
    H=$(docker run --rm calls-dashboard:1.0 node scripts/hash-password.js "$DASHBOARD_ADMIN_PASS" | tr -d '\r\n')
    sed -i "/^DASHBOARD_ADMIN_PASS=/d; s|^DASHBOARD_USERS=.*|DASHBOARD_USERS='admin:$H'|" /opt/stack/first-tenant.env
    unset DASHBOARD_ADMIN_PASS
  fi
  docker compose -p "tenant-$TENANT" -f tenant-stack.yml --env-file first-tenant.env up -d
  if [ "${DEMO_MODE:-false}" = "true" ]; then
    docker compose -p "tenant-$TENANT" -f tenant-stack.yml --env-file first-tenant.env run --rm app node --disable-warning=ExperimentalWarning scripts/seed-demo.js
    docker compose -p "tenant-$TENANT" -f tenant-stack.yml --env-file first-tenant.env restart app
  fi
fi

# ---- Host hardening ----
ufw default deny incoming && ufw default allow outgoing && ufw allow OpenSSH && ufw --force enable
cat > /etc/apt/apt.conf.d/20auto-upgrades <<APT
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT
printf '[sshd]\nenabled = true\nbackend = systemd\n' > /etc/fail2ban/jail.local
systemctl enable --now fail2ban unattended-upgrades

IP=$(hostname -I | awk '{print $1}')
cat > /root/STACK-INFO.txt <<INFO
Stack ready $(date)
Portainer (LAN):    https://$IP:9443     user: admin
Portainer (public): https://portainer.$BASE_DOMAIN   (admin IPs only)
Traefik dashboard:  https://traefik.$BASE_DOMAIN     user: admin
First tenant:       ${DOMAIN:+https://$DOMAIN}
Passwords were printed on the Proxmox host when the VM was created.
Logs: /var/log/stack-bootstrap.log
INFO
touch /opt/stack/.bootstrapped
echo "== bootstrap complete =="
