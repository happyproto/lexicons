/**
 * group.discover, group.listInvites and group.acceptInvite on a real
 * HappyView. The stack's accounts sign in with no session on their PDS to
 * lend a script, so nothing reads or writes a group here; that's covered in
 * scripts/groups.test.ts.
 */
import { beforeEach, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { provisioner } from "./fakes";
import { stack } from "./setup";
import { fails, ok } from "./xrpc";

const DISCOVER = "at.happyproto.group.discover";
const LIST_INVITES = "at.happyproto.group.listInvites";
const ACCEPT_INVITE = "at.happyproto.group.acceptInvite";
const GROUP = "did:plc:integrationgroup";
const KEY = "4f0c2e3a-1b2c-4d5e-8f90-123456789abc";
const installed = (await readFile(new URL("./plugins.txt", import.meta.url), "utf8"))
  .split("\n")
  .some((line) => line.startsWith("happyview-groups|"));

beforeAll(async () => {
  await stack();
}, 180_000);

beforeEach(() => provisioner.reset());

describe("group.discover", () => {
  test("needs a signed-in customer", async () => {
    await fails(DISCOVER, null, "AuthRequired");
    await fails(DISCOVER, "outsider", "Forbidden");
  });

  test("lists nothing it can't read, and never asks the provisioner", async () => {
    await fails(DISCOVER, "customer", installed ? "DiscoveryFailed" : "GroupsUnavailable");
    expect(await provisioner.requests()).toEqual([]);
  });
});

describe("group.listInvites", () => {
  test("needs a signed-in customer", async () => {
    await fails(LIST_INVITES, null, "AuthRequired");
    await fails(LIST_INVITES, "outsider", "Forbidden");
  });

  test("lists a membership waiting on a confirmation, without an inbox to read", async () => {
    await provisioner.script("GET", "/v1/groups", 200, {
      groups: [{ did: GROUP, handle: "acme.example", name: "Acme", status: "connected", confirmed: false }],
    });
    const out = await ok(LIST_INVITES, "customer");
    expect(out.invites).toEqual([
      { kind: "confirm", group: GROUP, handle: "acme.example", displayName: "Acme", status: "connected" },
    ]);
  });
});

describe("group.acceptInvite", () => {
  test("needs a signed-in customer and a well-formed request", async () => {
    await fails(ACCEPT_INVITE, null, "AuthRequired", { input: { group: GROUP, idempotencyKey: KEY } });
    await fails(ACCEPT_INVITE, "outsider", "Forbidden", { input: { group: GROUP, idempotencyKey: KEY } });
    await fails(ACCEPT_INVITE, "customer", "InvalidRequest", { input: { group: GROUP } });
  });

  test("can't confirm without a session to write with", async () => {
    await fails(ACCEPT_INVITE, "customer", installed ? "ConfirmFailed" : "GroupsUnavailable", {
      input: { group: GROUP, idempotencyKey: KEY },
    });
    expect(await provisioner.requests()).toEqual([]);
  });
});
