#!/usr/bin/env python3
# mtproxy_web.py - Telegram WEB Proxy (tg://webproxy) support for MTProxy Manager
#
# Two ways to run the same web proxy engine (webproxy/worker.js):
#   1) Self-hosted : Node.js service on this server + nginx/Let's Encrypt (needs a domain)
#   2) Worker      : deploy worker.js to Cloudflare Workers through the Cloudflare API

import os
import re
import json
import time
import secrets
import shutil
import socket
import subprocess
import urllib.request

from mtproxy_stats import Colors

# ========== Settings ==========
WEB_DIR = "/opt/mtproxy-web"
SRC_DIR = "/opt/mtproto-proxy-manager/webproxy"      # repo clone made by install.sh
CONFIG_DIR = "/etc/mtpulse"
WEB_CONF = f"{CONFIG_DIR}/webproxy.json"
ENV_FILE = f"{CONFIG_DIR}/webproxy.env"
SERVICE = "mtproxy-web"
UNIT_FILE = f"/etc/systemd/system/{SERVICE}.service"
NGINX_SITE = "/etc/nginx/sites-available/mtproxy-web"
NGINX_LINK = "/etc/nginx/sites-enabled/mtproxy-web"
RAW_BASE = "https://raw.githubusercontent.com/Mahersaber2024/MTProxy-Advanced-/main/webproxy"
WEB_FILES = ["worker.js", "server.mjs", "node-ws.mjs"]
LOCAL_PORT = 8787
CF_API = "https://api.cloudflare.com/client/v4"
WORKER_COMPAT_DATE = "2024-09-23"
WORKER_COMPAT_FLAGS = []
# ===============================

C = Colors
LINE = f"{C.CYAN}─────────────────────────────────────────────────────────────────{C.NC}"


# ---------------------------------------------------------------- helpers
def _clear():
    os.system('clear')


def _pause():
    input(f"{C.BOLD}{C.PURPLE}Press Enter to return...{C.NC}")


def _ask(prompt, default=""):
    suffix = f" [{default}]" if default else ""
    value = input(f"{C.BOLD}{C.PURPLE}{prompt}{suffix}: {C.NC}").strip()
    return value or default


def _yes(prompt, default=False):
    d = "Y/n" if default else "y/N"
    value = input(f"{C.BOLD}{C.PURPLE}{prompt} ({d}): {C.NC}").strip().lower()
    if not value:
        return default
    return value in ("y", "yes")


def _run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def _need_root():
    if hasattr(os, "geteuid") and os.geteuid() != 0:
        print(f"{C.RED}❌ Please run as root (sudo mtproxy).{C.NC}")
        return False
    return True


def load_conf():
    try:
        with open(WEB_CONF) as f:
            return json.load(f)
    except Exception:
        return {}


def save_conf(conf):
    os.makedirs(CONFIG_DIR, exist_ok=True)
    with open(WEB_CONF, "w") as f:
        json.dump(conf, f, indent=2)
    os.chmod(WEB_CONF, 0o600)


def new_secret():
    return secrets.token_hex(16)


def new_admin():
    return "panel-" + secrets.token_hex(5)


def valid_secret(value):
    return bool(re.fullmatch(r"(dd)?[0-9a-fA-F]{32}", value or ""))


def valid_domain(value):
    return bool(re.fullmatch(r"(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}", value or ""))


def valid_decoy(value):
    return bool(re.fullmatch(r"https?://[A-Za-z0-9.-]+(:\d+)?/?", value or ""))


def ask_decoy(current=""):
    print(f"{C.YELLOW}By default the domain shows a small built-in personal site named after your domain (recommended).{C.NC}")
    print(f"{C.YELLOW}Only set a decoy if you own a real website: visitors will then see that site instead.{C.NC}")
    print(f"{C.YELLOW}Do NOT use an unrelated famous site: a domain mirroring Wikipedia, for example, looks suspicious.{C.NC}")
    while True:
        v = _ask("Your own site URL (empty = built-in site)", current)
        if v in ("", "-"):
            return ""
        if valid_decoy(v):
            return v.rstrip("/")
        print(f"{C.RED}❌ Use a URL like https://example.org{C.NC}")


def webproxy_links(host, secret):
    return (f"tg://webproxy?server={host}&secret={secret}",
            f"https://t.me/webproxy?server={host}&secret={secret}")


def service_state():
    if not os.path.exists(UNIT_FILE):
        return "not_installed"
    r = _run(["systemctl", "is-active", SERVICE])
    return "active" if r.stdout.strip() == "active" else "inactive"


