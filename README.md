# MTProxy Manager

A simple tool to install, manage, test, and remove MTProto Proxy on Ubuntu/Debian.

## Features
- Install MTProto Proxy
- Manage multiple proxies
- Start, stop, restart, and check status
- Test proxy connection
- Add sponsor tag
- Uninstall installed components
- **Web Proxy (`tg://webproxy`)**: self-hosted on your server or on a Cloudflare Worker (menu option 10, see below)

## Requirements
- Ubuntu 22.04+ or Debian 12+
- Python 3.8+
- Root/sudo access

## Install
```bash
bash <(curl -Ls https://raw.githubusercontent.com/Mahersaber2024/MTProxy-Advanced-/main/install.sh)
```
## Update
Run the update script:

```bash
bash <(curl -Ls https://raw.githubusercontent.com/Mahersaber2024/MTProxy-Advanced-/main/update.sh)
```
## How to Use
After installation, simply run:
```bash
mtproxy
```

## Service Management
```bash
sudo systemctl restart mtprotoproxy
sudo systemctl restart mtsocks          # SOCKS5
sudo systemctl status mtprotoproxy
```

## Uninstall
Run the uninstall option from the menu or:

```bash
bash <(curl -Ls https://raw.githubusercontent.com/Mahersaber2024/MTProxy-Advanced-/main/uninstall.sh)
```

## Web Proxy (Telegram WEB proxy)

Besides classic MTProto proxies, the manager can run Telegram's official **WEB proxy**
(`tg://webproxy?server=...&secret=...`, Android 12.10+ / Desktop 7.1+) using the
built-in engine in `webproxy/`.
Open `mtproxy` → **10. Web Proxy**:

| Mode | What it does |
| --- | --- |
| **Self-hosted** | Installs Node.js + nginx + Let's Encrypt, runs the engine as the `mtproxy-web` service behind your own domain. |
| **Cloudflare Worker** | Uploads `worker.js` to your Cloudflare account via API, optionally on **your own domain** instead of `workers.dev` (the domain must be a zone in that account), or gives you a manual guide + link builder. |

Self-hosted notes:
- You need a **domain** pointing to the server; Telegram always uses `https://<domain>:443`.
- Port 443 is shared with MTProxy's default port. If MTProxy uses 443 the installer offers to move it to another port (existing MTProxy links change).
- The `ADMIN` panel (`https://<domain>/<admin>`) shows the link and QR; `/` serves a plain static site.
- Service: `systemctl status mtproxy-web`, logs: `journalctl -u mtproxy-web`.

More details: [`webproxy/README.md`](webproxy/README.md)

## Author
Mahersaber2024
