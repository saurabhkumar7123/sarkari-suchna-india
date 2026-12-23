"use strict";

/**
 * IP classification for monitoring SSRF protection.
 * Blocks loopback, private, link-local, CGNAT, multicast, documentation and reserved ranges
 * for IPv4, IPv6, and IPv4-mapped IPv6.
 */

const net = require("net");

function parseIpv4(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function ipv4ToInt(parts) {
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function inCidr4(parts, base, bits) {
  const ip = ipv4ToInt(parts);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  const netBase = ipv4ToInt(parseIpv4(base));
  return (ip & mask) === (netBase & mask);
}

function isBlockedIpv4(ip) {
  const parts = parseIpv4(ip);
  if (!parts) return true;
  if (inCidr4(parts, "0.0.0.0", 8)) return true;
  if (inCidr4(parts, "10.0.0.0", 8)) return true;
  if (inCidr4(parts, "100.64.0.0", 10)) return true;
  if (inCidr4(parts, "127.0.0.0", 8)) return true;
  if (inCidr4(parts, "169.254.0.0", 16)) return true;
  if (inCidr4(parts, "172.16.0.0", 12)) return true;
  if (inCidr4(parts, "192.0.0.0", 24)) return true;
  if (inCidr4(parts, "192.0.2.0", 24)) return true;
  if (inCidr4(parts, "192.168.0.0", 16)) return true;
  if (inCidr4(parts, "198.18.0.0", 15)) return true;
  if (inCidr4(parts, "198.51.100.0", 24)) return true;
  if (inCidr4(parts, "203.0.113.0", 24)) return true;
  if (inCidr4(parts, "224.0.0.0", 4)) return true;
  if (inCidr4(parts, "240.0.0.0", 4)) return true;
  return false;
}

function expandIpv6(ip) {
  let raw = String(ip || "").toLowerCase().trim();
  if (!raw) return null;
  if (raw.startsWith("[") && raw.endsWith("]")) raw = raw.slice(1, -1);
  const zone = raw.indexOf("%");
  if (zone !== -1) raw = raw.slice(0, zone);

  const mapped = raw.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return { mapped: mapped[1] };

  if (raw.includes(".")) {
    const lastColon = raw.lastIndexOf(":");
    const v4 = raw.slice(lastColon + 1);
    if (parseIpv4(v4) && raw.toLowerCase().startsWith("::ffff:")) {
      return { mapped: v4 };
    }
  }

  const halves = raw.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (head.some((h) => !/^[0-9a-f]{1,4}$/.test(h)) || tail.some((h) => !/^[0-9a-f]{1,4}$/.test(h))) {
    return null;
  }
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 && head.length !== 8) return null;
  if (halves.length === 2 && fill < 0) return null;
  const groups = halves.length === 1 ? head : [...head, ...Array(fill).fill("0"), ...tail];
  if (groups.length !== 8) return null;
  return { groups: groups.map((g) => parseInt(g, 16)) };
}

function isBlockedIpv6(ip) {
  const parsed = expandIpv6(ip);
  if (!parsed) return true;
  if (parsed.mapped) return isBlockedIpv4(parsed.mapped);
  const g = parsed.groups;
  if (g.every((n) => n === 0)) return true;
  if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true;
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  if (g[0] === 0x2001 && g[1] === 0x0000) return true;
  if (g[0] === 0x2002) return true;
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const v4 = `${(g[6] >> 8) & 255}.${g[6] & 255}.${(g[7] >> 8) & 255}.${g[7] & 255}`;
    return isBlockedIpv4(v4);
  }
  return false;
}

function isBlockedIpAddress(ip) {
  const value = String(ip || "").trim();
  const version = net.isIP(value);
  if (version === 4) return isBlockedIpv4(value);
  if (version === 6) return isBlockedIpv6(value);
  const expanded = expandIpv6(value);
  if (expanded) return isBlockedIpv6(value);
  return true;
}

function mappedIpv4FromHostname(hostname) {
  const host = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const dotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  return null;
}

module.exports = {
  isBlockedIpv4,
  isBlockedIpv6,
  isBlockedIpAddress,
  mappedIpv4FromHostname
};
