/**
 * at.happyproto.store.listCollections on a real HappyView: anyone may call
 * it, signed in or not, and it asks the provisioner's public route with the
 * token and no actor. scripts/storeCollections.test.ts covers the shapes.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { provisioner } from "./fakes";
import { call, ok } from "./xrpc";

const NSID = "at.happyproto.store.listCollections";
const PATH = "/v1/public/collections";
const BODY = {
  hour: "2026-12-30T10:00:00Z",
  total_records: 400000,
  min_records: 10000,
  collections: [{ nsid: "app.bsky.graph.follow", records: 50000, trend: [{ day: "2026-12-29", records: 49000 }] }],
};

beforeEach(async () => {
  await provisioner.reset();
});

describe("store.listCollections", () => {
  test("answers a signed-out caller, asking with no actor", async () => {
    await provisioner.script("GET", PATH, 200, BODY);
    expect(await ok(NSID, null)).toEqual({
      hour: "2026-12-30T10:00:00Z",
      totalRecords: 400000,
      minRecords: 10000,
      collections: [{ nsid: "app.bsky.graph.follow", records: 50000, trend: [{ day: "2026-12-29", records: 49000 }] }],
    });
    const [req] = await provisioner.requests();
    expect(req.path).toBe(PATH);
    expect(req.headers["x-actor-did"]).toBeUndefined();
  });

  test("answers a signed-in caller the same way", async () => {
    await provisioner.script("GET", PATH, 200, BODY);
    expect((await ok(NSID, "customer")).totalRecords).toBe(400000);
    const [req] = await provisioner.requests();
    expect(req.headers["x-actor-did"]).toBeUndefined();
  });

  test("a provisioner failure is Upstream", async () => {
    await provisioner.script("GET", PATH, 500, { error: "Internal", message: "boom" });
    const reply = await call(NSID, null);
    expect(reply.body.error).toBe("Upstream");
    expect(reply.text).not.toContain("boom");
  });
});
