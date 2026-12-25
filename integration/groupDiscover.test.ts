/**
 * at.happyproto.group.discover on a real HappyView. The stack's accounts sign
 * in with no session on their PDS to lend a query, so only the refusals are
 * reachable here; the listing itself is covered in scripts/groups.test.ts.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { provisioner } from "./fakes";
import { stack } from "./setup";
import { fails } from "./xrpc";

const DISCOVER = "at.happyproto.group.discover";
const installed = (await readFile(new URL("./plugins.txt", import.meta.url), "utf8"))
  .split("\n")
  .some((line) => line.startsWith("happyview-groups|"));

beforeAll(async () => {
  await stack();
  await provisioner.reset();
}, 180_000);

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