def public_ip():
    for url in ("https://api.ipify.org", "https://ifconfig.me/ip"):
        try:
            with urllib.request.urlopen(url, timeout=3) as r:
                ip = r.read().decode().strip()
                if re.fullmatch(r"[0-9.]+", ip):
                    return ip
        except Exception:
            continue
    return ""


def listening_on(port):
    r = _run(["ss", "-ltnH", f"sport = :{port}"])
    return bool(r.stdout.strip())


def find_node():
    path = shutil.which("node") or shutil.which("nodejs")
    if not path:
        return None, 0
    r = _run([path, "-v"])
    m = re.match(r"v(\d+)", r.stdout.strip())
    return path, int(m.group(1)) if m else 0


def ensure_node():
    path, major = find_node()
    if path and major >= 18:
        return path
    print(f"{C.CYAN}📦 Installing Node.js 22 (NodeSource)...{C.NC}")
    r = subprocess.run(
        ["bash", "-c", "curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && "
                       "DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs"])
    path, major = find_node()
    if r.returncode != 0 or not path or major < 18:
        print(f"{C.RED}❌ Could not install Node.js 18+.{C.NC}")
        return None
    return path


def fetch_web_files(dest):
    """Copy webproxy files from the install clone, otherwise download them from GitHub."""
    os.makedirs(dest, exist_ok=True)
    for name in WEB_FILES:
        target = os.path.join(dest, name)
        local = os.path.join(SRC_DIR, name)
        if os.path.exists(local):
            shutil.copyfile(local, target)
            continue
        try:
            with urllib.request.urlopen(f"{RAW_BASE}/{name}", timeout=30) as r:
                data = r.read()
            if not data:
                raise RuntimeError("empty response")
            with open(target, "wb") as f:
                f.write(data)
        except Exception as e:
            print(f"{C.RED}❌ Could not get {name}: {e}{C.NC}")
            return False
    return True


def write_env(conf):
    lines = [
        f"SECRET={conf['secret']}",
        f"ADMIN={conf['admin']}",
        f"PORT={conf.get('port', LOCAL_PORT)}",
        "HOST=127.0.0.1",
        f"PUBLIC_HOST={conf['domain']}",
    ]
    if conf.get("decoy"):
        lines.append(f"DECOY={conf['decoy']}")
    os.makedirs(CONFIG_DIR, exist_ok=True)
    with open(ENV_FILE, "w") as f:
        f.write("\n".join(lines) + "\n")
    os.chmod(ENV_FILE, 0o600)


def write_unit(node_path):
    unit = f"""[Unit]
Description=Telegram WEB Proxy - MTProxy Manager
After=network.target

[Service]
Type=simple
EnvironmentFile={ENV_FILE}
ExecStart={node_path} {WEB_DIR}/server.mjs
Restart=always
RestartSec=2
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
"""
    with open(UNIT_FILE, "w") as f:
        f.write(unit)
    _run(["systemctl", "daemon-reload"])


def nginx_config(domain, port):
    return f"""server {{
    listen 80;
    listen [::]:80;
    server_name {domain};

    location / {{
        proxy_pass http://127.0.0.1:{port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }}
}}
"""


NGINX_MAP = """map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
"""
NGINX_MAP_FILE = "/etc/nginx/conf.d/mtproxy-web-upgrade.conf"


def setup_nginx(domain, port, email):
    with open(NGINX_MAP_FILE, "w") as f:
        f.write(NGINX_MAP)
    with open(NGINX_SITE, "w") as f:
        f.write(nginx_config(domain, port))
    if not os.path.exists(NGINX_LINK):
        os.symlink(NGINX_SITE, NGINX_LINK)
    t = _run(["nginx", "-t"])
    if t.returncode != 0:
        print(f"{C.RED}❌ nginx config test failed:{C.NC}\n{t.stderr}")
        return False
    _run(["systemctl", "enable", "--now", "nginx"])
    _run(["systemctl", "reload", "nginx"])

    if shutil.which("ufw") and "active" in _run(["ufw", "status"]).stdout.lower():
        _run(["ufw", "allow", "80/tcp"])
        _run(["ufw", "allow", "443/tcp"])

    cmd = ["certbot", "--nginx", "-d", domain, "--non-interactive", "--agree-tos", "--redirect"]
    cmd += ["-m", email] if email else ["--register-unsafely-without-email"]
    print(f"{C.CYAN}🔐 Requesting a Let's Encrypt certificate for {domain}...{C.NC}")
    r = subprocess.run(cmd)
    if r.returncode != 0:
        print(f"{C.RED}❌ certbot failed. Make sure {domain} points to this server and ports 80/443 are open.{C.NC}")
        print(f"{C.YELLOW}   Retry later with: certbot --nginx -d {domain}{C.NC}")
        return False
    return True


