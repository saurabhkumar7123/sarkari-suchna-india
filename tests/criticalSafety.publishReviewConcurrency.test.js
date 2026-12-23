"use strict";

/**
 * Manual Publish and Review Center decisions on the same draft, run concurrently against an
 * in-memory model of InnoDB row locks: a locking read waits for the current holder and then sees
 * the latest committed row, writes on a transaction connection stay invisible until COMMIT, a write
 * without a connection commits at once (autocommit), and a wait cycle fails with ER_LOCK_DEADLOCK.
 *
 * Every interleaving must end with exactly one side winning: either the decision is refused
 * (the draft is published) or the publish is refused (the decision is recorded) — never both.
 * The real generatePage controller and the real recruitmentReview.service are exercised.
 */

const { loadManualPublish, unloadManualPublish, plainDraft, BODY_TEXT } = require("./helpers/manualPublishHarness");

const REVIEW_REPO = "../server/repositories/recruitmentReview.repository";
const DRAFT_REPO = "../server/repositories/generatorDraft.repository";
const SCHEMA_GUARD = "../server/lib/enterprise/base/schemaGuard";
const AUDIT_REPO = "../server/repositories/enterprise/auditEnterprise.repository";
const LOCAL_MOCKS = [REVIEW_REPO, DRAFT_REPO, SCHEMA_GUARD, AUDIT_REPO];

const clone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));

function createLockModel() {
  const holders = new Map();
  const queues = new Map();
  const waitingFor = new Map();
  const acquired = [];

  function cycleFrom(owner, key) {
    const seen = new Set();
    let cur = holders.get(key);
    while (cur && !seen.has(cur)) {
      if (cur === owner) return true;
      seen.add(cur);
      const k = waitingFor.get(cur);
      cur = k ? holders.get(k) : null;
    }
    return false;
  }

  async function acquire(owner, key) {
    const holder = holders.get(key);
    if (holder === owner) return;
    if (holder) {
      if (cycleFrom(owner, key)) throw Object.assign(new Error("Deadlock found when trying to get lock"), { code: "ER_LOCK_DEADLOCK" });
      waitingFor.set(owner, key);
      await new Promise((resolve) => {
        if (!queues.has(key)) queues.set(key, []);
        queues.get(key).push({ owner, resolve });
      });
      waitingFor.delete(owner);
    } else {
      holders.set(key, owner);
    }
    owner.locks.push(key);
    acquired.push({ tag: owner.tag, key });
  }

  function releaseAll(owner) {
    for (const key of owner.locks.splice(0)) {
      const queue = queues.get(key);
      const next = queue && queue.shift();
      if (next) {
        holders.set(key, next.owner);
        next.resolve();
      } else {
        holders.delete(key);
      }
    }
  }

  return { acquire, releaseAll, waitingFor, holders, acquired };
}

function gate() {
  let open;
  const opened = new Promise((r) => (open = r));
  let reached;
  const arrived = new Promise((r) => (reached = r));
  return { open, opened, reached, arrived };
}

