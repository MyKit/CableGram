/** Addresses that users type for webhooks must not lead into the network this server stands in. */
import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';

const INSIDE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) INSIDE.addSubnet(net, bits, 'ipv4');
// IPv4 addresses written as IPv6 (::ffff:10.0.0.1) are compared with the rules above by Node itself.
for (const [net, bits] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) INSIDE.addSubnet(net, bits, 'ipv6');

type Found = { address: string; family: number }[];
/** Looks the name up and refuses it if any of its addresses is private. */
export const publicHostsOnly = (find: (host: string) => Promise<Found> = (host) => lookup(host, { all: true })) => async (host: string) => {
  if ((await find(host)).some((a) => INSIDE.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4'))) throw new Error('this address leads into a private network');
};
