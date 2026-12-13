#!/usr/bin/env bash
# Creates a ready-to-run Debian 13 VM on Proxmox VE with Docker, Traefik, Portainer and the
# 3CX→GHL dashboard. Run as root on the Proxmox host from the project folder:
#
#   BASE_DOMAIN=yourdomain.com ACME_EMAIL=you@yourdomain.com bash deploy/proxmox/create-vm.sh
#
# Optional first tenant:  FIRST_TENANT=acapella FIRST_TENANT_DOMAIN=calls.yourdomain.com
# Preview with sample data: DEMO=1  (first tenant runs in demo mode, login demo/demo)
set -euo pipefail

# ---------------- settings (override with environment variables) ----------------
VMID=${VMID:-$(pvesh get /cluster/nextid)}
NAME=${NAME:-calls-docker}
STORAGE=${STORAGE:-local-lvm}          # disk storage
SNIPPETS=${SNIPPETS:-local}            # storage with "snippets" content enabled
BRIDGE=${BRIDGE:-vmbr0}
VLAN=${VLAN:-}
CORES=${CORES:-2}
MEMORY=${MEMORY:-4096}
DISK=${DISK:-40G}
IPCONFIG=${IPCONFIG:-ip=dhcp}          # static: ip=192.168.1.60/24,gw=192.168.1.1
NAMESERVER=${NAMESERVER:-1.1.1.1}
VM_USER=${VM_USER:-admin}
SSH_KEY=${SSH_KEY:-/root/.ssh/authorized_keys}
TIMEZONE=${TIMEZONE:-America/New_York}
BASE_DOMAIN=${BASE_DOMAIN:?Set BASE_DOMAIN, e.g. BASE_DOMAIN=yourdomain.com}
ACME_EMAIL=${ACME_EMAIL:?Set ACME_EMAIL for Let\'s Encrypt}
ADMIN_IPS=${ADMIN_IPS:-10.0.0.0/8,172.16.0.0/12,192.168.0.0/16}   # add your office public IP
FIRST_TENANT=${FIRST_TENANT:-}
FIRST_TENANT_DOMAIN=${FIRST_TENANT_DOMAIN:-}
DEMO=${DEMO:-0}
START=${START:-1}
IMG_URL=${IMG_URL:-https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2}
# ---------------------------------------------------------------------------------

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
command -v qm >/dev/null || { echo "Run this on a Proxmox VE host."; exit 1; }
[ -s "$SSH_KEY" ] || { echo "SSH_KEY file $SSH_KEY not found (public key(s) to log in to the VM)."; exit 1; }
SNIP_DIR=$(pvesm path "$SNIPPETS:snippets/x" 2>/dev/null | xargs dirname) || true
if ! pvesm status --content snippets 2>/dev/null | awk 'NR>1{print $1}' | grep -qx "$SNIPPETS"; then
  echo "Storage '$SNIPPETS' doesn't allow snippets. Enable it with:"
  echo "  pvesm set $SNIPPETS --content \$(pvesm config $SNIPPETS 2>/dev/null | awk '/content/{print \$2}'),snippets"
  echo "(or in the UI: Datacenter → Storage → $SNIPPETS → Content → add Snippets)"; exit 1
fi
mkdir -p "$SNIP_DIR"

# ---- Debian cloud image (verified against Debian's SHA512SUMS) ----
CACHE=/var/lib/vz/template/cache; mkdir -p "$CACHE"
IMG="$CACHE/$(basename "$IMG_URL")"
if [ ! -f "$IMG" ]; then
  echo "Downloading $IMG_URL"; wget -q --show-progress -O "$IMG.part" "$IMG_URL"
  wget -q -O "$CACHE/SHA512SUMS" "$(dirname "$IMG_URL")/SHA512SUMS"
  (cd "$CACHE" && grep " $(basename "$IMG_URL")\$" SHA512SUMS | sed "s/$(basename "$IMG_URL")\$/$(basename "$IMG_URL").part/" | sha512sum -c -) || { echo "Checksum failed"; rm -f "$IMG.part"; exit 1; }
  mv "$IMG.part" "$IMG"
fi

# ---- Secrets ----
rand() { openssl rand -base64 33 | tr -dc 'A-Za-z0-9' | head -c "${1:-24}"; }
PORTAINER_PASS=$(rand 20); TRAEFIK_PASS=$(rand 20); APP_PASS=$(rand 16)

# ---- Pack the app ----
APP_B64=$(tar --exclude=./data --exclude=./.env --exclude=./node_modules -C "$ROOT/.." -czf - "$(basename "$ROOT")" | base64 -w0)

# ---- Optional first tenant env ----
TENANT_FILE=""
if [ -n "$FIRST_TENANT" ] || [ "$DEMO" = "1" ]; then
  FIRST_TENANT=${FIRST_TENANT:-demo}
  FIRST_TENANT_DOMAIN=${FIRST_TENANT_DOMAIN:-calls.$BASE_DOMAIN}
  TENANT_FILE=$(cat <<T | base64 -w0
TENANT=$FIRST_TENANT
DOMAIN=$FIRST_TENANT_DOMAIN
TIMEZONE=$TIMEZONE
DASHBOARD_USERS=
DASHBOARD_ADMIN_PASS=$([ "$DEMO" = "1" ] || echo "$APP_PASS")
SESSION_SECRET=$(rand 40)
BRIDGE_SECRET=$(rand 32)
DEMO_MODE=$([ "$DEMO" = "1" ] && echo true || echo false)
T
)
fi

# ---- cloud-init user-data ----
UD="$SNIP_DIR/${NAME}-${VMID}-user.yaml"
umask 077
cat > "$UD" <<YAML
#cloud-config
hostname: $NAME
timezone: $TIMEZONE
users:
  - name: $VM_USER
    groups: [sudo]
    sudo: "ALL=(ALL) NOPASSWD:ALL"
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
$(grep -v '^\s*#' "$SSH_KEY" | grep -v '^\s*$' | sed 's/^/      - /')
ssh_pwauth: false
disable_root: true
package_update: true
package_upgrade: true
packages: [qemu-guest-agent, ca-certificates, curl, python3, python3-systemd, ufw, fail2ban, unattended-upgrades]
write_files:
  - path: /etc/ssh/sshd_config.d/10-hardening.conf
    content: |
      PasswordAuthentication no
      PermitRootLogin no
      KbdInteractiveAuthentication no
  - path: /opt/stack/settings.env
    permissions: '0600'
    content: |
      VM_USER=$VM_USER
      BASE_DOMAIN=$BASE_DOMAIN
      ACME_EMAIL=$ACME_EMAIL
      ADMIN_IPS=$ADMIN_IPS
      TRAEFIK_PASS=$TRAEFIK_PASS
  - path: /opt/stack/portainer_admin_password
    permissions: '0600'
    content: "$PORTAINER_PASS"
  - path: /opt/stack/app.tar.gz
    permissions: '0600'
    encoding: b64
    content: $APP_B64
  - path: /usr/local/sbin/stack-bootstrap.sh
    permissions: '0700'
    encoding: b64
    content: $(base64 -w0 "$ROOT/deploy/proxmox/bootstrap.sh")
$( [ -n "$TENANT_FILE" ] && printf "  - path: /opt/stack/first-tenant.env\n    permissions: '0600'\n    encoding: b64\n    content: %s\n" "$TENANT_FILE" )
runcmd:
  - [systemctl, enable, --now, qemu-guest-agent]
  - [systemctl, restart, ssh]
  - [bash, /usr/local/sbin/stack-bootstrap.sh]
final_message: "Stack bootstrap finished after \$UPTIME seconds"
YAML

# ---- VM ----
NET="virtio,bridge=$BRIDGE${VLAN:+,tag=$VLAN}"
qm create "$VMID" --name "$NAME" --ostype l26 --machine q35 --bios ovmf --cpu host --cores "$CORES" --memory "$MEMORY" \
  --net0 "$NET" --scsihw virtio-scsi-single --agent enabled=1 --onboot 1 --serial0 socket --vga serial0 \
  --efidisk0 "$STORAGE:0,efitype=4m,pre-enrolled-keys=0" --tags "docker;portainer;traefik"
qm set "$VMID" --scsi0 "$STORAGE:0,import-from=$IMG,discard=on,ssd=1,iothread=1"
qm disk resize "$VMID" scsi0 "$DISK"
qm set "$VMID" --ide2 "$STORAGE:cloudinit" --boot order=scsi0 \
  --ipconfig0 "$IPCONFIG" --nameserver "$NAMESERVER" --cicustom "user=$SNIPPETS:snippets/$(basename "$UD")"
[ "$START" = "1" ] && qm start "$VMID"

cat <<DONE

=====================================================================
 VM $VMID ($NAME) created$([ "$START" = "1" ] && echo ' and starting'). First boot takes ~5–10 minutes.
 Watch progress:   qm terminal $VMID     (then: sudo tail -f /var/log/stack-bootstrap.log)
 Find the VM IP:   qm guest cmd $VMID network-get-interfaces | grep -m1 '"ip-address" : "1'

 SAVE THESE NOW (not shown again):
   Portainer  admin / $PORTAINER_PASS
   Traefik    admin / $TRAEFIK_PASS
$( [ -n "$TENANT_FILE" ] && { [ "$DEMO" = "1" ] && echo "   Dashboard  demo / demo   (demo mode)" || echo "   Dashboard  admin / $APP_PASS"; } )

 DNS (A records → your public IP):  portainer.$BASE_DOMAIN, traefik.$BASE_DOMAIN${FIRST_TENANT_DOMAIN:+, $FIRST_TENANT_DOMAIN}
 Router/firewall: forward TCP 80 and 443 to the VM IP (nothing else).
 Portainer on your LAN right away: https://<vm-ip>:9443
=====================================================================
DONE
