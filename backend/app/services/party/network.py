"""Cross-platform active LAN IPv4 discovery with virtual/VPN adapter filtering."""
from __future__ import annotations

import ctypes
import ipaddress
import json
import logging
import re
import socket
import subprocess
import sys
from typing import Any, Optional

from app.services.core.paths import subprocess_kwargs

logger = logging.getLogger(__name__)

_VIRTUAL_KEYWORDS = (
    "wsl",
    "hyper-v",
    "vethernet",
    "docker",
    "vmware",
    "virtualbox",
    "vbox",
    "tailscale",
    "zerotier",
    "wireguard",
    "wg0",
    "openvpn",
    "nordlynx",
    "proton",
    "mullvad",
    "cloudflare",
    "warp",
    "hamachi",
    "radmin",
    "tun",
    "tap-windows",
    "tap0",
    "utun",
    "awdl",
    "llw",
    "bridge",
    "br-",
    "veth",
    "virbr",
    "bluetooth",
    "npcap",
    "loopback",
    "virtual",
    "pseudo",
    "miniport",
    "teredo",
    "isatap",
)

_WIFI_KEYWORDS = ("wi-fi", "wifi", "wlan", "wireless", "802.11", "airport", "wl")
_ETH_KEYWORDS = ("ethernet", "eth", "enp", "eno", "ens", "lan", "gigabit", "realtek", "intel")

# Windows IP_ADAPTER_ADDRESSES constants
_AF_INET = 2
_GAA_FLAG_SKIP_ANYCAST = 0x0002
_GAA_FLAG_SKIP_MULTICAST = 0x0004
_GAA_FLAG_SKIP_DNS_SERVER = 0x0008
_GAA_FLAG_INCLUDE_GATEWAYS = 0x0080
_IF_OPER_STATUS_UP = 1
_IF_TYPE_ETHERNET_CSMACD = 6
_IF_TYPE_SOFTWARE_LOOPBACK = 24
_IF_TYPE_IEEE80211 = 71
_IF_TYPE_TUNNEL = 131
_ERROR_BUFFER_OVERFLOW = 111


def _is_valid_lan_ipv4(ip_str: str) -> Optional[ipaddress.IPv4Address]:
    try:
        addr = ipaddress.IPv4Address((ip_str or "").strip())
    except ValueError:
        return None
    if addr.is_loopback or addr.is_link_local or addr.is_multicast or addr.is_unspecified:
        return None
    return addr


def _is_cgnat(addr: ipaddress.IPv4Address) -> bool:
    return addr in ipaddress.IPv4Network("100.64.0.0/10")


def _classify_adapter(
    name: str,
    description: str,
    if_type: Optional[int] = None,
) -> tuple[str, bool]:
    combined = f"{name} {description}".lower()
    is_virtual = any(kw in combined for kw in _VIRTUAL_KEYWORDS)
    if if_type == _IF_TYPE_TUNNEL:
        is_virtual = True

    if if_type == _IF_TYPE_IEEE80211 or any(kw in combined for kw in _WIFI_KEYWORDS):
        kind = "wifi"
    elif if_type == _IF_TYPE_ETHERNET_CSMACD or any(kw in combined for kw in _ETH_KEYWORDS):
        kind = "ethernet"
    else:
        kind = "other"

    return kind, is_virtual


def probe_default_route_ip() -> Optional[str]:
    """Ask the OS routing table for the default outbound IPv4 without sending any packets."""
    for target in (("192.0.2.1", 80), ("10.255.255.255", 1)):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect(target)
            ip = sock.getsockname()[0]
            if _is_valid_lan_ipv4(ip) is not None:
                return ip
        except OSError:
            continue
        finally:
            sock.close()
    return None