def verify_local(conf):
    """The camouflage page (or dashboard) should answer on the local port."""
    port = conf.get("port", LOCAL_PORT)
    for _ in range(10):
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{port}/", headers={"Host": conf["domain"]})
            with urllib.request.urlopen(req, timeout=2) as r:
                return r.status == 200
        except Exception:
            time.sleep(0.5)
    return False


# ---------------------------------------------------------------- self-hosted
def show_self_hosted_links(conf):
    tg, https = webproxy_links(conf["domain"], conf["secret"])
    print(f"{C.BOLD}{C.GREEN}🌐 Self-hosted Web Proxy{C.NC}  ({'active' if service_state() == 'active' else 'inactive'})")
    print(f"  Domain : {C.WHITE}{conf['domain']}{C.NC}")
    print(f"  Secret : {C.WHITE}{conf['secret']}{C.NC}")
    print(f"  Link   : {C.CYAN}{tg}{C.NC}")
    print(f"  Share  : {C.CYAN}{https}{C.NC}")
    print(f"  Panel  : {C.CYAN}https://{conf['domain']}/{conf['admin']}{C.NC}")


def install_self_hosted(hooks):
    _clear()
    print(f"{C.BOLD}{C.GREEN}🌐 Install Web Proxy on this server{C.NC}")
    print(LINE)
    print(f"{C.YELLOW}Requirements: a domain pointing to this server (A record), ports 80 and 443 free.{C.NC}")
    print(f"{C.YELLOW}Telegram's web proxy always uses HTTPS on port 443 of the domain.{C.NC}\n")
    if not _need_root():
        return _pause()

    existing = load_conf()
    if existing.get("domain") and os.path.exists(UNIT_FILE):
        if not _yes("Web proxy is already installed. Reinstall (keeps secret/admin)?", False):
            return
    domain = _ask("Domain (e.g. proxy.example.com)", existing.get("domain", "")).lower()
    if not valid_domain(domain):
        print(f"{C.RED}❌ Invalid domain.{C.NC}")
        return _pause()

    try:
        resolved = socket.gethostbyname(domain)
    except Exception:
        resolved = ""
    ip = public_ip()
    if resolved and ip and resolved != ip:
        print(f"{C.YELLOW}⚠️ {domain} resolves to {resolved} but this server is {ip}.{C.NC}")
        if not _yes("Continue anyway?", False):
            return
    elif not resolved:
        print(f"{C.YELLOW}⚠️ {domain} does not resolve yet; the certificate request will fail until it does.{C.NC}")
        if not _yes("Continue anyway?", False):
            return

    email = _ask("Email for Let's Encrypt (optional)", existing.get("email", ""))
    decoy = ask_decoy(existing.get("decoy", ""))

    # Port 443 is needed by nginx; MTProxy (fake-TLS) normally owns it.
    if listening_on(443) and not os.path.exists(NGINX_SITE):
        owner = _run(["bash", "-c", "ss -ltnpH 'sport = :443' | head -1"]).stdout.strip()
        print(f"{C.YELLOW}⚠️ Port 443 is already in use:{C.NC} {owner}")
        mt_port = hooks.get("get_default_port", lambda: "443")()
        if mt_port == "443" and hooks.get("proxy_installed", lambda: False)():
            print(f"{C.YELLOW}   That is your MTProxy. It can be moved to another port so nginx can take 443.{C.NC}")
            print(f"{C.YELLOW}   Existing MTProxy links will change to the new port.{C.NC}")
            new_port = _ask("New MTProxy port (empty = abort)", "8443")
            if not new_port.isdigit() or not (1 <= int(new_port) <= 65535) or new_port == "443" or listening_on(new_port):
                print(f"{C.RED}❌ Aborted: choose a free port other than 443.{C.NC}")
                return _pause()
            hooks["set_default_port"](new_port)
            hooks["apply_config_changes"]()
            time.sleep(1)
        if listening_on(443) and not _yes("Port 443 is still busy. Continue anyway?", False):
            return

    print(f"\n{C.CYAN}📦 Installing nginx, certbot and Node.js...{C.NC}")
    env = dict(os.environ, DEBIAN_FRONTEND="noninteractive")
    subprocess.run(["apt-get", "update", "-qq"], env=env)
    r = subprocess.run(["apt-get", "install", "-y", "nginx", "certbot", "python3-certbot-nginx", "curl", "ca-certificates"], env=env)
    if r.returncode != 0:
        print(f"{C.RED}❌ Package installation failed.{C.NC}")
        return _pause()
    node = ensure_node()
    if not node:
        return _pause()

    if not fetch_web_files(WEB_DIR):
        return _pause()

    conf = {
        "mode": "self-hosted",
        "domain": domain,
        "email": email,
        "port": existing.get("port", LOCAL_PORT),
        "secret": existing.get("secret") or new_secret(),
        "admin": existing.get("admin") or new_admin(),
        "decoy": decoy,
        "workers": existing.get("workers", []),
    }
    save_conf(conf)
    write_env(conf)
    write_unit(node)
    _run(["systemctl", "enable", SERVICE])
    _run(["systemctl", "restart", SERVICE])

    if not verify_local(conf):
        print(f"{C.RED}❌ The web proxy service did not start. Check: journalctl -u {SERVICE} -n 30{C.NC}")
        return _pause()
    print(f"{C.GREEN}✅ Web proxy service is running on 127.0.0.1:{conf['port']}{C.NC}")

    tls_ok = setup_nginx(domain, conf["port"], email)
    print("")
    print(f"{C.GREEN}{C.BOLD}════════════════════════════════════════════════════════════{C.NC}")
    print(f"{C.GREEN}{C.BOLD}   {'🚀 Web Proxy ready!' if tls_ok else '⚠️ Installed, HTTPS pending'}{C.NC}")
    print(f"{C.GREEN}{C.BOLD}════════════════════════════════════════════════════════════{C.NC}")
    show_self_hosted_links(conf)
    if not tls_ok:
        print(f"\n{C.YELLOW}The link will not work until HTTPS is issued for {domain}.{C.NC}")
    _pause()


