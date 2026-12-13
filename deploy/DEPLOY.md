# Deploying on Debian 13 + Docker + Portainer + Traefik (multi-tenant, one public IP)

```
Internet ──80/443──▶ Router (port-forward) ──▶ Debian 13 VM
                                              └─ Traefik  (TLS, routing by hostname, Let's Encrypt)
                                                  ├─ calls.tenant-a.com ─▶ app container A (own DB volume)
                                                  ├─ calls.tenant-b.com ─▶ app container B (own DB volume)
                                                  ├─ portainer.yourdomain.com ─▶ Portainer (admin IPs only)
                                                  └─ www.other-site.com ─▶ another server on your LAN (optional)
```

## Why Traefik (and not HAProxy)
| | Traefik | HAProxy | Caddy | Nginx Proxy Manager |
|---|---|---|---|---|
| Finds new tenant containers automatically | ✅ Docker labels | ❌ edit config + reload | Plugin needed | ❌ click per host |
| Free HTTPS per hostname, auto-renew | ✅ built in | ❌ certbot + reload scripts | ✅ | ✅ |
| Works naturally with Portainer stacks | ✅ | ➖ | ➖ | ➖ |
| Raw performance / TCP tricks | Very good | Best | Very good | Good |

**Traefik** is the best fit: adding a tenant is just deploying a stack with a hostname label. Traefik picks it up and gets the certificate itself, with no reloads or config edits. **HAProxy** is worth choosing only if you need extreme throughput or layer-4 TCP/SNI passthrough. Traefik can also route to servers that aren't containers (`traefik/dynamic/external-example.yml.disabled`), so other sites can share the same IP.

Each tenant runs its own container with its own SQLite volume. That gives strong isolation, makes backup and restore per tenant simple, and costs about 50–80 MB RAM per tenant.

---

## Option A: Proxmox (one command)
On the Proxmox host, as root, from the project folder:
```bash
# one-time: allow cloud-init snippets on the 'local' storage (UI: Datacenter → Storage → local → Content → Snippets)
pvesm set local --content iso,vztmpl,backup,snippets

BASE_DOMAIN=yourdomain.com ACME_EMAIL=you@yourdomain.com \
ADMIN_IPS="203.0.113.10/32,192.168.0.0/16" \
FIRST_TENANT=acapella FIRST_TENANT_DOMAIN=calls.yourdomain.com \
bash deploy/proxmox/create-vm.sh
```
Use `DEMO=1` instead of `FIRST_TENANT…` to boot with sample data. Other options include `VMID`, `STORAGE`, `BRIDGE`, `VLAN`, `IPCONFIG="ip=192.168.1.60/24,gw=192.168.1.1"`, `CORES`, `MEMORY` and `DISK`.

The script downloads the official Debian 13 cloud image and verifies its checksum. It creates the VM (UEFI, VirtIO, QEMU agent, start on boot) and passes in cloud-init that, on first boot, does the following:
- installs Docker from Docker's official repo,
- builds the app image,
- starts Traefik, the socket proxy and Portainer (with the admin password already set),
- deploys the first tenant,
- hardens the host: SSH keys only, ufw, fail2ban, automatic security updates.

It prints the Portainer, Traefik and dashboard passwords **once**, so save them. First boot takes about 5–10 minutes. You can watch it with `qm terminal <vmid>` and then `sudo tail -f /var/log/stack-bootstrap.log`.

Then do steps 5–7 below (DNS, router, add tenants).

---

## Option B: Manual install

### 1. Install Debian 13
- Download the **netinst** ISO from debian.org.
- At **Software selection**, select only **SSH server** and **standard system utilities**. Leave out any desktop.
- Give it a static IP, or a DHCP reservation on your router.

### 2. Base packages and hardening
```bash
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y ca-certificates curl ufw fail2ban python3-systemd unattended-upgrades
sudo ufw default deny incoming && sudo ufw allow OpenSSH && sudo ufw --force enable
printf '[sshd]\nenabled = true\nbackend = systemd\n' | sudo tee /etc/fail2ban/jail.local
sudo systemctl enable --now fail2ban
sudo dpkg-reconfigure -plow unattended-upgrades      # choose "Yes"
# after copying your SSH key (ssh-copy-id), turn off password logins:
printf 'PasswordAuthentication no\nPermitRootLogin no\n' | sudo tee /etc/ssh/sshd_config.d/10-hardening.conf && sudo systemctl restart ssh
```