def _enumerate_windows_adapters() -> list[dict[str, Any]]:
    """Enumerate UP IPv4 adapters via Win32 iphlpapi.GetAdaptersAddresses (zero subprocesses)."""
    if sys.platform != "win32":
        return []

    class SOCKADDR_IN(ctypes.Structure):
        _fields_ = [
            ("sin_family", ctypes.c_ushort),
            ("sin_port", ctypes.c_ushort),
            ("sin_addr", ctypes.c_ubyte * 4),
            ("sin_zero", ctypes.c_char * 8),
        ]

    class SOCKET_ADDRESS(ctypes.Structure):
        _fields_ = [
            ("lpSockaddr", ctypes.c_void_p),
            ("iSockaddrLength", ctypes.c_int),
        ]

    class IP_ADAPTER_UNICAST_ADDRESS_LH(ctypes.Structure):
        pass

    IP_ADAPTER_UNICAST_ADDRESS_LH._fields_ = [
        ("Length", ctypes.c_ulong),
        ("Flags", ctypes.c_ulong),
        ("Next", ctypes.POINTER(IP_ADAPTER_UNICAST_ADDRESS_LH)),
        ("Address", SOCKET_ADDRESS),
        ("PrefixOrigin", ctypes.c_int),
        ("SuffixOrigin", ctypes.c_int),
        ("DadState", ctypes.c_int),
        ("ValidLifetime", ctypes.c_ulong),
        ("PreferredLifetime", ctypes.c_ulong),
        ("LeaseLifetime", ctypes.c_ulong),
        ("OnLinkPrefixLength", ctypes.c_ubyte),
    ]

    class IP_ADAPTER_GATEWAY_ADDRESS_LH(ctypes.Structure):
        pass

    IP_ADAPTER_GATEWAY_ADDRESS_LH._fields_ = [
        ("Length", ctypes.c_ulong),
        ("Reserved", ctypes.c_ulong),
        ("Next", ctypes.POINTER(IP_ADAPTER_GATEWAY_ADDRESS_LH)),
        ("Address", SOCKET_ADDRESS),
    ]

    class IP_ADAPTER_ADDRESSES_LH(ctypes.Structure):
        pass

    IP_ADAPTER_ADDRESSES_LH._fields_ = [
        ("Length", ctypes.c_ulong),
        ("IfIndex", ctypes.c_ulong),
        ("Next", ctypes.POINTER(IP_ADAPTER_ADDRESSES_LH)),
        ("AdapterName", ctypes.c_char_p),
        ("FirstUnicastAddress", ctypes.POINTER(IP_ADAPTER_UNICAST_ADDRESS_LH)),
        ("FirstAnycastAddress", ctypes.c_void_p),
        ("FirstMulticastAddress", ctypes.c_void_p),
        ("FirstDnsServerAddress", ctypes.c_void_p),
        ("DnsSuffix", ctypes.c_wchar_p),
        ("Description", ctypes.c_wchar_p),
        ("FriendlyName", ctypes.c_wchar_p),
        ("PhysicalAddress", ctypes.c_ubyte * 8),
        ("PhysicalAddressLength", ctypes.c_ulong),
        ("Flags", ctypes.c_ulong),
        ("Mtu", ctypes.c_ulong),
        ("IfType", ctypes.c_ulong),
        ("OperStatus", ctypes.c_int),
        ("Ipv6IfIndex", ctypes.c_ulong),
        ("ZoneIndices", ctypes.c_ulong * 16),
        ("FirstPrefix", ctypes.c_void_p),
        ("TransmitLinkSpeed", ctypes.c_uint64),
        ("ReceiveLinkSpeed", ctypes.c_uint64),
        ("FirstWinsServerAddress", ctypes.c_void_p),
        ("FirstGatewayAddress", ctypes.POINTER(IP_ADAPTER_GATEWAY_ADDRESS_LH)),
    ]

    iphlpapi = ctypes.windll.iphlpapi  # type: ignore[attr-defined]
    get_adapters = iphlpapi.GetAdaptersAddresses
    get_adapters.argtypes = [
        ctypes.c_ulong,
        ctypes.c_ulong,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_ulong),
    ]
    get_adapters.restype = ctypes.c_ulong

    flags = (
        _GAA_FLAG_SKIP_ANYCAST
        | _GAA_FLAG_SKIP_MULTICAST
        | _GAA_FLAG_SKIP_DNS_SERVER
        | _GAA_FLAG_INCLUDE_GATEWAYS
    )
    buf_len = ctypes.c_ulong(32768)
    buf = ctypes.create_string_buffer(buf_len.value)
    ret = get_adapters(_AF_INET, flags, None, buf, ctypes.byref(buf_len))
    if ret == _ERROR_BUFFER_OVERFLOW:
        buf = ctypes.create_string_buffer(buf_len.value)
        ret = get_adapters(_AF_INET, flags, None, buf, ctypes.byref(buf_len))
    if ret != 0:
        return []

    results: list[dict[str, Any]] = []
    ptr = ctypes.cast(buf, ctypes.POINTER(IP_ADAPTER_ADDRESSES_LH))
    while ptr:
        adapter = ptr.contents
        if adapter.OperStatus == _IF_OPER_STATUS_UP and adapter.IfType != _IF_TYPE_SOFTWARE_LOOPBACK:
            name = (adapter.FriendlyName or "").strip() or "Network Adapter"
            description = (adapter.Description or "").strip()
            has_gateway = bool(adapter.FirstGatewayAddress)
            kind, is_virtual = _classify_adapter(name, description, int(adapter.IfType))

            uni = adapter.FirstUnicastAddress
            while uni:
                sock_ptr = uni.contents.Address.lpSockaddr
                if sock_ptr:
                    sa = ctypes.cast(sock_ptr, ctypes.POINTER(SOCKADDR_IN)).contents
                    if sa.sin_family == _AF_INET:
                        ip_str = ".".join(str(b) for b in sa.sin_addr)
                        if _is_valid_lan_ipv4(ip_str) is not None:
                            results.append(
                                {
                                    "ip": ip_str,
                                    "name": name,
                                    "description": description,
                                    "kind": kind,
                                    "is_virtual": is_virtual,
                                    "has_gateway": has_gateway,
                                }
                            )
                uni = uni.contents.Next
        ptr = adapter.Next
    return results


