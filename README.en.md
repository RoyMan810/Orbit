[Русский](README.md) · **English**

<img src="console/public/favicon.svg" width="72" height="72" alt="">

# Orbit

**All servers of your VPN in one browser window.** Orbit installs [Remnawave](https://docs.rw) and the [Bedolaga](https://github.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot) bot, watches that everything works, makes backups and installs updates. You hardly need to type commands on servers: one to install Orbit and one for each new server.

![The "Overview" screen: servers, services and the links between them](docs/screenshots/overview-ok-light.webp)

The interface is in Russian only. Most of the linked documents are in Russian too.

## What it does

- **Installs services.** The Remnawave panel, nodes, the subscription page, the Bedolaga bot and cabinet, sites with HTTPS.
- **Connects what already works.** A running panel, nodes and bot can be added without a restart.
- **Watches and warns.** If a server, a service or a cascade stops answering, you get a Telegram message.
- **Makes backups.** Every day, encrypted, to the server's disk and to Telegram. Restoring takes a few clicks.
- **Updates.** Shows new versions and installs them when you press the button. It makes a backup first.
- **Closes unneeded ports.** Sets up the firewall and brings the old rules back if the connection to the server is lost.
- **Never changes things silently.** First it shows a plan: what will change and what will restart. You confirm it.

You still manage users, prices and the cascades themselves in the Remnawave panel and in the bot.

## What you need

- **A separate clean server for Orbit:** Ubuntu 24.04 or newer, or Debian 13, 2 cores (amd64), 4 GB of memory, 40 GB of disk.
- **A domain (or subdomain) for Orbit,** for example `orbit.example.com`. It must point to this server. Your servers connect through it too.
- **Domains for the services** you install: the panel, the subscription page, the bot and the cabinet.
- **Free ports 80 and 443** on the server, reachable from the internet.
- **A Telegram bot and a private chat** for notifications. You can add them later.

One Orbit is designed for 10 servers and 5 cascades.

## Installation

Connect to the server over SSH and run:

```bash
curl -fsSL https://github.com/RoyMan810/Orbit/releases/latest/download/get.sh | sudo bash
```

The installer asks for the domain and how to get a certificate. At the end it prints a link, open it in your browser.

## First steps

1. **Create the administrator** and turn on login with a code from an app (for example, Google Authenticator). Save the recovery codes.
2. **Connect Telegram** or skip this step.
3. **Save the backup key.** It is shown once. Keep it outside the server: without it the controller cannot be restored from a backup.
4. **Add servers.** "Серверы" (Servers), button "Добавить сервер" (Add server): Orbit shows a command, run it on the new server.
5. **Choose what runs where.** On the server page press "Добавить сервис" (Add service), choose the panel, a node or the bot and set the domains. Backups are turned on in "Бэкапы" (Backups).
6. **Apply.** A bar with your changes appears at the bottom: open the plan, check it and confirm.
7. **Make the first backup** in "Бэкапы" (Backups).

After that, change settings only in Orbit, not in files on the servers.

## Common questions

**How do I update Orbit?** In "Обновления" (Updates). Orbit never updates itself without your click. The panel, nodes and bot can be updated with a button or automatically if you turn that on.

**The Orbit server broke. Will the VPN stop?** No, the panel and nodes on other servers work without it. Install Orbit on a new server with the same domain, choose to restore from a backup in the wizard, and give it the backup file and the key. [More](installer/README.md#восстановление-контроллера).

**Is it safe?** Login needs a password and a code from the app. But Orbit controls all your servers, so protect its server and password. If your internet address does not change, allow login only from it in "Настройки" (Settings), section "Доступ" (Access). [More](SECURITY.md).

**What can Orbit not do yet?** Keep backups in SFTP and S3, work with several administrators, or work well on a phone. [All limitations](docs/limitations.md).

## Documents

- [Installation: all parameters, your own certificate, signature check, restore](installer/README.md)
- [Limitations and what to do about them](docs/limitations.md)
- [Changing passwords and keys](docs/secrets.md)
- [Security](SECURITY.md)
- [What changed in each version](CHANGELOG.md)
- [For developers](docs/development.md)

License: [GNU AGPL-3.0](LICENSE). The programs Orbit installs have their own licenses.
