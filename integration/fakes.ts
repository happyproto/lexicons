/** Test-side handles on the two fakes' control routes. */
import { CLICKHOUSE_URL, PROVISIONER_URL } from "./setup";

async function post(url: string, body?: unknown): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error(`${url} answered ${res.status}: ${await res.text()}`);
}

export type ProvisionerRequest = {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: any;
};

/** An acceptance of the beta terms in force, as the dashboard sends it. */
export const TERMS = {
  termsVersion: "beta-2026-11",
  textVersion: "v1",
  text: "I agree to the Beta Terms and understand beta data may be lost and backups are best-effort.",
};

export const provisioner = {
  reset: () => post(`${PROVISIONER_URL}/__reset`),
  /** Seed tenants, operations, plans, hosts, staff DIDs and the instance limit. */
  state: (state: {
    tenants?: any[];
    operations?: any[];
    plans?: any[];
    hosts?: any[];
    staff?: string[];
    instanceLimit?: number;
    entitlementMode?: "invite" | "staff";
    /** DID -> `{plan, queued_at, notified_at}`: the capacity queue. */
    capacityWaits?: Record<string, any>;
    invites?: any[];
    /** CUSTOM_DOMAINS_ENABLED; off unless set. */
    customDomains?: boolean;
    domainLimit?: number;
    /** Domain rows: the API's Domain shape plus tenant_id (and removed: true). */
    domains?: any[];
    /** GET /v1/autoscale's answer; PATCH changes paused on it. */
    autoscale?: any;
    /** Host requests as GET /v1/host-requests/:id answers them, events included. */
    hostRequests?: any[];
    /** GET /v1/tenants/:id/logs's page, by tenant id. */
    logs?: Record<string, any>;
    /** DID -> `{email, email_confirmed}`, as accounts holds them. */
    accountEmails?: Record<string, any>;
    /** Tenant id -> GET /v1/admin/tenants's `usage` for it. */
    tenantUsage?: Record<string, any>;
    /** Tenant id -> `{stage, rotated_at?, sealing?, blocked_by?}`. */
    encryptionKeys?: Record<string, any>;
    /** The previous terms and when they stop counting (TERMS_PREVIOUS_*). */
    termsPrevious?: { version: string; until: string } | null;
    /** DID -> when its account last accepted, as the provisioner writes it, or a malformed value. */
    accountTermsAt?: Record<string, unknown>;
    /** DID -> a raw `terms_upcoming` reply, to test malformed ones. */
    termsUpcomingRaw?: Record<string, unknown>;
    /** DID -> GET /v1/account's `billing`. */
    billing?: Record<string, any>;
    /** Whether every trial slot without a card is taken. */
    trialPoolFull?: boolean;
    /** DIDs that used a notice's one-click unsubscribe. */
    maintenanceUnsubscribed?: string[];
    /** DID -> its notifications as the provisioner words them, until marked copied. */
    notifications?: Record<string, any[]>;
  }) => post(`${PROVISIONER_URL}/__state`, state),
  /** The next `method path` request gets this reply, once. */
  script: (method: string, path: string, status: number, body: unknown) =>
    post(`${PROVISIONER_URL}/__script`, { method, path, status, body }),
  /** The next `method path` request gets no reply at all, once. */
  drop: (method: string, path: string) =>
    post(`${PROVISIONER_URL}/__script`, { method, path, status: 500, body: null, drop: true }),
  /**
   * The states the next operation a mutating route creates moves through,
   * one per read of it, holding at the last. `{ http, error? }` fails that
   * read with that status and code instead. Unscripted, it succeeds at once.
   */
  progress: (
    states: (
      | { status: string; step?: string; error_code?: string; error_message?: string }
      | { http: number; error?: string }
    )[],
  ) => post(`${PROVISIONER_URL}/__progress`, states),
  /** The contact-email links sent, oldest first: `{did, email, token, used}`. */
  async links(): Promise<{ did: string; email: string; token: string; used: boolean }[]> {
    return (await fetch(`${PROVISIONER_URL}/__links`)).json() as Promise<any>;
  },
  async requests(): Promise<ProvisionerRequest[]> {
    return (await fetch(`${PROVISIONER_URL}/__requests`)).json() as Promise<ProvisionerRequest[]>;
  },
};

export const clickhouse = {
  reset: () => post(`${CLICKHOUSE_URL}/__reset`),
  /** Any SQL containing `match` is answered with `data`. */
  rows: (match: string, data: unknown[]) => post(`${CLICKHOUSE_URL}/__rows`, { match, data }),
  async queries(): Promise<{ sql: string; params: Record<string, string> }[]> {
    return (await fetch(`${CLICKHOUSE_URL}/__queries`)).json() as Promise<any>;
  },
};