def _enumerate_posix_adapters() -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    # Linux: ip -4 -j addr show up
    try:
        proc = subprocess.run(
            ["ip", "-4", "-j", "addr", "show", "up"],
            capture_output=True,
            text=True,
            timeout=2.5,
            check=True,
            **subprocess_kwargs(),
        )
        data = json.loads(proc.stdout)
        if isinstance(data, list):
            for iface in data:
                name = str(iface.get("ifname") or "").strip()
                if not name or name == "lo":
                    continue
                kind, is_virtual = _classify_adapter(name, "")
                for info in iface.get("addr_info") or []:
                    if info.get("family") != "inet":
                        continue
                    ip_str = str(info.get("local") or "")
                    if _is_valid_lan_ipv4(ip_str) is not None:
                        results.append(
                            {
                                "ip": ip_str,
                                "name": name,
                                "description": name,
                                "kind": kind,
                                "is_virtual": is_virtual,
                                "has_gateway": False,
                            }
                        )
            if results:
                return results
    except Exception:
        pass

    # macOS / BSD fallback: ifconfig
    try:
        proc = subprocess.run(
            ["ifconfig"],
            capture_output=True,
            text=True,
            timeout=2.5,
            check=True,
            **subprocess_kwargs(),
        )
        current_name = ""
        current_up = False
        for line in proc.stdout.splitlines():
            if line and not line[0].isspace():
                current_name = line.split(":", 1)[0].strip()
                current_up = "UP" in line and "LOOPBACK" not in line
                continue
            if not current_up or not current_name:
                continue
            match = re.search(r"\binet\s+(\d+\.\d+\.\d+\.\d+)\b", line)
            if match:
                ip_str = match.group(1)
                if _is_valid_lan_ipv4(ip_str) is not None:
                    kind, is_virtual = _classify_adapter(current_name, "")
                    results.append(
                        {
                            "ip": ip_str,
                            "name": current_name,
                            "description": current_name,
                            "kind": kind,
                            "is_virtual": is_virtual,
                            "has_gateway": False,
                        }
                    )
    except Exception:
        pass

    return results


