/**
 * Notifications on a real HappyView v3: listNotifications copies what the
 * fake provisioner holds into the customer's preferences space, as the
 * customer, and markNotificationsRead keeps the read state there.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { provisioner } from "./fakes";
import { sessionHeaders } from "./session";
import { HAPPYVIEW_URL, stack, type Account, type Stack } from "./setup";
import { ok } from "./xrpc";

const actor = (name: string) => `at.happyproto.actor.${name}`;
const TYPE = "at.happyproto.preferences";

let s: Stack;

function headers(who: Account): Record<string, string> {
  return {
    ...sessionHeaders(who.did),
    "x-client-key": s.client.key,
    "x-client-secret": s.client.secret,
    "content-type": "application/json",
  };
}

async function preferenceSpaces(who: Account): Promise<string[]> {
  const url = new URL("/xrpc/com.atproto.space.listSpaces", HAPPYVIEW_URL);
  url.searchParams.set("spaceType", TYPE);
  const res = await fetch(url, { headers: headers(who) });
  if (!res.ok) throw new Error(`listSpaces answered ${res.status}`);
  return ((await res.json()).spaces as { uri: string }[]).map((space) => space.uri);
}

const key = () => ({ idempotencyKey: crypto.randomUUID() });

const notification = (id: string, at: string) => ({
  id,
  kind: "trial_capped",
  title: `${id} is stopped`,
  body: "Its data is kept.",
  project: { id: "00000000-0000-0000-0000-000000000001", slug: id },
  link: `/projects/${id}/billing`,
  created_at: at,
});

beforeAll(async () => {
  s = await stack();
  await provisioner.reset();
  for (const uri of await preferenceSpaces(s.accounts.customer)) {
    await fetch(`${HAPPYVIEW_URL}/xrpc/com.atproto.space.deleteSpace`, {
      method: "POST",
      headers: headers(s.accounts.customer),
      body: JSON.stringify({ space: uri }),
    });
  }
}, 180_000);

describe("notifications", () => {
  test("before sign-in has made a space, they are read from the provisioner as they are", async () => {
    await provisioner.state({
      notifications: { [s.accounts.customer.did]: [notification("o-1", "2026-12-16T10:00:00.000Z")] },
    });
    const listed = await ok(actor("listNotifications"), "customer");
    expect(listed.unreadCount).toBe(1);
    expect(listed.notifications.map((n: any) => [n.id, n.read])).toEqual([["o-1", false]]);
  });

  test("once there is a space, a read copies them into it, newest first", async () => {
    await ok(actor("syncAccount"), "customer", { input: key() });
    await provisioner.state({
      notifications: {
        [s.accounts.customer.did]: [
          notification("o-1", "2026-12-16T10:00:00.000Z"),
          notification("o-2", "2026-12-16T11:00:00.000Z"),
        ],
      },
    });
    const listed = await ok(actor("listNotifications"), "customer");
    expect(listed.notifications.map((n: any) => n.id)).toEqual(["o-2", "o-1"]);
    expect(listed.notifications[0]).toEqual({
      id: "o-2",
      kind: "trial_capped",
      title: "o-2 is stopped",
      body: "Its data is kept.",
      project: { id: "00000000-0000-0000-0000-000000000001", slug: "o-2" },
      link: "/projects/o-2/billing",
      createdAt: "2026-12-16T11:00:00.000Z",
      read: false,
    });
    const requests = await provisioner.requests();
    const marked = requests.filter((r) => r.path === "/v1/account/notifications/delivered");
    expect(marked.map((r) => r.body.ids)).toEqual([["o-1", "o-2"]]);

    // The provisioner has none left to give, and the space still has both.
    const again = await ok(actor("listNotifications"), "customer");
    expect(again.notifications.map((n: any) => n.id)).toEqual(["o-2", "o-1"]);
    expect(again.unreadCount).toBe(2);
  });

  test("one is marked read, then all", async () => {
    expect(await ok(actor("markNotificationsRead"), "customer", { input: { ids: ["o-1"], ...key() } })).toEqual({
      unreadCount: 1,
    });
    const unread = await ok(actor("listNotifications"), "customer", { params: { unreadOnly: "true" } });
    expect(unread.notifications.map((n: any) => n.id)).toEqual(["o-2"]);
    expect(await ok(actor("markNotificationsRead"), "customer", { input: { all: true, ...key() } })).toEqual({
      unreadCount: 0,
    });
    expect((await ok(actor("listNotifications"), "customer")).unreadCount).toBe(0);
  });

  test("a member who is neither customer nor staff reads and marks their own, and only their own", async () => {
    await provisioner.reset();
    await provisioner.state({
      notifications: {
        [s.accounts.outsider.did]: [notification("o-member", "2026-12-16T10:00:00.000Z")],
        [s.accounts.customer.did]: [notification("o-customer", "2026-12-16T11:00:00.000Z")],
      },
    });
    const listed = await ok(actor("listNotifications"), "outsider");
    expect(listed.notifications.map((n: any) => n.id)).toEqual(["o-member"]);
    expect(await ok(actor("markNotificationsRead"), "outsider", { input: { all: true, ...key() } })).toEqual({ unreadCount: 0 });
    const actors = new Set((await provisioner.requests()).map((r) => r.headers["x-actor-did"]));
    expect(actors).toEqual(new Set([s.accounts.outsider.did]));
  });

  test("with nothing at the provisioner, a member gets an empty list", async () => {
    await provisioner.reset();
    const listed = await ok(actor("listNotifications"), "outsider");
    expect(listed).toEqual({ notifications: [], unreadCount: 0 });
  });

  test("staff read their own", async () => {
    await provisioner.reset();
    await provisioner.state({
      notifications: { [s.accounts.staff.did]: [notification("o-staff", "2026-12-16T10:00:00.000Z")] },
    });
    const listed = await ok(actor("listNotifications"), "staff");
    expect(listed.notifications.map((n: any) => n.id)).toEqual(["o-staff"]);
  });
});