### 3. Docker Engine (official repository)
```bash
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
sudo tee /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/debian
Suites: $(. /etc/os-release && echo "$VERSION_CODENAME")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
echo '{ "log-driver": "local", "live-restore": true }' | sudo tee /etc/docker/daemon.json && sudo systemctl restart docker
sudo usermod -aG docker $USER && newgrp docker
docker run --rm hello-world
```
> ⚠️ Ports that containers publish **bypass ufw**. That's why only Traefik publishes 80/443, and Portainer publishes 9443 for LAN use. Forward only 80 and 443 on your router.

### 4. App image, Traefik and Portainer
```bash
# copy the project zip to the server first (e.g. scp 3cx-ghl-dashboard.zip admin@<vm-ip>:~)
sudo apt install -y unzip && unzip 3cx-ghl-dashboard.zip && cd 3cx-ghl-dashboard
docker build -f deploy/Dockerfile -t calls-dashboard:1.0 .

sudo mkdir -p /opt/stack/dynamic && sudo chown $USER /opt/stack
cp deploy/portainer/base-stack.yml deploy/portainer/tenant-stack.yml /opt/stack/
cp deploy/traefik/dynamic/* /opt/stack/dynamic/
nano /opt/stack/dynamic/middlewares.yml          # put your office public IP in admin-ips
cp deploy/portainer/base.env.example /opt/stack/base.env && nano /opt/stack/base.env
docker run --rm httpd:2.4-alpine htpasswd -nbB admin 'TraefikPassword'   # paste into base.env (keep the single quotes)
printf '%s' 'PortainerPassword' > /opt/stack/portainer_admin_password
chmod 600 /opt/stack/base.env /opt/stack/portainer_admin_password
cd /opt/stack && docker compose -f base-stack.yml --env-file base.env up -d
docker compose -f base-stack.yml ps
```

### 5. DNS
Create **A records** pointing at your public IP: `portainer.yourdomain.com`, `traefik.yourdomain.com`, and one per tenant (for example `calls.tenant.com`). A wildcard such as `*.calls.yourdomain.com` also works.

### 6. Router or firewall
Port-forward **TCP 80 and 443** to the VM's LAN IP, and nothing else. Port 80 is needed for Let's Encrypt and redirects to HTTPS.

### 7. Add a tenant in Portainer
1. Open `https://<vm-ip>:9443` (LAN) or `https://portainer.yourdomain.com` and log in as **admin**.
2. Go to **Home → local → Stacks → + Add stack**, name it after the tenant, and choose **Web editor**.
3. Paste `deploy/portainer/tenant-stack.yml`.
4. Under **Environment variables**, choose **Advanced mode** and paste the contents of `tenant.env.example`, edited for that tenant. `TENANT` must be unique (letters, numbers, dashes).
   - Create the `DASHBOARD_USERS` hash with: `docker run --rm calls-dashboard:1.0 node scripts/hash-password.js 'Password'`
5. Click **Deploy the stack**. Traefik routes `https://DOMAIN` and fetches the certificate within about a minute.
6. In that tenant's 3CX, upload the CRM template with Bridge URL `https://DOMAIN` and Bridge key = `BRIDGE_SECRET`.

Updating the app: rebuild the image (`docker build … -t calls-dashboard:1.1 .`), change the tag in the tenant stack, then **Update the stack**.

### Backups
- Each tenant already writes a nightly snapshot inside its volume (`/data/backups`).
- Copy those snapshots off the server: use Proxmox Backup Server for the whole VM, or run `restic`/`rsync` on `/var/lib/docker/volumes/*_data/_data/backups`.

### Security checklist
- [ ] Only 80/443 forwarded; Portainer and the Traefik dashboard limited to `admin-ips`
- [ ] SSH keys only, fail2ban on, automatic security updates on
- [ ] Traefik reads Docker through a read-only socket proxy; tenants can't reach it (internal network)
- [ ] Tenant containers: read-only filesystem, non-root user, all capabilities dropped, memory and CPU limits
- [ ] `BRIDGE_ALLOWED_IPS` (`PBX_PUBLIC_IP`) set per tenant
- [ ] Off-site backups tested