def score_and_sort_interfaces(
    raw_interfaces: list[dict[str, Any]],
    primary_route_ip: Optional[str] = None,
) -> dict[str, Any]:
    """Deduplicate, score, and rank candidate LAN IPv4 interfaces deterministically."""
    by_ip: dict[str, dict[str, Any]] = {}
    for item in raw_interfaces:
        ip_str = str(item.get("ip") or "").strip()
        addr = _is_valid_lan_ipv4(ip_str)
        if addr is None:
            continue
        name = str(item.get("name") or "Network Adapter").strip() or "Network Adapter"
        description = str(item.get("description") or "").strip()
        kind = str(item.get("kind") or "").strip().lower()
        inferred_kind, inferred_virtual = _classify_adapter(name, description)
        if kind not in ("wifi", "ethernet", "other"):
            kind = inferred_kind
        is_virtual = bool(item.get("is_virtual")) or inferred_virtual or _is_cgnat(addr)
        has_gateway = bool(item.get("has_gateway"))

        score = 0
        if not is_virtual:
            score += 100
        else:
            score -= 80
        if has_gateway:
            score += 35
        if primary_route_ip and ip_str == primary_route_ip:
            score += 45 if not is_virtual else 10
        if addr.is_private and not _is_cgnat(addr):
            score += 25
            if ip_str.startswith("192.168."):
                score += 8
            elif ip_str.startswith("10."):
                score += 5
            else:
                score += 3
        if kind == "wifi":
            score += 12
        elif kind == "ethernet":
            score += 10

        entry = {
            "ip": ip_str,
            "name": name,
            "description": description or name,
            "kind": kind,
            "is_virtual": is_virtual,
            "has_gateway": has_gateway,
            "_score": score,
        }
        prev = by_ip.get(ip_str)
        if prev is None or entry["_score"] > prev["_score"]:
            by_ip[ip_str] = entry

    if primary_route_ip and primary_route_ip not in by_ip and _is_valid_lan_ipv4(primary_route_ip):
        addr = ipaddress.IPv4Address(primary_route_ip)
        by_ip[primary_route_ip] = {
            "ip": primary_route_ip,
            "name": "Local Network",
            "description": "Primary outbound IPv4 interface",
            "kind": "other",
            "is_virtual": _is_cgnat(addr),
            "has_gateway": True,
            "_score": 50 if not _is_cgnat(addr) else -20,
        }

    ranked = sorted(
        by_ip.values(),
        key=lambda e: (-e["_score"], e["is_virtual"], e["name"].casefold(), e["ip"]),
    )

    interfaces: list[dict[str, Any]] = []
    for idx, entry in enumerate(ranked):
        interfaces.append(
            {
                "ip": entry["ip"],
                "name": entry["name"],
                "description": entry["description"],
                "kind": entry["kind"],
                "is_virtual": entry["is_virtual"],
                "recommended": idx == 0,
            }
        )

    recommended_ip = interfaces[0]["ip"] if interfaces else None
    return {
        "interfaces": interfaces,
        "recommended_ip": recommended_ip,
    }


def discover_lan_interfaces() -> dict[str, Any]:
    """Detect all active candidate LAN IPv4 adapters and recommend the best non-virtual one."""
    primary_ip = probe_default_route_ip()
    raw: list[dict[str, Any]] = []
    try:
        if sys.platform == "win32":
            raw = _enumerate_windows_adapters()
        else:
            raw = _enumerate_posix_adapters()
    except Exception as exc:
        logger.debug("[PartyRemote] Adapter enumeration failed: %s", exc)
        raw = []
    return score_and_sort_interfaces(raw, primary_route_ip=primary_ip)