async function until(cond, label) {
  for (let i = 0; i < 500; i += 1) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

describe("Manual Publish vs. concurrent Review Center decisions (row-lock model)", () => {
  let h;
  let locks;
  let store;
  let reviewRepo;
  let reviewService;
  let connQueue;
  let hooks;

  function makeConn(tag, base = {}) {
    const conn = Object.assign(base, { tag, locks: [], staged: [] });
    conn.beginTransaction = jest.fn(async () => {});
    conn.commit = jest.fn(async () => {
      for (const write of conn.staged.splice(0)) write();
      locks.releaseAll(conn);
    });
    conn.rollback = jest.fn(async () => {
      conn.staged.length = 0;
      locks.releaseAll(conn);
    });
    conn.release = jest.fn();
    if (!conn.query) conn.query = jest.fn(async () => [[]]);
    return conn;
  }

  function write(conn, apply) {
    if (conn) conn.staged.push(apply);
    else apply();
  }

  beforeEach(() => {
    locks = createLockModel();
    hooks = {};
    store = {
      drafts: new Map([[77, plainDraft({ payload: { title: "Manual", data: BODY_TEXT, updateId: 5 } })]]),
      reviews: new Map([
        // A monitoring item (update_id) must be Approved before Manual Publish; Reject / Freeze stay possible.
        [90, { id: 90, update_id: 5, status: "approved", decision: "approve", notes: null, processor_output: { draftId: 77 }, payload: {} }],
        [91, { id: 91, update_id: 5, status: "needs_matching", decision: "none", notes: null, processor_output: {}, payload: {} }]
      ])
    };
    reviewRepo = {
      tableExists: jest.fn(async () => true),
      findById: jest.fn(async (id) => clone(store.reviews.get(Number(id)))),
      findByIdForUpdate: jest.fn(async (conn, id) => {
        await locks.acquire(conn, `review:${id}`);
        return clone(store.reviews.get(Number(id)));
      }),
      findByDraftId: jest.fn(async (draftId) =>
        [...store.reviews.values()].filter((r) => Number(r.processor_output && r.processor_output.draftId) === Number(draftId)).map(clone)
      ),
      findRejectedWithDraftPayload: jest.fn(async () =>
        [...store.reviews.values()]
          .filter((r) => r.status === "rejected")
          .map((r) => {
            const draft = store.drafts.get(Number(r.processor_output && r.processor_output.draftId));
            return { ...clone(r), draft_payload: draft ? clone(draft.payload) : null };
          })
      ),
      updateDecision: jest.fn(async (id, patch, conn) => {
        if (hooks.beforeReviewWrite) await hooks.beforeReviewWrite();
        const row = store.reviews.get(Number(id));
        write(conn, () => Object.assign(row, { decision: patch.decision, status: patch.status, notes: patch.notes }));
        return { ...clone(row), ...patch };
      }),
      updateProcessorOutput: jest.fn(async (id, processorOutput, opts = {}) => {
        if (hooks.beforeReviewWrite) await hooks.beforeReviewWrite();
        const row = store.reviews.get(Number(id));
        write(opts.conn, () => Object.assign(row, { processor_output: processorOutput }, opts.status !== undefined ? { status: opts.status } : {}));
        return { ...clone(row), processor_output: processorOutput };
      }),
      markPublished: jest.fn(async () => null)
    };
    jest.doMock(REVIEW_REPO, () => reviewRepo);
    jest.doMock(DRAFT_REPO, () => ({
      tableExists: jest.fn(async () => true),
      findByIdForUpdate: jest.fn(async (conn, id) => {
        await locks.acquire(conn, `draft:${id}`);
        return clone(store.drafts.get(Number(id)));
      })
    }));
    jest.doMock(SCHEMA_GUARD, () => ({ tableExists: jest.fn(async () => true) }));
    jest.doMock(AUDIT_REPO, () => ({ recordEvent: jest.fn(async () => ({})) }));

    h = loadManualPublish();
    jest.dontMock("../server/services/recruitmentReview.service");
    makeConn("publish", h.conn);
    connQueue = [];
    h.db.getConnection.mockImplementation(async () => {
      const next = connQueue.shift();
      if (!next) throw new Error("unexpected getConnection");
      return next;
    });
    h.drafts.getDraftById.mockImplementation(async (id) => clone(store.drafts.get(Number(id))));
    h.drafts.lockDraftForUpdate.mockImplementation(async (conn, id) => {
      await locks.acquire(conn, `draft:${id}`);
      return clone(store.drafts.get(Number(id)));
    });
    h.drafts.markDraftPublishedInTransaction.mockImplementation(async (conn, id) => {
      write(conn, () => Object.assign(store.drafts.get(Number(id)), { status: "published" }));
      return true;
    });
    reviewService = require("../server/services/recruitmentReview.service");
  });

  afterEach(() => {
    for (const p of LOCAL_MOCKS) jest.dontMock(p);
  });
  afterAll(() => unloadManualPublish());

  /** Start a publish and hold it inside its transaction (after the locked review re-check). */
  async function publishHeldInsideTransaction() {
    const pause = gate();
    h.pipeline.buildJobHtml.mockImplementationOnce(async ({ text }) => {
      pause.reached();
      await pause.opened;
      return `<html>${text}</html>`;
    });
    connQueue.push(h.conn);
    const result = h.publish({ generatorDraftId: 77 });
    await pause.arrived;
    expect(h.conn.locks).toContain("draft:77");
    return { result, release: pause.open };
  }

  const DECISIONS = {
    reject: () => reviewService.updateReviewDecision(90, { decision: "reject", notes: "Wrong recruitment" }),
    freeze: () => reviewService.freezeReviewItem(90),
    needs_matching: () =>
      reviewService.linkReviewItemDraft(91, {
        updateId: 5,
        draftId: 77,
        releaseDraftMissingHold: false,
        audit: { actor: "system:production_runtime.review_draft_link", automation: true, workflow: "test" }
      })
  };

  describe("the publish holds the draft lock first; the decision arrives mid-publish", () => {
    test.each(Object.keys(DECISIONS))("%s waits for the publish, then is refused; the publish commits", async (kind) => {
      const pub = await publishHeldInsideTransaction();
      const decisionConn = makeConn(`decision:${kind}`);
      connQueue.push(decisionConn);
      const decision = DECISIONS[kind]().then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e })
      );

      await until(() => locks.waitingFor.get(decisionConn) === "draft:77" || decisionConn.commit.mock.calls.length > 0, "decision to block or finish");
      expect(locks.waitingFor.get(decisionConn)).toBe("draft:77");
      expect(store.reviews.get(90).status).toBe("approved");

      pub.release();
      const res = await pub.result;
      const outcome = await decision;

      expect(res.statusCode).toBe(200);
      expect(h.conn.commit).toHaveBeenCalledTimes(1);
      expect(store.drafts.get(77).status).toBe("published");
      expect(outcome.ok).toBe(false);
      expect(outcome.e).toMatchObject({ statusCode: 409 });
      expect(outcome.e.code).toBe(kind === "needs_matching" ? "draft_not_linkable" : "review_already_published");
      expect(decisionConn.commit).not.toHaveBeenCalled();
      expect(store.reviews.get(90).status).toBe("approved");
      expect(store.reviews.get(91).processor_output.draftId).toBeUndefined();
    });
  });

  describe("the decision holds its locks first; the publish arrives mid-decision", () => {
    test.each([
      ["reject", "review_item_rejected"],
      ["freeze", "review_item_frozen"],
      ["needs_matching", "review_item_needs_matching"]
    ])("%s commits first; the waiting publish re-checks under the lock and is refused (%s)", async (kind, code) => {
      const pause = gate();
      hooks.beforeReviewWrite = async () => {
        hooks.beforeReviewWrite = null;
        pause.reached();
        await pause.opened;
      };
      const decisionConn = makeConn(`decision:${kind}`);
      connQueue.push(decisionConn);
      const decision = DECISIONS[kind]();
      await pause.arrived;
      expect(decisionConn.locks).toContain("draft:77");

      connQueue.push(h.conn);
      const published = h.publish({ generatorDraftId: 77 });
      await until(() => locks.waitingFor.get(h.conn) === "draft:77", "publish to wait for the draft lock");

      pause.open();
      await expect(decision).resolves.toBeTruthy();
      const res = await published;

      expect(res.statusCode).toBe(409);
      expect(res.body.code).toBe(code);
      expect(h.conn.rollback).toHaveBeenCalled();
      h.expectNoSideEffects();
      expect(store.drafts.get(77).status).toBe("draft");
    });
  });

  test("lock order is draft → review for every decision (the Manual Publish order), so no wait cycle forms", async () => {
    const pub = await publishHeldInsideTransaction();
    const conns = ["reject", "freeze"].map((k) => makeConn(`decision:${k}`));
    connQueue.push(...conns);
    const outcomes = [DECISIONS.reject(), DECISIONS.freeze()].map((p) => p.then(() => "ok", (e) => e.code));
    await until(() => conns.every((c) => locks.waitingFor.get(c) === "draft:77"), "both decisions to queue on the draft");
    pub.release();
    expect((await pub.result).statusCode).toBe(200);
    expect(await Promise.all(outcomes)).toEqual(["review_already_published", "review_already_published"]);
    for (const tag of ["decision:reject", "decision:freeze"]) {
      const keys = locks.acquired.filter((a) => a.tag === tag).map((a) => a.key);
      expect(keys).toEqual(["draft:77", "review:90"]);
    }
    expect(locks.holders.size).toBe(0);
  });

  test("two decisions on one item serialize: the second sees the first one's committed state", async () => {
    connQueue.push(makeConn("decision:a"), makeConn("decision:b"));
    const settled = await Promise.allSettled([DECISIONS.freeze(), DECISIONS.reject()]);
    const won = settled.filter((s) => s.status === "fulfilled");
    const lost = settled.filter((s) => s.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0].reason).toMatchObject({ statusCode: 409 });
    expect(store.reviews.get(90).status).toBe(won[0].value.status);
  });

  test("a lock wait timeout refuses the decision (409 review_decision_busy) and rolls back", async () => {
    reviewRepo.findByIdForUpdate.mockImplementationOnce(async () => {
      throw Object.assign(new Error("Lock wait timeout exceeded"), { code: "ER_LOCK_WAIT_TIMEOUT" });
    });
    const conn = makeConn("decision:reject");
    connQueue.push(conn);
    await expect(DECISIONS.reject()).rejects.toMatchObject({ statusCode: 409, code: "review_decision_busy" });
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
    expect(conn.release).toHaveBeenCalled();
    expect(store.reviews.get(90).status).toBe("approved");
  });

  test("the review item was relinked to another draft after the unlocked read → 409 review_state_stale", async () => {
    reviewRepo.findByIdForUpdate.mockImplementationOnce(async (conn, id) => {
      await locks.acquire(conn, `review:${id}`);
      return { ...clone(store.reviews.get(90)), processor_output: { draftId: 78 } };
    });
    const conn = makeConn("decision:reject");
    connQueue.push(conn);
    await expect(DECISIONS.reject()).rejects.toMatchObject({ statusCode: 409, code: "review_state_stale" });
    expect(conn.rollback).toHaveBeenCalled();
    expect(store.reviews.get(90).status).toBe("approved");
  });

  test("a monitoring item that is still pending refuses Manual Publish (review_item_not_approved), nothing written", async () => {
    store.reviews.get(90).status = "pending";
    connQueue.push(h.conn);
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("review_item_not_approved");
    expect(res.body.reviewIds).toEqual([90]);
    h.expectNoSideEffects();
    expect(store.drafts.get(77).status).toBe("draft");
  });

  test("an item without a linked draft locks only its own row", async () => {
    store.reviews.get(90).processor_output = {};
    const conn = makeConn("decision:reject");
    connQueue.push(conn);
    await expect(DECISIONS.reject()).resolves.toMatchObject({ status: "rejected" });
    expect(locks.acquired.filter((a) => a.tag === "decision:reject").map((a) => a.key)).toEqual(["review:90"]);
    expect(store.reviews.get(90).status).toBe("rejected");
  });
});
