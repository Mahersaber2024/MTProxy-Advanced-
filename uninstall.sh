#!/bin/bash
# uninstall.sh - Uninstall MTProxy Manager

echo "🗑️ Uninstalling MTProxy Manager..."

# Stop and remove service
sudo systemctl stop mtprotoproxy 2>/dev/null
sudo systemctl disable mtprotoproxy 2>/dev/null
sudo rm -f /etc/systemd/system/mtprotoproxy.service
sudo systemctl daemon-reload

# Stop and remove SOCKS5 service
sudo systemctl stop mtsocks 2>/dev/null
sudo systemctl disable mtsocks 2>/dev/null
sudo rm -f /etc/systemd/system/mtsocks.service
sudo systemctl daemon-reload

# Stop and remove per-port proxy instances
for u in $(systemctl list-units --all --plain --no-legend 'mtproxy-inst@*' 2>/dev/null | awk '{print $1}'); do
  sudo systemctl disable --now "$u" 2>/dev/null
done
sudo rm -f /etc/systemd/system/mtproxy-inst@.service
sudo systemctl daemon-reload

# Remove web proxy (self-hosted) if present
sudo systemctl disable --now mtproxy-web 2>/dev/null
sudo rm -f /etc/systemd/system/mtproxy-web.service
sudo rm -f /etc/nginx/sites-enabled/mtproxy-web /etc/nginx/sites-available/mtproxy-web /etc/nginx/conf.d/mtproxy-web-upgrade.conf
sudo rm -rf /opt/mtproxy-web
sudo systemctl daemon-reload
if command -v nginx >/dev/null 2>&1 && sudo nginx -t >/dev/null 2>&1; then sudo systemctl reload nginx 2>/dev/null; fi

# Remove proxy directory and configs
sudo rm -rf /opt/mtprotoproxy
sudo rm -rf /etc/mtpulse
sudo rm -f /usr/local/bin/mtproxy
sudo rm -f /usr/local/bin/test_proxy.py
sudo rm -f /usr/local/bin/mtproxy_stats.py
sudo rm -f /usr/local/bin/mtproxy_socks.py
sudo rm -f /usr/local/bin/socks5_server.py
sudo rm -f /usr/local/bin/mtproxy_web.py

echo "✅ Uninstallation completed!"