def service_menu():
    while True:
        _clear()
        print(f"{C.BOLD}{C.GREEN}⚙️ Web Proxy Service{C.NC}")
        print(LINE)
        st = service_state()
        label = {"active": f"{C.GREEN}Active", "inactive": f"{C.RED}Inactive"}.get(st, f"{C.YELLOW}Not installed")
        print(f"  Status: {label}{C.NC}\n")
        print(f"  {C.GREEN}1.{C.NC} Start\n  {C.GREEN}2.{C.NC} Stop\n  {C.GREEN}3.{C.NC} Restart")
        print(f"  {C.GREEN}4.{C.NC} Status\n  {C.GREEN}5.{C.NC} Logs (last 30 lines)\n  {C.GREEN}0.{C.NC} Back")
        print(LINE)
        choice = input(f"{C.BOLD}{C.PURPLE}Select option: {C.NC}").strip()
        if choice in ("1", "2", "3"):
            action = {"1": "start", "2": "stop", "3": "restart"}[choice]
            subprocess.run(["systemctl", action, SERVICE])
            time.sleep(1)
        elif choice == "4":
            subprocess.run(["systemctl", "status", SERVICE, "--no-pager"])
            input(f"{C.YELLOW}Press Enter...{C.NC}")
        elif choice == "5":
            subprocess.run(["journalctl", "-u", SERVICE, "-n", "30", "--no-pager"])
            input(f"{C.YELLOW}Press Enter...{C.NC}")
        elif choice == "0":
            return


def show_links():
    _clear()
    print(f"{C.BOLD}{C.GREEN}🔗 Web Proxy links{C.NC}")
    print(LINE)
    conf = load_conf()
    shown = False
    if conf.get("mode") == "self-hosted" and os.path.exists(UNIT_FILE):
        show_self_hosted_links(conf)
        shown = True
    for w in conf.get("workers", []):
        tg, https = webproxy_links(w["host"], w["secret"])
        print(f"\n{C.BOLD}☁️  Worker {w['name']}{C.NC}")
        print(f"  Host   : {C.WHITE}{w['host']}{C.NC}")
        print(f"  Link   : {C.CYAN}{tg}{C.NC}")
        print(f"  Share  : {C.CYAN}{https}{C.NC}")
        if w.get("admin"):
            print(f"  Panel  : {C.CYAN}https://{w['host']}/{w['admin']}{C.NC}")
        shown = True
    if not shown:
        print(f"{C.YELLOW}⚠️ No web proxy configured yet.{C.NC}")
    print(f"\n{C.YELLOW}ℹ️  Needs the official Telegram app (Android 12.10+, Desktop 7.1+).{C.NC}")
    _pause()


