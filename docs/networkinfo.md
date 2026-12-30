# Parsec Photogrammetry Rig — Network & Service Topology

This document describes the local network architecture, DNS resolution, reverse-proxy routing, and remote management services for the `parsec.lan` photogrammetry capture rig.

## Architecture Diagram

```mermaid
---
config:
  theme: base
  layout: elk
  themeVariables:
    darkMode: true
    background: '#18191b'
    fontFamily: 'Segoe UI, Inter, -apple-system, sans-serif'
    fontSize: '13px'
    lineColor: '#9ca3af'
    textColor: '#f3f4f6'
    edgeLabelBackground: '#18191b'
  themeCSS: |
    .node rect, .node circle, .node ellipse, .node polygon, .cluster rect {
      filter: none !important;
      box-shadow: none !important;
    }
    .node rect, .node circle, .node polygon {
      stroke: #e5e7eb !important;
      stroke-width: 1.5px !important;
    }
    .cluster rect {
      rx: 8px !important;
      ry: 8px !important;
    }
    .cluster-label span, .cluster-label p {
      font-weight: 700 !important;
      color: #f3f4f6 !important;
    }
---
flowchart TD
    Internet((Internet / WAN))

    subgraph Workstation["Main Workstation (Windows 11)"]
        direction TB
        Hosts["Windows hosts file<br/>*.parsec.lan → 192.168.137.127"]
        WiFi["Wi-Fi Adapter<br/>(Upstream WAN)"]
        ICS{{"Windows Network Sharing<br/>(ICS / NAT)"}}
        NIC["Ethernet NIC<br/>(192.168.137.1)"]
        WiFi --> ICS --> NIC
        Hosts -.->|"Resolves *.parsec.lan"| NIC
    end

    subgraph Router["TP-Link LAN Router (10.1.1.0/24 / router.parsec.lan)"]
        direction TB
        RouterWAN["WAN Interface<br/>(192.168.137.127)"]
        PortFwd["Port Forward<br/>TCP 443 → 10.1.1.111:443"]
        RouterWeb["TP-Link Web Portal<br/>(Port 8888)"]
        RouterWAN --> PortFwd
        RouterWAN -.->|"HTTP :8888 (bypasses proxy)"| RouterWeb
    end

    subgraph NAS["<span style='display:inline-block; transform:translateX(-65px);'>Synology NAS (10.1.1.111 / nas.parsec.lan)</span>"]

        direction TB
        RevProxy["DSM Reverse Proxy<br/>(Port 443)"]
        WebPortal["DSM Web Portal<br/>(Port 5001)"]
    end

    subgraph Satellites["Satellite Nodes (10.1.1.0/24) — Canon Control Server REST API (:42424)"]
        direction LR
        North["north.parsec.lan<br/>(10.1.1.101:42424)"]
        East["east.parsec.lan<br/>(10.1.1.102:42424)"]
        South["south.parsec.lan<br/>(10.1.1.103:42424)"]
        West["west.parsec.lan<br/>(10.1.1.104:42424)"]
    end

    Internet <==>|"Wireless"| WiFi
    NIC ===|"Ethernet (192.168.137.x)"| RouterWAN

    PortFwd ==>|"TCP 443"| RevProxy
    RevProxy -->|"nas.parsec.lan"| WebPortal
    RevProxy -->|"north.parsec.lan → :42424"| North
    RevProxy -->|"east.parsec.lan → :42424"| East
    RevProxy -->|"south.parsec.lan → :42424"| South
    RevProxy -->|"west.parsec.lan → :42424"| West

    style Workstation fill:#2c2e33,stroke:#71767f,stroke-width:1.5px,stroke-dasharray:5 4,rx:8,ry:8,color:#f3f4f6
    style Router fill:#2c2e33,stroke:#71767f,stroke-width:1.5px,stroke-dasharray:5 4,rx:8,ry:8,color:#f3f4f6
    style NAS fill:#2c2e33,stroke:#71767f,stroke-width:1.5px,stroke-dasharray:5 4,rx:8,ry:8,color:#f3f4f6
    style Satellites fill:#2c2e33,stroke:#71767f,stroke-width:1.5px,stroke-dasharray:5 4,rx:8,ry:8,color:#f3f4f6

    classDef navyNode fill:#0d2163,stroke:#e5e7eb,stroke-width:1.5px,color:#ffffff
    classDef redNode fill:#63160c,stroke:#e5e7eb,stroke-width:1.5px,color:#ffffff

    class Internet,Hosts,WiFi,ICS,NIC,RouterWAN,RouterWeb,WebPortal,North,East,South,West navyNode
    class PortFwd,RevProxy redNode
```

---

## Node Directory

