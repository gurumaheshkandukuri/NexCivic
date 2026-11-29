import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { OFFICIAL_ACCOUNTS } from "../src/config/officialAccounts";
import { locationData } from "../src/constants/locations";
import { ROLES } from "../src/constants/roles";

dotenv.config();

function getSeedPassword(): string {
  const password = process.env.OFFICIAL_SEED_PASSWORD;
  if (!password) {
    throw new Error(
      "Missing required environment variable OFFICIAL_SEED_PASSWORD. Set it before running scripts/seedOfficialAccounts.ts."
    );
  }
  return password;
}

function loadServiceAccount(): Record<string, any> {
  const credPath =
    process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    path.resolve(process.cwd(), "serviceAccountKey.json");

  if (!fs.existsSync(credPath)) {
    throw new Error(
      `Missing service account JSON at '${credPath}'. Set GOOGLE_APPLICATION_CREDENTIALS or provide serviceAccountKey.json locally.`
    );
  }
  return JSON.parse(fs.readFileSync(credPath, "utf8"));
}

async function seed() {
  const seedPassword = getSeedPassword();
  const serviceAccount = loadServiceAccount();

  if (getApps().length === 0) {
    initializeApp({
      credential: cert(serviceAccount),
    });
  }

  const adminAuth = getAuth();
  const adminDb = getFirestore();

  console.log("Starting NexCivic official accounts seeding script...");
  let createdCount = 0;
  let updatedCount = 0;

  for (const account of OFFICIAL_ACCOUNTS) {
    let uid = "";
    let isNewUser = false;
    const displayName = account.email.split("@")[0];

    try {
      console.log(`\nProcessing account: ${account.email}`);
      const existingAuth = await adminAuth.getUserByEmail(account.email);
      uid = existingAuth.uid;
      await adminAuth.updateUser(uid, {
        password: seedPassword,
        displayName,
      });
      console.log(`[AUTH] Found existing UID: ${uid}`);
      updatedCount++;
    } catch (err: any) {
      if (err.code === "auth/user-not-found") {
        const createdAuth = await adminAuth.createUser({
          email: account.email,
          password: seedPassword,
          displayName,
        });
        uid = createdAuth.uid;
        isNewUser = true;
        console.log(`[AUTH] Successfully created auth user. UID: ${uid}`);
        createdCount++;
      } else {
        console.error(`[ERROR] Failed to process auth user ${account.email}:`, err);
        continue;
      }
    }

    try {
      // Determine Assigned ULBs dynamically
      let assignedULBs: string[] = [];
      if (account.assignedDistrict && account.assignedState) {
        const stateData = locationData[account.assignedState as keyof typeof locationData];
        if (stateData && stateData[account.assignedDistrict as keyof typeof stateData]) {
          assignedULBs = stateData[account.assignedDistrict as keyof typeof stateData];
        }
      } else if (!account.assignedDistrict && account.assignedState) {
        const stateData = locationData[account.assignedState as keyof typeof locationData];
        if (stateData) {
          Object.values(stateData).forEach((ulbs: any) => {
            assignedULBs.push(...ulbs);
          });
        }
      }

      console.log(`[FIRESTORE] Writing profile document for user: ${account.email} (${account.role})`);

      const userRef = adminDb.collection("users").doc(uid);
      let createdAt: any = FieldValue.serverTimestamp();
      if (!isNewUser) {
        const existingDoc = await userRef.get();
        if (existingDoc.exists && existingDoc.data()?.createdAt) {
          createdAt = existingDoc.data()?.createdAt;
        }
      }

      const userProfile = {
        uid,
        name: displayName,
        email: account.email,
        role: account.role,
        assignedState: account.assignedState,
        assignedDistrict: account.assignedDistrict,
        assignedULBs,
        xp: 0,
        badges: [],
        createdAt,
        lastLogin: null,
        isActive: true,
      };

      await userRef.set(userProfile, { merge: true });
      console.log(`[FIRESTORE] Successfully seeded /users profile for ${account.email}`);

      // Populate non-PII routing directories (no emails or phones stored)
      if (account.role === ROLES.FIELD_INSPECTOR && account.assignedState && account.assignedDistrict) {
        const dirId = `${account.assignedState}_${account.assignedDistrict}`;
        await adminDb.collection("inspector_directory").doc(dirId).set({
          uid,
          name: displayName,
          state: account.assignedState,
          district: account.assignedDistrict,
          updatedAt: FieldValue.serverTimestamp(),
        });
        console.log(`[FIRESTORE] Seeded /inspector_directory/${dirId}`);
      } else if (account.role === ROLES.MUNICIPALITY_HQ && account.assignedState) {
        await adminDb.collection("hq_directory").doc(account.assignedState).set({
          uid,
          name: displayName,
          state: account.assignedState,
          updatedAt: FieldValue.serverTimestamp(),
        });
        console.log(`[FIRESTORE] Seeded /hq_directory/${account.assignedState}`);
      }
    } catch (dbErr) {
      console.error(`[ERROR] Failed to write Firestore records for ${account.email}:`, dbErr);
    }
  }

  console.log("\n=================================");
  console.log("Seeding Complete!");
  console.log(`Accounts Created: ${createdCount}`);
  console.log(`Accounts Updated (Auth Pre-existed): ${updatedCount}`);
  console.log("=================================");
  process.exit(0);
}

seed().catch((err) => {
  console.error("Seeding process crashed:", err);
  process.exit(1);
});
