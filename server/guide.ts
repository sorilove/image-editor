import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

const labels = ['로컬호스트', '테일스케일', '이더넷', '기타'] as const;
type Address = { label: (typeof labels)[number]; url: string };
type Interfaces = Record<string, { address: string; internal: boolean }[] | undefined>;

function priority(name: string, ip: string) {
  if (/tailscale/i.test(name) || ip.startsWith('fd7a:115c:a1e0:')) return 1;
  if (/^(?:eth\d|en(?:\d|[opxs]\w)|이더넷|ethernet)/i.test(name)) return 2;
  // On macOS the Tailscale interface can be named utunN. Do not label every CGNAT address as Tailscale.
  if (/^utun\d+$/i.test(name) && /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return 1;
  return 3;
}

export function apiAddresses(port: number, interfaces: Interfaces = networkInterfaces()): Address[] {
  const candidates = new Map<string, number>([['127.0.0.1', 0]]);
  for (const [name, items] of Object.entries(interfaces)) {
    for (const { address, internal } of items ?? []) {
      const ip = address.toLowerCase();
      if (internal || ip.includes('%') || !isIP(ip)) continue;
      if (/^(?:0\.|127\.|169\.254\.|22[4-9]\.|23\d\.|24\d\.|25[0-5]\.)/.test(ip)) continue;
      if (/^(?:::|fe[89ab]|ff)/.test(ip)) continue;
      candidates.set(ip, Math.min(candidates.get(ip) ?? 3, priority(name, ip)));
    }
  }
  return [...candidates]
    .sort(([a, i], [b, j]) => i - j || isIP(a) - isIP(b) || a.localeCompare(b, 'en', { numeric: true }))
    .map(([ip, group]) => ({
      label: labels[group],
      url: 'http://' + (isIP(ip) === 6 ? '[' + ip + ']' : ip) + ':' + port + '/v1',
    }));
}

// Only the dashboard gets this host-specific document. It never contains the bearer secret.
export function agentGuide(source: string, instance: string, addresses: Address[]) {
  const lines = [
    '서버 식별값 (`X-Atelier-Instance`)은 `' + instance + '`이다.',
    '',
    '| 순서 | 연결 | API 기본 주소 |',
    '|---|---|---|',
    ...addresses.map(({ label, url }, i) => '| ' + (i + 1) + ' | ' + label + ' | `' + url + '` |'),
    '',
    '로컬호스트 외에는 이 PC에서 감지한 주소 후보이다. 원격 연결이 따로 설정된 경우에만 사용할 수 있다.',
  ];
  const markdown = source
    .replaceAll('http://127.0.0.1:3738/v1', addresses[0].url)
    .replace('<!-- atelier-addresses -->', lines.join('\n'));
  return { addresses, markdown };
}