def change_credentials():
    _clear()
    print(f"{C.BOLD}{C.GREEN}🔑 Change secret / admin path / decoy site (self-hosted){C.NC}")
    print(LINE)
    conf = load_conf()
    if conf.get("mode") != "self-hosted" or not os.path.exists(UNIT_FILE):
        print(f"{C.YELLOW}⚠️ Self-hosted web proxy is not installed.{C.NC}")
        return _pause()
    if not _need_root():
        return _pause()
    print(f"Current secret: {C.WHITE}{conf['secret']}{C.NC}")
    s = _ask("New secret (32 hex chars, Enter = generate random, 'keep' = unchanged)", "")
    if s == "keep":
        pass
    elif not s:
        conf["secret"] = new_secret()
    elif valid_secret(s):
        conf["secret"] = s.lower()
    else:
        print(f"{C.RED}❌ Secret must be 32 hex characters (optionally prefixed with dd).{C.NC}")
        return _pause()
    a = _ask("Admin path", conf["admin"])
    if not re.fullmatch(r"[A-Za-z0-9._~-]{4,64}", a):
        print(f"{C.RED}❌ Admin path: 4-64 letters, digits, . _ ~ -{C.NC}")
        return _pause()
    conf["admin"] = a
    conf["decoy"] = ask_decoy(conf.get("decoy", ""))
    save_conf(conf)
    write_env(conf)
    _run(["systemctl", "restart", SERVICE])
    print(f"{C.GREEN}✅ Updated. Old links stop working; share the new one.{C.NC}")
    show_self_hosted_links(conf)
    _pause()


def uninstall_self_hosted():
    _clear()
    print(f"{C.BOLD}{C.RED}🗑️ Remove self-hosted Web Proxy{C.NC}")
    print(LINE)
    if not _need_root():
        return _pause()
    if not _yes("Remove the web proxy service and its nginx site?", False):
        return
    _run(["systemctl", "disable", "--now", SERVICE])
    for p in (UNIT_FILE, NGINX_LINK, NGINX_SITE, NGINX_MAP_FILE, ENV_FILE):
        try:
            os.remove(p)
        except FileNotFoundError:
            pass
    shutil.rmtree(WEB_DIR, ignore_errors=True)
    _run(["systemctl", "daemon-reload"])
    if shutil.which("nginx") and _run(["nginx", "-t"]).returncode == 0:
        _run(["systemctl", "reload", "nginx"])
    conf = load_conf()
    conf.pop("domain", None)
    conf.pop("secret", None)
    conf.pop("admin", None)
    conf["mode"] = None
    save_conf(conf)
    print(f"{C.GREEN}✅ Removed. (nginx, certbot and the certificate were left in place.){C.NC}")
    _pause()


# ---------------------------------------------------------------- Cloudflare Worker
def _worker_source():
    for base in (WEB_DIR, SRC_DIR):
        p = os.path.join(base, "worker.js")
        if os.path.exists(p):
            with open(p, encoding="utf-8") as f:
                return f.read()
    try:
        with urllib.request.urlopen(f"{RAW_BASE}/worker.js", timeout=30) as r:
            return r.read().decode("utf-8")
    except Exception as e:
        print(f"{C.RED}❌ worker.js not available: {e}{C.NC}")
        return None


def _cf(method, path, token, **kw):
    import requests
    r = requests.request(method, f"{CF_API}{path}", headers={"Authorization": f"Bearer {token}"}, timeout=60, **kw)
    try:
        data = r.json()
    except Exception:
        data = {"success": False, "errors": [{"message": r.text[:200]}]}
    return data


def _cf_error(data):
    errs = data.get("errors") or []
    return "; ".join(f"{e.get('code', '')} {e.get('message', '')}".strip() for e in errs) or "unknown error"


def attach_custom_domain(token, acct, name, hostname):
    """Binds hostname (a name inside a zone of this Cloudflare account) to the worker.
    Cloudflare creates the DNS record and the TLS certificate itself."""
    labels = hostname.split(".")
    zone = None
    for i in range(len(labels) - 1):
        candidate = ".".join(labels[i:])
        data = _cf("GET", "/zones", token, params={"name": candidate, "account.id": acct})
        found = data.get("result") or []
        if data.get("success") and found:
            zone = found[0]
            break
        if not data.get("success"):
            print(f"{C.RED}❌ Could not look up the zone: {_cf_error(data)}{C.NC}")
            print(f"{C.YELLOW}   The token needs 'Zone → Zone → Read' in addition to Workers permissions.{C.NC}")
            return False
    if not zone:
        print(f"{C.RED}❌ No zone for {hostname} in this Cloudflare account.{C.NC}")
        print(f"{C.YELLOW}   Add the domain to Cloudflare first (its nameservers must point to Cloudflare).{C.NC}")
        return False
    data = _cf("PUT", f"/accounts/{acct}/workers/domains", token, json={
        "hostname": hostname, "service": name, "environment": "production",
        "zone_id": zone["id"], "zone_name": zone["name"],
    })
    if not data.get("success"):
        print(f"{C.RED}❌ Could not attach the domain: {_cf_error(data)}{C.NC}")
        print(f"{C.YELLOW}   If a DNS record named {hostname} already exists, delete it first.{C.NC}")
        return False
    return True