| Role | Hostname (`parsec.lan`) | IP Address | Primary Services & Ports | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **Main Workstation** | — | `192.168.137.1` (Ethernet)<br/>DHCP (Wi-Fi) | Canon Control Client<br/>RustDesk Client | Bridges upstream Wi-Fi to the wired rig LAN via Windows Internet Connection Sharing (ICS). |
| **LAN Router** | `router.parsec.lan` | `192.168.137.127` (WAN)<br/>`10.1.1.0/24` (LAN) | Web Admin UI (`HTTP :8888`)<br/>Port Forward (`TCP 443 → 10.1.1.111`) | TP-Link router isolating the `10.1.1.0/24` rig subnet behind NAT. |
| **Synology NAS** | `nas.parsec.lan` | `10.1.1.111` | DSM Reverse Proxy (`HTTPS :443`)<br/>DSM Web Portal (`HTTPS :5001`)<br/>Self-Hosted RustDesk Server | Terminates TLS for `*.parsec.lan`, routes API traffic to satellites, stores captured image assets, and brokers remote desktop sessions. |
| **Satellite — North** | `north.parsec.lan` | `10.1.1.101` | Canon Control Server (`:42424`)<br/>RustDesk Client | Controls cameras assigned to the North array sector. |
| **Satellite — East** | `east.parsec.lan` | `10.1.1.102` | Canon Control Server (`:42424`)<br/>RustDesk Client | Controls cameras assigned to the East array sector. |
| **Satellite — South** | `south.parsec.lan` | `10.1.1.103` | Canon Control Server (`:42424`)<br/>RustDesk Client | Controls cameras assigned to the South array sector. |
| **Satellite — West** | `west.parsec.lan` | `10.1.1.104` | Canon Control Server (`:42424`)<br/>RustDesk Client | Controls cameras assigned to the West array sector. |

---

## Traffic Flows & Protocols

### 1. Internet Uplink & Windows ICS Bridge
* **Upstream Connectivity:** The Windows 11 Main Workstation connects to the internet over Wi-Fi and shares that connection to its wired Ethernet interface (`192.168.137.1`) using **Windows Internet Connection Sharing (ICS)**.
* **Double-NAT Isolation:** Windows ICS provides DHCP and NAT on `192.168.137.0/24`, assigning `192.168.137.127` to the WAN port of the TP-Link router. The router manages the internal `10.1.1.0/24` subnet where the NAS and four satellite capture nodes reside.

### 2. Local Name Resolution (`hosts` File)
Because the Main Workstation sits on the `192.168.137.x` WAN side of the TP-Link router, local domain names are mapped statically in `C:\Windows\System32\drivers\etc\hosts` to the router's WAN interface:

```text
192.168.137.127   router.parsec.lan
192.168.137.127   nas.parsec.lan
192.168.137.127   north.parsec.lan
192.168.137.127   east.parsec.lan
192.168.137.127   south.parsec.lan
192.168.137.127   west.parsec.lan
```

### 3. HTTPS Subdomain Routing & Canon Control REST API
1. **Workstation → Router:** The Canon Control Client (or a web browser) initiates an `HTTPS` request on **TCP port `443`** to a `*.parsec.lan` subdomain (which resolves to `192.168.137.127`).
2. **Router → NAS:** The TP-Link router forwards all incoming **TCP `443`** traffic directly to the Synology NAS (`10.1.1.111:443`).
3. **NAS Reverse Proxy → Target Service:** Synology DSM's built-in reverse proxy terminates TLS and routes traffic by hostname:
   * `https://nas.parsec.lan` → `10.1.1.111:5001` (Synology DSM Web Portal)
   * `https://north.parsec.lan` → `10.1.1.101:42424` (North Canon Control Server REST API)
   * `https://east.parsec.lan` → `10.1.1.102:42424` (East Canon Control Server REST API)
   * `https://south.parsec.lan` → `10.1.1.103:42424` (South Canon Control Server REST API)
   * `https://west.parsec.lan` → `10.1.1.104:42424` (West Canon Control Server REST API)

### 4. Router Management Access (`HTTP :8888`)
* The TP-Link web administration portal is accessed directly at **`http://router.parsec.lan:8888`**.
* This traffic bypasses the NAS reverse proxy entirely—routing straight to the TP-Link WAN management listener on port `8888`—so the router's web scripts, cookies, and CSRF checks function without proxy header interference.

### 5. Remote Desktop Management (Self-Hosted RustDesk)
* **Server (`nas.parsec.lan` / `10.1.1.111`):** The Synology NAS runs a self-hosted **RustDesk OSS** rendezvous/ID server (`hbbs`) and relay server (`hbbr`).
* **Workstation → Satellites:** Both the Main Workstation and all four satellite nodes (`north`, `east`, `south`, `west`) run the RustDesk client configured against the NAS server. This allows direct graphical remote desktop access from the Main Workstation to any satellite node across the NAT boundary without opening individual RDP/VNC port forwards on the TP-Link router.
