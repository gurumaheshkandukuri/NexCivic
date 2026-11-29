import fs from "node:fs";
import path from "node:path";
import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
  RulesTestEnvironment
} from "@firebase/rules-unit-testing";

const rulesPath = path.resolve(process.cwd(), "firestore.rules");
const firestoreRules = fs.readFileSync(rulesPath, "utf8");

let testEnv: RulesTestEnvironment;

function citizenProfile(uid: string, overrides: Record<string, unknown> = {}) {
  return {
    uid,
    name: `Citizen ${uid}`,
    email: `${uid}@example.com`,
    role: "CITIZEN",
    assignedState: null,
    assignedDistrict: null,
    assignedULBs: [],
    xp: 0,
    badges: [],
    isActive: true,
    ...overrides
  };
}

function issueDoc(overrides: Record<string, unknown> = {}) {
  return {
    complaintId: "NC-2026-TS-HYD-001",
    title: "Broken Water Main",
    description: "Water main leaking heavily near main intersection.",
    category: "Water Leakage",
    priority: "High",
    status: "Submitted",
    state: "Telangana",
    district: "Hyderabad",
    ulb: "HYDERABAD (GHMC)",
    reportedByUID: "citA",
    reportedByName: "Citizen A",
    isPublic: true,
    communitySupportCount: 0,
    ...overrides
  };
}