def deploy_worker():
    _clear()
    print(f"{C.BOLD}{C.GREEN}☁️ Deploy Web Proxy to Cloudflare Workers{C.NC}")
    print(LINE)
    try:
        import requests  # noqa: F401
    except ImportError:
        print(f"{C.RED}❌ Python 'requests' is missing: pip3 install --break-system-packages requests{C.NC}")
        return _pause()
    print(f"{C.YELLOW}Create an API token at https://dash.cloudflare.com/profile/api-tokens{C.NC}")
    print(f"{C.YELLOW}(template \"Edit Cloudflare Workers\"; for a custom domain also add Zone → Read). The token is used once and not stored.{C.NC}\n")
    token = _ask("Cloudflare API token")
    if not token:
        return
    source = _worker_source()
    if not source:
        return _pause()

    acct = _ask("Account ID (leave empty to detect)")
    if not acct:
        data = _cf("GET", "/accounts", token)
        accounts = data.get("result") or []
        if not data.get("success") or not accounts:
            print(f"{C.RED}❌ Could not list accounts: {_cf_error(data)}{C.NC}")
            print(f"{C.YELLOW}   Enter the Account ID manually (Workers & Pages → right sidebar).{C.NC}")
            return _pause()
        acct = accounts[0]["id"]
        print(f"{C.GREEN}Using account: {accounts[0].get('name', acct)}{C.NC}")

    name = _ask("Worker name", "tg-proxy-" + secrets.token_hex(3)).lower()
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,50}", name):
        print(f"{C.RED}❌ Invalid worker name.{C.NC}")
        return _pause()
    secret = _ask("Secret (32 hex, Enter = random)", "") or new_secret()
    if not valid_secret(secret):
        print(f"{C.RED}❌ Secret must be 32 hex characters.{C.NC}")
        return _pause()
    admin = _ask("Admin path", new_admin())
    decoy = ask_decoy("")

    metadata = {
        "main_module": "worker.js",
        "compatibility_date": WORKER_COMPAT_DATE,
        "compatibility_flags": WORKER_COMPAT_FLAGS,
        "bindings": [
            {"type": "secret_text", "name": "SECRET", "text": secret},
            {"type": "plain_text", "name": "ADMIN", "text": admin},
        ] + ([{"type": "plain_text", "name": "DECOY", "text": decoy}] if decoy else []),
    }
    print(f"{C.CYAN}⬆️  Uploading worker...{C.NC}")
    data = _cf("PUT", f"/accounts/{acct}/workers/scripts/{name}", token, files={
        "metadata": (None, json.dumps(metadata), "application/json"),
        "worker.js": ("worker.js", source.encode("utf-8"), "application/javascript+module"),
    })
    if not data.get("success"):
        print(f"{C.RED}❌ Upload failed: {_cf_error(data)}{C.NC}")
        return _pause()

    custom = _ask("Custom domain for this worker (e.g. proxy.example.com, empty = Cloudflare's workers.dev address)", "").lower()
    host = ""
    if custom:
        if not valid_domain(custom):
            print(f"{C.RED}❌ Invalid domain. The worker was uploaded; add the domain later from the menu.{C.NC}")
            return _pause()
        print(f"{C.CYAN}🔗 Attaching {custom}...{C.NC}")
        if attach_custom_domain(token, acct, name, custom):
            host = custom
            _cf("POST", f"/accounts/{acct}/workers/scripts/{name}/subdomain", token, json={"enabled": False})
        else:
            print(f"{C.YELLOW}⚠️ Worker uploaded but the domain was not attached; use the menu's 'custom domain' option to retry.{C.NC}")
            return _pause()
    else:
        sub = _cf("GET", f"/accounts/{acct}/workers/subdomain", token)
        subdomain = (sub.get("result") or {}).get("subdomain")
        if not subdomain:
            wanted = _ask("Your account has no workers.dev subdomain yet. Choose one", "")
            if not wanted:
                print(f"{C.YELLOW}⚠️ Worker uploaded, but it has no address yet: add a custom domain from the menu.{C.NC}")
                return _pause()
            put = _cf("PUT", f"/accounts/{acct}/workers/subdomain", token, json={"subdomain": wanted})
            if not put.get("success"):
                print(f"{C.RED}❌ Could not set subdomain: {_cf_error(put)}{C.NC}")
                return _pause()
            subdomain = wanted
        en = _cf("POST", f"/accounts/{acct}/workers/scripts/{name}/subdomain", token, json={"enabled": True})
        if not en.get("success"):
            print(f"{C.YELLOW}⚠️ Could not enable workers.dev route automatically: {_cf_error(en)}{C.NC}")
        host = f"{name}.{subdomain}.workers.dev"

    conf = load_conf()
    workers = [w for w in conf.get("workers", []) if w.get("name") != name]
    workers.append({"name": name, "host": host, "secret": secret, "admin": admin, "account": acct})
    conf["workers"] = workers
    save_conf(conf)

    tg, https = webproxy_links(host, secret)
    print(f"\n{C.GREEN}{C.BOLD}✅ Worker deployed{C.NC}")
    print(f"  Host  : {C.WHITE}{host}{C.NC}")
    print(f"  Link  : {C.CYAN}{tg}{C.NC}")
    print(f"  Share : {C.CYAN}{https}{C.NC}")
    print(f"  Panel : {C.CYAN}https://{host}/{admin}{C.NC}")
    print(f"{C.YELLOW}  (It may take a minute to become reachable. workers.dev addresses are blocked in some countries; a custom domain avoids that.){C.NC}")
    _pause()


