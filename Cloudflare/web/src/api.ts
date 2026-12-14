/** Expired = past its expiry date, so mail is already refused; the daily job then marks it Removed. */
export type AliasStatus = 'Active' | 'Expired' | 'Removed';

export interface Alias {
  address: string;
  domain: string;
  note?: string;
  /** Sent as X-Anonymail-Tag on forwarded mail, for the user's own mail rules. */
  tag?: string;
  status: AliasStatus;
  createdAt: string;
  expiresAt?: string;
  removedAt?: string;
  removedReason?: 'user' | 'expiry' | 'admin';
  receivedCount: number;
  rejectedCount: number;
  lastReceivedAt?: string;
  lastSenderDomain?: string;
}

export interface Destination { email: string; verified: boolean; verifiedAt?: string }

export interface Me {
  email: string;
  destination?: Destination;
  settings: {
    aliasDomains: string[];
    creationEnabled: boolean;
    allowCustomLocalPart: boolean;
    allowedDestinationDomains: string[];
    maxActiveAliasesPerUser: number;
    maxCreationsPerUserPerDay: number;
    maxAliasLifetimeDays: number;
  };
  quotas: { active: number; today: number };
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/**
 * Same-origin calls: Cloudflare Access protects the whole hostname, so the browser's Access
 * cookie authenticates every request and the page never handles a token.
 */
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'error', data.message ?? `Request failed (${res.status})`);
  return data as T;
}

export const api = {
  me: () => call<Me>('GET', '/me'),
  /** No email: the address the user signed in with. */
  setDestination: (email?: string) => call<{ destination: Destination }>('PUT', '/destination', email ? { email } : {}).then((r) => r.destination),
  list: () => call<{ aliases: Alias[] }>('GET', '/aliases').then((r) => r.aliases),
  suggest: (domain: string) =>
    call<{ localPart: string; domain: string; address: string }>('GET', `/aliases/suggestion?domain=${encodeURIComponent(domain)}`),
  /** expiresAt: ISO 8601 instant with offset; omit for "never". */
  create: (req: { domain: string; localPart?: string; note?: string; expiresAt?: string; tag?: string }) =>
    call<{ alias: Alias }>('POST', '/aliases', req).then((r) => r.alias),
  /** Changes only the fields sent. note and tag: '' clears them. expiresAt: null for "never" (or the maximum lifetime). */
  update: (address: string, changes: { note?: string; expiresAt?: string | null; tag?: string }) =>
    call<{ alias: Alias }>('PATCH', `/aliases/${encodeURIComponent(address)}`, changes).then((r) => r.alias),
  remove: (address: string) => call<{ alias: Alias }>('DELETE', `/aliases/${encodeURIComponent(address)}`).then((r) => r.alias),
};
