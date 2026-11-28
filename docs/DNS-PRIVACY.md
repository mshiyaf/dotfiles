# DNS privacy setup

Machine-local DNS changes made on 2026-11-28.
None of this is stowed; each step below was applied by hand and can be reversed by hand.

## How DNS resolves

```text
app / browser
  -> systemd-resolved (127.0.0.53)
       -> tailscale0: 100.100.100.100 (MagicDNS, routing domain "~.")  -> Pi-hole -> Quad9
       -> wlan0:      Quad9 over DNS-over-TLS (only if Tailscale is down)
```

Tailscale claims every domain (`~.`), so while it is up all lookups go through Pi-hole.
The home router is left alone because family devices on the same Wi-Fi are not on the tailnet.

Check it:

```bash
resolvectl status wlan0 tailscale0
resolvectl query doubleclick.net   # 0.0.0.0 via tailscale0 means Pi-hole is blocking
```

## 1. Wi-Fi fallback DNS: Quad9 over TLS instead of the ISP

The home Wi-Fi profiles `FTTH-5G` (5 GHz) and `FTTH` (2.4 GHz) used to take the ISP's DNS from DHCP (`203.153.41.28`, `203.153.44.44`).
If Tailscale dropped, lookups went unencrypted to the ISP.
Now this laptop ignores DHCP DNS on those profiles and uses Quad9 with DNS-over-TLS.

Applied:

```bash
for c in FTTH-5G FTTH; do
  nmcli con mod id "$c" \
    ipv4.ignore-auto-dns yes ipv4.dns "9.9.9.9#dns.quad9.net 149.112.112.112#dns.quad9.net" \
    ipv6.ignore-auto-dns yes ipv6.dns "2620:fe::fe#dns.quad9.net" \
    connection.dns-over-tls yes
done
nmcli con up id FTTH-5G   # reapply to the network you are on
```

Reverse (back to the router's DNS):

```bash
for c in FTTH-5G FTTH; do
  nmcli con mod id "$c" \
    ipv4.ignore-auto-dns no ipv4.dns "" \
    ipv6.ignore-auto-dns no ipv6.dns "" \
    connection.dns-over-tls default
done
nmcli con up id FTTH-5G   # reapply to the network you are on
```

Check a profile with `nmcli -g ipv4.ignore-auto-dns,ipv4.dns,connection.dns-over-tls con show id FTTH`.
This only affects those two profiles.
Other Wi-Fi networks, including the `FTTH_5GEXT` extender, still use whatever DNS they hand out.

## 2. Mullvad Browser: use system DNS so Pi-hole sees it

Mullvad Browser (`mullvad-browser-bin` from the CachyOS repo) ships with `network.trr.mode = 3`.
That forces DNS-over-HTTPS to Quad9 with no fallback, so its lookups skip Pi-hole.
A browser policy turns that off:

```bash
sudo tee /opt/mullvad-browser/distribution/policies.json >/dev/null <<'EOF'
{
  "policies": {
    "DNSOverHTTPS": { "Enabled": false, "Locked": true }
  }
}
EOF
```

No package owns this file, so it survives package updates.
Check it at `about:policies` in the browser.

Reverse (back to the browser's built-in Quad9 DoH):

```bash
sudo rm /opt/mullvad-browser/distribution/policies.json
```

Remove the browser entirely with `sudo pacman -Rns mullvad-browser-bin`.