def custom_domain_menu():
    _clear()
    print(f"{C.BOLD}{C.GREEN}🌍 Custom domain for a Cloudflare Worker{C.NC}")
    print(LINE)
    conf = load_conf()
    workers = conf.get("workers", [])
    if not workers:
        print(f"{C.YELLOW}⚠️ No workers deployed from this menu yet (use option 5 first).{C.NC}")
        return _pause()
    for i, w in enumerate(workers, 1):
        print(f"  {i}. {w['name']}  ({w['host']})")
    try:
        w = workers[int(input(f"{C.BOLD}{C.PURPLE}Select number: {C.NC}").strip()) - 1]
    except (ValueError, IndexError):
        print(f"{C.RED}❌ Invalid selection.{C.NC}")
        return _pause()
    print(f"{C.YELLOW}The domain must already be a zone in the same Cloudflare account.{C.NC}")
    print(f"{C.YELLOW}Token permissions: Workers Scripts (Edit) + Zone (Read) + Workers Routes/Domains (Edit).{C.NC}")
    host = _ask("Domain/subdomain (e.g. proxy.example.com)", "").lower()
    if not valid_domain(host):
        print(f"{C.RED}❌ Invalid domain.{C.NC}")
        return _pause()
    token = _ask("Cloudflare API token")
    if not token:
        return
    if not attach_custom_domain(token, w["account"], w["name"], host):
        return _pause()
    if _yes("Disable the default workers.dev address of this worker?", True):
        _cf("POST", f"/accounts/{w['account']}/workers/scripts/{w['name']}/subdomain", token, json={"enabled": False})
    w["host"] = host
    save_conf(conf)
    tg, https = webproxy_links(host, w["secret"])
    print(f"\n{C.GREEN}{C.BOLD}✅ Domain attached{C.NC}")
    print(f"  Link  : {C.CYAN}{tg}{C.NC}")
    print(f"  Share : {C.CYAN}{https}{C.NC}")
    if w.get("admin"):
        print(f"  Panel : {C.CYAN}https://{host}/{w['admin']}{C.NC}")
    print(f"{C.YELLOW}  Old links (workers.dev) no longer work; share the new one.{C.NC}")
    _pause()


def delete_worker():
    _clear()
    print(f"{C.BOLD}{C.RED}🗑️ Remove a Cloudflare Worker{C.NC}")
    print(LINE)
    conf = load_conf()
    workers = conf.get("workers", [])
    if not workers:
        print(f"{C.YELLOW}⚠️ No workers recorded.{C.NC}")
        return _pause()
    for i, w in enumerate(workers, 1):
        print(f"  {i}. {w['name']}  ({w['host']})")
    try:
        w = workers[int(input(f"{C.BOLD}{C.PURPLE}Select number: {C.NC}").strip()) - 1]
    except (ValueError, IndexError):
        print(f"{C.RED}❌ Invalid selection.{C.NC}")
        return _pause()
    token = _ask("Cloudflare API token (to delete it remotely, empty = only forget it locally)")
    if token:
        data = _cf("DELETE", f"/accounts/{w['account']}/workers/scripts/{w['name']}", token)
        if not data.get("success"):
            print(f"{C.RED}❌ Delete failed: {_cf_error(data)}{C.NC}")
            return _pause()
    conf["workers"] = [x for x in workers if x["name"] != w["name"]]
    save_conf(conf)
    print(f"{C.GREEN}✅ Done.{C.NC}")
    _pause()


