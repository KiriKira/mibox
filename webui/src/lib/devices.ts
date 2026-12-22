import type { DeviceRecord } from '../api';

export interface Device extends DeviceRecord {
  /** The address that stands for the device: under IPv6 it has several, sharing one MAC. */
  primary: string;
}

/** By address. The core lists a device's IPv4 lease first, so that becomes the primary. */
export function indexDevices(list: DeviceRecord[]): Map<string, Device> {
  const primary = new Map<string, string>();
  for (const d of list) if (d.mac && !primary.has(d.mac)) primary.set(d.mac, d.ip);
  return new Map(list.map((d) => [d.ip, { ...d, primary: primary.get(d.mac) ?? d.ip }]));
}

/** What to search the connections for to see everything one device does. */
export function deviceQuery(names: ReadonlyMap<string, Device>, ip: string): string {
  const device = names.get(ip);
  if (!device?.mac) return ip;
  for (const d of names.values()) if (d.mac === device.mac && d.ip !== ip) return device.mac;
  return ip;
}