describe("Firestore Security Rules", () => {
  beforeAll(async () => {
    testEnv = await initializeTestEnvironment({
      projectId: "demo-nexcivic-firestore-rules",
      firestore: { rules: firestoreRules }
    });
  });

  afterAll(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
  });

  it("1. Blocks Citizen privilege escalation on create/update while permitting safe Citizen signup with AP/TS home jurisdiction", async () => {
    const citA = testEnv.authenticatedContext("citA").firestore();
    const citHome = testEnv.authenticatedContext("citHome").firestore();

    await assertFails(citA.doc("users/citA").set(citizenProfile("citA", { role: "MUNICIPALITY_HQ" })));
    await assertFails(citA.doc("users/citA").set(citizenProfile("citA", { role: "FIELD_INSPECTOR" })));
    await assertFails(citA.doc("users/citA").set(citizenProfile("citA", { assignedState: "Maharashtra" })));
    await assertFails(
      citA.doc("users/citA").set(
        citizenProfile("citA", {
          assignedState: "Telangana",
          assignedULBs: ["HYDERABAD (GHMC)", "EXTRA_ULB"]
        })
      )
    );
    await assertFails(citA.doc("users/citA").set(citizenProfile("citA", { xp: 100 })));

    await assertSucceeds(citA.doc("users/citA").set(citizenProfile("citA")));
    await assertSucceeds(
      citHome.doc("users/citHome").set(
        citizenProfile("citHome", {
          assignedState: "Telangana",
          assignedDistrict: "Hyderabad",
          assignedULBs: ["HYDERABAD (GHMC)"]
        })
      )
    );

    await assertFails(citA.doc("users/citA").update({ role: "MUNICIPALITY_HQ" }));
    await assertFails(citA.doc("users/citA").update({ assignedState: "Andhra Pradesh" }));
    await assertFails(citA.doc("users/citA").update({ assignedDistrict: "Hyderabad" }));
    await assertFails(citA.doc("users/citA").update({ xp: 500 }));
    await assertFails(citA.doc("users/citA").update({ badges: ["ADMIN"] }));

    await assertSucceeds(
      citA.doc("users/citA").update({
        name: "Updated Citizen A",
        notificationPreferences: { pushEnabled: true }
      })
    );
  });

  it("2. Enforces strict AP HQ vs TS HQ state isolation across issues and user profiles", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc("users/apHq").set({
        uid: "apHq",
        role: "MUNICIPALITY_HQ",
        assignedState: "Andhra Pradesh",
        assignedDistrict: null,
        isActive: true
      });
      await db.doc("users/tsHq").set({
        uid: "tsHq",
        role: "MUNICIPALITY_HQ",
        assignedState: "Telangana",
        assignedDistrict: null,
        isActive: true
      });
      await db.doc("users/apCit").set(citizenProfile("apCit", { assignedState: "Andhra Pradesh" }));
      await db.doc("users/tsCit").set(citizenProfile("tsCit", { assignedState: "Telangana" }));

      await db.doc("issues/apPrivate").set(
        issueDoc({
          state: "Andhra Pradesh",
          district: "Krishna",
          ulb: "VIJAYAWADA MUNICIPAL CORPORATION",
          reportedByUID: "apCit",
          isPublic: false
        })
      );
      await db.doc("issues/tsPrivate").set(
        issueDoc({
          state: "Telangana",
          district: "Hyderabad",
          ulb: "HYDERABAD (GHMC)",
          reportedByUID: "tsCit",
          isPublic: false
        })
      );
    });

    const apHqDb = testEnv.authenticatedContext("apHq").firestore();
    const tsHqDb = testEnv.authenticatedContext("tsHq").firestore();

    await assertFails(apHqDb.doc("issues/tsPrivate").get());
    await assertFails(apHqDb.doc("issues/tsPrivate").update({ status: "Resolved" }));
    await assertFails(apHqDb.doc("issues/tsPrivate").delete());
    await assertFails(apHqDb.doc("users/tsCit").get());

    await assertFails(tsHqDb.doc("issues/apPrivate").get());
    await assertFails(tsHqDb.doc("issues/apPrivate").update({ status: "Resolved" }));
    await assertFails(tsHqDb.doc("issues/apPrivate").delete());
    await assertFails(tsHqDb.doc("users/apCit").get());

    await assertSucceeds(apHqDb.doc("issues/apPrivate").get());
    await assertSucceeds(apHqDb.doc("issues/apPrivate").update({ status: "In Progress" }));
  });

  it("3. Enforces Field Inspector district isolation", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc("users/hydInsp").set({
        uid: "hydInsp",
        role: "FIELD_INSPECTOR",
        assignedState: "Telangana",
        assignedDistrict: "Hyderabad",
        isActive: true
      });
      await db.doc("issues/hydIssue").set(
        issueDoc({ state: "Telangana", district: "Hyderabad", isPublic: false })
      );
      await db.doc("issues/nagarkurnoolPrivate").set(
        issueDoc({ state: "Telangana", district: "Nagarkurnool", isPublic: false })
      );
      await db.doc("issues/vizagPrivate").set(
        issueDoc({ state: "Andhra Pradesh", district: "Visakhapatnam", isPublic: false })
      );
    });

    const hydInspDb = testEnv.authenticatedContext("hydInsp").firestore();

    await assertSucceeds(hydInspDb.doc("issues/hydIssue").get());
    await assertSucceeds(
      hydInspDb.doc("issues/hydIssue").update({ status: "Inspection Started" })
    );

    await assertFails(hydInspDb.doc("issues/nagarkurnoolPrivate").get());
    await assertFails(hydInspDb.doc("issues/vizagPrivate").get());
    await assertFails(
      hydInspDb.doc("issues/nagarkurnoolPrivate").update({ status: "Inspection Started" })
    );
    await assertFails(
      hydInspDb.doc("issues/vizagPrivate").update({ status: "Inspection Started" })
    );
  });

  it("4. Enforces Citizen issue field whitelist and PII / directory access rules", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc("users/citA").set(citizenProfile("citA"));
      await db.doc("users/citB").set(citizenProfile("citB"));
      await db.doc("inspector_directory/Telangana_Hyderabad").set({
        uid: "hydInsp",
        name: "Hyderabad Inspector",
        state: "Telangana",
        district: "Hyderabad"
      });
      await db.doc("issues/issue1").set(issueDoc({ reportedByUID: "citA" }));
    });

    const citADb = testEnv.authenticatedContext("citA").firestore();

    await assertFails(citADb.doc("issues/issue1").update({ status: "Resolved" }));
    await assertFails(citADb.doc("issues/issue1").update({ priority: "Critical" }));
    await assertFails(citADb.doc("issues/issue1").update({ assignedInspectorUID: "citA" }));
    await assertFails(citADb.doc("issues/issue1").update({ communitySupportCount: 99 }));

    await assertSucceeds(
      citADb.doc("issues/issue1").update({
        rating: 5,
        ratingFeedback: "Resolved quickly",
        comments: [{ userUID: "citA", message: "Thank you" }]
      })
    );

    await assertFails(citADb.doc("users/citB").get());
    await assertSucceeds(citADb.doc("inspector_directory/Telangana_Hyderabad").get());
    await assertFails(
      citADb.doc("inspector_directory/Telangana_Hyderabad").set({
        uid: "citA",
        name: "Spoof",
        state: "Telangana",
        district: "Hyderabad"
      })
    );
  });

  it("5. Enforces atomic idempotent upvotes (+1 only, no duplicate votes)", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc("users/citA").set(citizenProfile("citA"));
      await db.doc("users/citB").set(citizenProfile("citB"));
      await db.doc("issues/pubIssue").set(
        issueDoc({ reportedByUID: "citA", isPublic: true, communitySupportCount: 0 })
      );
    });

    const citBDb = testEnv.authenticatedContext("citB").firestore();

    const validBatch = citBDb.batch();
    validBatch.set(citBDb.doc("issue_supports/pubIssue_citB"), {
      issueId: "pubIssue",
      userId: "citB"
    });
    validBatch.update(citBDb.doc("issues/pubIssue"), {
      communitySupportCount: 1,
      lastUpdatedBy: "citB"
    });
    await assertSucceeds(validBatch.commit());

    await assertFails(
      citBDb.doc("issue_supports/pubIssue_citB").set({
        issueId: "pubIssue",
        userId: "citB"
      })
    );

    await assertFails(
      citBDb.doc("issues/pubIssue").update({
        communitySupportCount: 6,
        lastUpdatedBy: "citB"
      })
    );
  });

  it("6. Protects system counters (monotonic +1) and audit_logs (append-only)", async () => {
    const citADb = testEnv.authenticatedContext("citA").firestore();

    await assertSucceeds(citADb.doc("counters/TS_HYD").set({ currentSequence: 1 }));
    await assertSucceeds(citADb.doc("counters/TS_HYD").update({ currentSequence: 2 }));
    await assertFails(citADb.doc("counters/TS_HYD").update({ currentSequence: 1 }));
    await assertFails(citADb.doc("counters/TS_HYD").delete());

    await assertSucceeds(
      citADb.doc("audit_logs/log1").set({ userUID: "citA", action: "REPORT_CREATED" })
    );
    await assertFails(
      citADb.doc("audit_logs/logSpoof").set({ userUID: "otherUser", action: "SPOOF" })
    );
    await assertFails(citADb.doc("audit_logs/log1").update({ action: "TAMPERED" }));
    await assertFails(citADb.doc("audit_logs/log1").delete());
  });
});