def manual_worker_guide():
    _clear()
    print(f"{C.BOLD}{C.GREEN}☁️ Worker: manual deploy / link builder{C.NC}")
    print(LINE)
    out_dir = "/root/webproxy-worker"
    source = _worker_source()
    if source:
        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, "worker.js"), "w", encoding="utf-8") as f:
            f.write(source)
        print(f"{C.GREEN}✅ worker.js saved to {out_dir}/worker.js{C.NC}\n")
    secret, admin = new_secret(), new_admin()
    print(f"{C.BOLD}Steps (Cloudflare dashboard):{C.NC}")
    print("  1. Workers & Pages → Create → Worker → Deploy")
    print("  2. Edit code → paste the whole worker.js → Deploy")
    print("  3. Settings → Variables and Secrets, add:")
    print(f"       SECRET = {C.WHITE}{secret}{C.NC}")
    print(f"       ADMIN  = {C.WHITE}{admin}{C.NC}")
    print(f"       DECOY  = (optional) URL of YOUR OWN website to show instead of the built-in site")
    print("  4. (Optional) Settings → Domains & Routes → Add → Custom domain: use your own domain")
    print("  5. Your link is built below from the worker's address.\n")
    host = _ask("Worker address once deployed (e.g. name.sub.workers.dev, empty to skip)", "").lower()
    if host:
        host = re.sub(r"^https?://", "", host).strip("/")
        sec = _ask("Secret you set", secret)
        if valid_secret(sec):
            tg, https = webproxy_links(host, sec)
            print(f"\n  Link  : {C.CYAN}{tg}{C.NC}")
            print(f"  Share : {C.CYAN}{https}{C.NC}")
            print(f"  Panel : {C.CYAN}https://{host}/{admin}{C.NC}")
        else:
            print(f"{C.RED}❌ Invalid secret.{C.NC}")
    _pause()


# ---------------------------------------------------------------- menu
def web_menu(hooks=None):
    hooks = hooks or {}
    while True:
        _clear()
        conf = load_conf()
        st = service_state()
        print(f"{C.BOLD}{C.GREEN}🌐 Telegram Web Proxy (tg://webproxy){C.NC}")
        print(LINE)
        if st == "not_installed":
            print(f"  Self-hosted: {C.YELLOW}Not installed{C.NC}")
        else:
            col = C.GREEN if st == "active" else C.RED
            print(f"  Self-hosted: {col}{st}{C.NC}  ({conf.get('domain', '?')})")
        print(f"  Workers    : {C.WHITE}{len(conf.get('workers', []))}{C.NC}")
        print("")
        print(f"  {C.GREEN}1.{C.NC} 🖥️  Install on this server (nginx + HTTPS)")
        print(f"  {C.GREEN}2.{C.NC} ⚙️  Service management")
        print(f"  {C.GREEN}3.{C.NC} 🔗 Show links")
        print(f"  {C.GREEN}4.{C.NC} 🔑 Change secret / admin path / decoy site")
        print(f"  {C.GREEN}5.{C.NC} ☁️  Deploy to Cloudflare Worker (API)")
        print(f"  {C.GREEN}6.{C.NC} 🌍 Custom domain for a Worker")
        print(f"  {C.GREEN}7.{C.NC} 📄 Worker manual guide + link builder")
        print(f"  {C.GREEN}8.{C.NC} ➖ Remove a Cloudflare Worker")
        print(f"  {C.GREEN}9.{C.NC} 🗑️  Remove self-hosted web proxy")
        print(f"  {C.GREEN}0.{C.NC} Back")
        print(LINE)
        choice = input(f"{C.BOLD}{C.PURPLE}Select an option: {C.NC}").strip()
        if choice == "1":
            install_self_hosted(hooks)
        elif choice == "2":
            service_menu()
        elif choice == "3":
            show_links()
        elif choice == "4":
            change_credentials()
        elif choice == "5":
            deploy_worker()
        elif choice == "6":
            custom_domain_menu()
        elif choice == "7":
            manual_worker_guide()
        elif choice == "8":
            delete_worker()
        elif choice == "9":
            uninstall_self_hosted()
        elif choice == "0":
            return
        else:
            print(f"{C.RED}❌ Invalid option{C.NC}")
            time.sleep(1)
