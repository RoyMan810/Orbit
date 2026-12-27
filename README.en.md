[Русский](README.md) · **English**

<img src="console/public/favicon.svg" width="96" height="96" alt="">

# Orbit

Orbit manages a VPN infrastructure built on [Remnawave](https://docs.rw) and [Bedolaga](https://github.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot) through a web interface. Deployment, adoption of existing installations, the UFW firewall, cascade monitoring, backups and updates are done in the browser, without editing files on the servers.

Orbit runs on top of [Komodo](https://komo.do) (server orchestration), [Gatus](https://github.com/TwiN/gatus) (checks) and nginx (HTTPS). The default ingress is nginx; you can choose [Caddy](https://caddyserver.com) instead.

**Interface language.** Orbit 1.0 has a Russian-only interface. An English interface is planned for later versions. This documentation is available in Russian and English.

## Who it is for

For the administrator of a VPN service. You can connect to a server over SSH and you understand what a VPN panel and nodes are. You do not need to write code. A terminal is needed only twice: one command to install the controller and one command to connect each new server.

## What it does

- **Installation.** One command installs the controller: Docker, Komodo, Orbit, Gatus, nginx and a certificate. The first-run wizard creates an administrator with 2FA.
- **Servers and topology.** You add servers, assign roles and domains in the interface. Orbit checks the topology before applying it and shows errors.
- **Remnawave.** The panel, nodes and the Subscription Page. You can add and remove a node from the interface.
- **Bedolaga.** The bot and the web cabinet.
- **Adoption of existing installations.** Panel, nodes, bot and cabinet that already run can be taken under management without restarting their containers. Two levels: "Observation" (view and monitoring only) and "Management" (version pinning, `.env` parameters, updates).
- **UFW firewall.** Orbit shows the rules, applies a plan after confirmation, and rolls it back by a timer if the connection to the server is lost.
- **Monitoring.** Checks for availability and cascades. An incident opens after several failed checks in a row and closes after several successful ones. Maintenance windows do not open incidents.
- **Telegram.** Notifications about incidents, backups and updates go to one chat. They can be split by topics.
- **Backups.** Scheduled copies to disk and to Telegram, encryption, a monthly check of the copies, restore of a service and of the controller.
- **Updates.** Orbit shows available versions. An update starts with a button, a copy is made before it, a check runs after it, and a failed update is rolled back.
- **Journal.** Every change is recorded. You can roll the configuration back to an earlier revision.
- **Export and import.** The configuration is exported to a private Git repository and can be imported back.

Orbit does not do what is configured in the Remnawave panel itself: users, profiles, inbounds and squads. Orbit does not create cascades (it monitors the ones you create), does not manage DNS and does not buy VPS servers.

## What you need

| What | Requirement |
| --- | --- |
| OS | Ubuntu Server 24.04 or newer, or Debian 13 |
| CPU | amd64. CPUs without AVX are supported |
| Controller | a separate server: 2 vCPU, 4 GB RAM, 40 GB disk |
| Docker | 28 or newer with the iptables backend (the installer installs Docker). The nftables backend is not supported |
| Domains | one for Orbit, one for Komodo. The panel, the Subscription Page, the bot and the cabinet need their own domains. A or AAAA records must point to the server |
| Ports | 80 and 443 are free. If another nginx holds them, the installer does not install its own ingress and prints a configuration snippet to apply by hand. For a Let's Encrypt certificate, port 80 must be reachable from the internet |
| Telegram | a bot and a private chat (optional, but without them no notifications arrive) |
| Scale | up to 10 servers and up to 5 cascades per controller |

Component versions that Orbit has checked: Komodo 2.4.0, Remnawave panel 3.4.11, node 3.4.6, Subscription Page 8.0.1, Bedolaga bot v5.4.0, cabinet 1.84.0. The list is in `installer/compat.yaml` and in the `compat.yaml` files of the modules. Orbit does not move to newer versions without your decision: updates are started with a button, and automatic updates are off by default.

## Installation

Command to install the controller on a clean server (run as root):

```bash
curl -fsSL https://github.com/RoyMan810/Orbit/releases/latest/download/get.sh | sudo bash
```

You can pass the parameters at once. Without a terminal (for example, from cloud-init) all parameters are required:

```bash
curl -fsSL https://github.com/RoyMan810/Orbit/releases/latest/download/get.sh | sudo bash -s -- \
  --orbit-domain orbit.example.com \
  --komodo-domain komodo.example.com \
  --acme-email admin@example.com
```

- You do not need to give an administrator address: the Orbit site is open from any address and protected by a password and a two-factor code, and the Komodo interface is closed from outside. If your address is static, you can restrict access on the "Топология" (Topology) screen.
- Without `--acme-email` and without your own `--tls-cert` and `--tls-key`, the installer asks how to get a certificate.
- The installer asks for any missing parameter in the terminal.
- At the end the installer prints the wizard address, for example `https://orbit.example.com/setup#code=…`. The code is after `#`, so it does not appear in the nginx access log.

The full list of parameters and the directories that are installed: [installer/README.md](installer/README.md) (in Russian).

### Checking the release signature

Every release is signed with the owner's key. The installer checks the signature before it installs anything. You can check the files yourself:

```bash
gh release download v1.0.0 -R RoyMan810/Orbit -p SHA256SUMS -p SHA256SUMS.sig
openssl pkeyutl -verify -pubin -inkey installer/keys/release.pub.pem -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig
sha256sum -c --ignore-missing SHA256SUMS
```

`openssl` must print `Signature Verified Successfully`, and `sha256sum` must print `OK` for each file. Take the public key `installer/keys/release.pub.pem` from a repository you trust.

**Important.** During the first installation the signature does not protect against a replaced installer. You get `get.sh` over HTTPS from GitHub. Anyone who can replace `get.sh` can also replace the key inside it. The signature helps when you received the key earlier: during an update from the interface and during a manual check of the files.

### Installation without access to the registry

If the server cannot download images from ghcr.io, download `orbit-image-<version>.tar.gz`, `orbit-installer-<version>.tar.gz`, `SHA256SUMS` and `SHA256SUMS.sig` from the release, check them (commands above), unpack the installer and run it with the image file:

```bash
mkdir installer && tar -xzf orbit-installer-1.0.0.tar.gz -C installer
sudo bash installer/install.sh --orbit-image-file orbit-image-1.0.0.tar.gz
```

The other images (Komodo, nginx, Gatus) are still downloaded from their registries.

## First steps after installation

1. Open the wizard address printed by the installer.
2. Create the Komodo administrator. Turn on two-factor login (TOTP) in an authenticator app. Save the 10 recovery codes.
3. Add Telegram: the bot token, the chat and a test message. You can skip this step and do it later in "Settings".
4. Create the backup encryption key. **The key is shown only once. Store it outside the server.** It opens all copies and Orbit does not keep it: without it the controller cannot be restored from a copy.
5. Open "Servers", press "Add", and run the connection command as root on the new server. The command installs Docker if it is missing, and the Komodo agent.
6. In "Topology" assign roles to servers and set domains and the ingress type.
7. In "Modules" turn on Remnawave and Bedolaga and set their parameters. The panel is deployed first, then the nodes.
8. Open "Plan". Check the differences, confirm and apply. Orbit changes nothing without confirmation.
9. Open "Backups", set the schedule and make the first copy of the controller.

Make changes in the interface, not in files on the servers. A terminal is needed for installing the controller, connecting servers and for rare secret rotation procedures (see [docs/secrets.md](docs/secrets.md), in Russian).

## Updates

- **Orbit.** Once a day Orbit checks GitHub releases and shows "update available". The update starts only with the button in the "Updates" section. Before the update Orbit makes a copy of the controller; without the copy the update does not start, so first turn on the "Бэкапы" (Backups) module and apply the plan. Orbit installs only a release with a valid signature.
- **Komodo.** The Komodo version is changed in the same section. Orbit updates Komodo only to a version that it has checked in `installer/compat.yaml`.
- **Panel, node, bot, cabinet.** These are updated with a button or by the schedule of automatic updates, which is off by default. Before each update a copy is made; after it a health check runs; on failure the update is rolled back. The `latest` tag is allowed only with an explicit flag.
- **Server agents (Periphery).** The agent on each server is updated with a separate button, one server at a time.

An update changes running services. A maintenance window opens automatically during it, so no incidents are sent in that time.

## Backups and restore

Orbit makes scheduled copies of the databases and data of each server and of the controller (by default every day at 03:00). The copies are encrypted with an age key, kept on the server disk under the retention rules (by default 7 daily, 4 weekly, 3 monthly and 3 before updates), and sent to Telegram in parts. Once a month Orbit checks the latest copy of each database: it restores the copy into a temporary container and checks that the data is there. A service is restored in the interface: choose the copy, look at the plan, confirm. The controller is restored on a new server: run the same installation command with **the same domains**, then choose "Restore from backup" in the wizard, upload the copy file and enter the encryption key. Details: [installer/README.md](installer/README.md) and [modules/backup/README.md](modules/backup/README.md) (both in Russian).

## Known limitations

The full list with workarounds is in [docs/limitations.md](docs/limitations.md) (in Russian). The most important ones:

- Docker with the nftables backend is not supported. The installer and a plan that manages UFW stop on such a server.
- Backups are kept only on disk and in Telegram. SFTP and S3 come in later versions.
- One administrator, no roles.
- Two-factor login needs a correct server clock. The installer does not check the clock.
- The interface is in Russian only.

## Security

- The controller has full access to all servers. That is why login requires a two-factor code, there is one administrator, and the Komodo interface is closed from outside. If your address is static, restrict access to Orbit too on the "Топология" (Topology) screen.
- Secrets are stored in Komodo secrets and in the controller's secrets directory. They do not go to Git, the journal or the logs.
- Images are pinned by digest. Modules are accepted only after review.
- How to report a vulnerability, and what to do if you suspect a compromise: [SECURITY.md](SECURITY.md). Secret rotation procedures: [docs/secrets.md](docs/secrets.md) (in Russian).

## Development

Node.js 26 or newer is required. The code is TypeScript (strict mode).

```bash
npm install          # dependencies and the pre-commit git hook (secretlint)
npm run lint         # ESLint and secretlint
npm run typecheck    # tsc
npm test             # Vitest
npm run e2e          # browser test of the console (Playwright) with a Komodo stub
npm run build        # build of the console (Vite)
npm run dev:server   # development server
npm run dev:console  # development console (in a second terminal)
npm start            # start the server
```

Development happens in the `dev` branch; only finished releases are merged into `main`, through a pull request. Secrets go only into `.env` and into Komodo secrets.

Modules (Remnawave, Bedolaga, ingress, monitoring, backup, firewall) are added without changes to the core. For module authors: [docs/modules.md](docs/modules.md) (in Russian).

## Structure

```
server/        Orbit: API (Fastify), storage (SQLite), renderer, plan and apply, hooks, scheduler
console/       Orbit Console (React, RJSF forms)
modules/       remnawave, bedolaga, ingress-nginx, ingress-caddy, monitoring-gatus, firewall-ufw, backup
installer/     controller installation
examples/      example module (not included in the release image)
docs/          limitations, secrets, module author guide, release procedure
```

## Documents

Most documents are in Russian.

- [Limitations](docs/limitations.md) and [secrets: rotation](docs/secrets.md)
- [Controller installer](installer/README.md)
- [Modules](modules/README.md) and [module author guide](docs/modules.md)
- [Security](SECURITY.md) and [changelog](CHANGELOG.md)

## Not included in version 1.0

- High availability of the controller.
- Backups to SFTP and S3.
- Chains of three or more nodes, automatic creation of cascades.
- Moving adopted installations to Orbit templates ("Full management").
- User roles, an English interface, a mobile layout.
- Cloud firewalls of providers, nftables and firewalld directly, Kubernetes.

## License

Orbit is distributed under the [GNU AGPL-3.0](LICENSE) license. The components that Orbit installs (Komodo, Remnawave, Bedolaga, Gatus and others) are distributed under their own licenses. A license specialist has not yet checked their compatibility.
