# Satellite pm2 Setup (Windows)

Step-by-step instructions for bringing each satellite (**north**, **east**,
**south**, **west**) under pm2 management. Repeat the whole procedure on each
machine; steps that differ per machine are called out.

What ends up running on each satellite:

| pm2 app | What it is | Port |
| --- | --- | --- |
| `PARSEC-Server` | Canon camera control server (`nodejs-canon-control-server`) | 42424 (HTTPS) |
| `esper-status-server` | ESPER trigger-box status + gated focus/shutter control | 8791 (HTTP) |
| `deploy-agent` | Auto-deploys when code lands on `update-2027` | — |

---

## 0. Prerequisites (once per machine)

1. **Git for Windows** — already present if you cloned the repo.
2. **Node.js 22 LTS** — check with `node -v`. If missing:
   ```powershell
   winget install OpenJS.NodeJS.LTS
   ```
   (or download the installer from nodejs.org). **Open a new terminal** after
   installing so PATH is refreshed.
3. **pm2**:
   ```powershell
   npm install -g pm2
   pm2 -v    # verify
   ```

> Do **not** run `pm2 startup` — that is the Linux mechanism and does not work
> on Windows. Boot persistence is handled in step 6 with a scheduled task.

## 1. Get the code

If `C:\PARSECTools` does not exist yet on this machine:

```powershell
cd C:\
git clone -b update-2027 --recurse-submodules https://github.com/UWStout/PARSEC-Monorepo.git PARSECTools
```

If it already exists (e.g. north), make sure it is current — **this requires
pi to have pushed the pending commits first**:

```powershell
cd C:\PARSECTools
git pull
git submodule update --init --recursive
```

## 2. Camera server (`PARSEC-Server`)

```powershell
cd C:\PARSECTools\nodejs-canon-control-server
npm install
```

The server reads its TLS material from `./ssl_certs/server.key` and
`./ssl_certs/server.crt`. Those files are gitignored, so generate them on the
machine (needs `openssl`, which ships with Git for Windows):

```powershell
cd ssl_certs
bash gen_cert.sh
cd ..
```

This creates a **self-signed** certificate — browsers will show a warning and
API clients must skip verification (`curl -k`). That is fine for LAN use. If
clients ever need CA-trusted certificates, use the scripts in
`certificate-generator/` instead — ask pi before going down that path.

Optional per-machine `.env` file (create `nodejs-canon-control-server\.env`):

```
HOST_NICKNAME=north
```

(substitute `east` / `south` / `west` on those machines; used in logs and
display). All other settings have working defaults.

Start it under pm2:

```powershell
npm run monit
```

That runs `pm2 start ecosystem.config.cjs --env production` → app name
`PARSEC-Server`, HTTPS on port 42424, 9 GB heap cap, auto-restart with 2 s
delay.

## 3. esper-status-server (recommended)

```powershell
cd C:\PARSECTools\esper-status-server
npm install
pm2 start src/statusServer.js --name esper-status-server -- --enable-control
```

- `--enable-control` activates the focus/shutter endpoints. **Without it**,
  control requests get `403` and the server is read-only monitoring. Omit the
  flag if you decide a machine should not accept remote shutter commands.
- Everything after `--` is passed to the script; other flags: `--port`,
  `--host`, `--timeout`, `--mock` (simulated boxes, no hardware — useful for
  a first smoke test).

## 4. Firewall (admin PowerShell, once per machine)

```powershell
netsh advfirewall firewall add rule name="PARSEC Camera Server HTTPS" dir=in action=allow protocol=TCP localport=42424
netsh advfirewall firewall add rule name="ESPER Status Server" dir=in action=allow protocol=TCP localport=8791
```

(Alternatively, click **Allow access** in the Windows Firewall dialog that
appears the first time Node.js listens.)

## 5. deploy-agent (auto-deploy on push)

The agent has no dependencies — nothing to install:

```powershell
cd C:\PARSECTools\tools\deploy-agent
pm2 start deploy-agent.mjs --name deploy-agent
```

It polls `origin/update-2027` every 45 s, pulls the tracked repos, refreshes
npm dependencies when code lands, and restarts the pm2 apps for each affected
service. Both `PARSEC-Server` and `esper-status-server` are configured as
deployable apps (see `tools/deploy-agent/README.md`), so a change to either —
or to the shared `esper-photo-control` library — is deployed and restarted
automatically.

> **One-time step after the app-driven agent lands:** the running agent loads
> its code and config once at startup, so after pulling this update run
> `pm2 restart deploy-agent` on each satellite to activate it. Until then the
> previous agent keeps deploying only `PARSEC-Server`.

## 6. Persist everything across reboots

```powershell
pm2 save
schtasks /Create /TN "PM2 Resurrect" /TR "pm2 resurrect" /SC ONLOGON /F
```

`pm2 save` snapshots the current app list; the scheduled task restores it at
logon. Caveat: this requires someone to log in — for true headless boot
(no login), that is a future improvement; ask pi.

## 7. Verify

```powershell
pm2 list                          # all three apps "online"
curl -k https://localhost:42424   # camera server answers (-k = skip self-signed check)
curl http://localhost:8791/status # status server JSON; with --mock you'll see 3 fake boxes
```

From the main workstation, each satellite should also answer at
`https://<name>.parsec.lan:42424` and `http://<name>.parsec.lan:8791/status`
(name = north/east/south/west, per the lab DNS/hosts setup).

---

## Per-machine summary

| Machine | Extra step |
| --- | --- |
| north | clone already done — just `git pull` (after pi pushes) |
| east / south / west | clone first if not present (step 1); set own `HOST_NICKNAME` |

If a machine has no network, remember the fix that worked on north: restart
internet sharing on the host, then retry.