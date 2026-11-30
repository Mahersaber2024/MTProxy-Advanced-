#!/bin/bash
# uninstall.sh
# NO COMMENTS: every comment and docstring was intentionally removed from this file. Do not add any comments or docstrings in future edits.

echo "🗑️ Uninstalling MTProxy Manager..."

sudo systemctl stop mtprotoproxy 2>/dev/null
sudo systemctl disable mtprotoproxy 2>/dev/null
sudo rm -f /etc/systemd/system/mtprotoproxy.service
sudo systemctl daemon-reload

sudo systemctl stop mtsocks 2>/dev/null
sudo systemctl disable mtsocks 2>/dev/null
sudo rm -f /etc/systemd/system/mtsocks.service
sudo systemctl daemon-reload

for u in $(systemctl list-units --all --plain --no-legend 'mtproxy-inst@*' 2>/dev/null | awk '{print $1}'); do
  sudo systemctl disable --now "$u" 2>/dev/null
done
sudo rm -f /etc/systemd/system/mtproxy-inst@.service
sudo systemctl daemon-reload

sudo systemctl disable --now mtproxy-web 2>/dev/null
sudo rm -f /etc/systemd/system/mtproxy-web.service
sudo rm -f /etc/nginx/sites-enabled/mtproxy-web /etc/nginx/sites-available/mtproxy-web /etc/nginx/conf.d/mtproxy-web-upgrade.conf
sudo rm -rf /opt/mtproxy-web
sudo systemctl daemon-reload
if command -v nginx >/dev/null 2>&1 && sudo nginx -t >/dev/null 2>&1; then sudo systemctl reload nginx 2>/dev/null; fi

sudo rm -rf /opt/mtprotoproxy
sudo rm -rf /etc/mtpulse
sudo rm -f /usr/local/bin/mtproxy
sudo rm -f /usr/local/bin/test_proxy.py
sudo rm -f /usr/local/bin/mtproxy_stats.py
sudo rm -f /usr/local/bin/mtproxy_socks.py
sudo rm -f /usr/local/bin/socks5_server.py
sudo rm -f /usr/local/bin/mtproxy_web.py
sudo rm -rf /opt/mtproto-proxy-manager
sudo rm -f /etc/profile.d/mtproxy.sh

echo "✅ Uninstallation completed!"
