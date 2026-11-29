import fs from "node:fs";
import path from "node:path";
import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
  RulesTestEnvironment
} from "@firebase/rules-unit-testing";

const storageRules = fs.readFileSync(path.resolve(process.cwd(), "storage.rules"), "utf8");
const firestoreRules = fs.readFileSync(path.resolve(process.cwd(), "firestore.rules"), "utf8");

let testEnv: RulesTestEnvironment;

describe("Firebase Storage Security Rules", () => {
  beforeAll(async () => {
    testEnv = await initializeTestEnvironment({
      projectId: "demo-nexcivic-storage-rules",
      firestore: { rules: firestoreRules },
      storage: { rules: storageRules }
    });
  });

  afterAll(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  beforeEach(async () => {
    await testEnv.clearStorage();
    await testEnv.clearFirestore();

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await db.doc("users/citA").set({
        uid: "citA",
        role: "CITIZEN",
        assignedState: null,
        assignedDistrict: null,
        isActive: true
      });
      await db.doc("users/citB").set({
        uid: "citB",
        role: "CITIZEN",
        assignedState: null,
        assignedDistrict: null,
        isActive: true
      });
      await db.doc("issues/issue1").set({
        reportedByUID: "citA",
        state: "Telangana",
        district: "Hyderabad",
        isPublic: true
      });
    });
  });

  it("allows valid <5MB image/jpeg create and blocks overwrite, oversized >5MB, SVG uploads, and non-contributors", async () => {
    const citAStorage = testEnv.authenticatedContext("citA").storage();
    const citBStorage = testEnv.authenticatedContext("citB").storage();

    const smallJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const oversizedPayload = new Uint8Array(5 * 1024 * 1024 + 1024);
    const svgPayload = new TextEncoder().encode('<svg onload="alert(1)"></svg>');

    const photoRef = citAStorage.ref("issues/issue1/photo.jpg");
    await assertSucceeds(photoRef.put(smallJpeg, { contentType: "image/jpeg" }).then(() => undefined));

    // Overwriting existing file must be denied (resource == null rule)
    await assertFails(photoRef.put(smallJpeg, { contentType: "image/jpeg" }).then(() => undefined));

    // Exceeding 5MB limit must be denied
    await assertFails(
      citAStorage.ref("issues/issue1/huge.jpg").put(oversizedPayload, { contentType: "image/jpeg" }).then(() => undefined)
    );

    // Non-raster image/svg+xml must be denied
    await assertFails(
      citAStorage.ref("issues/issue1/xss.svg").put(svgPayload, { contentType: "image/svg+xml" }).then(() => undefined)
    );

    // Unrelated citizen cannot upload to issue1
    await assertFails(
      citBStorage.ref("issues/issue1/intruder.jpg").put(smallJpeg, { contentType: "image/jpeg" }).then(() => undefined)
    );
  });
});
