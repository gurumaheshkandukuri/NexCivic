import { 
  collection, 
  doc, 
  setDoc, 
  getDocs, 
  query, 
  where, 
  serverTimestamp, 
  writeBatch
} from "firebase/firestore";
import { db, OperationType, handleFirestoreError } from "../firebase-init";
import { ImportBatch, SurveyResponse, UserProfile } from "../types";
import { ROLES } from "../constants/roles";

function isAuthorizedHQ(user?: UserProfile): boolean {
  return !!user && (
    user.role === ROLES.MUNICIPALITY_HQ ||
    (user.role as string) === "MunicipalityHQ" ||
    (user.role as string) === "MunicipalityMgr"
  );
}

// ==========================================
// IMPORT BATCH OPERATIONS
// ==========================================
export async function createImportBatch(batchData: Partial<ImportBatch>, user?: UserProfile): Promise<string | undefined> {
  const path = "import_batches";
  try {
    if (user && !isAuthorizedHQ(user)) {
      throw new Error("Unauthorized: Only Municipality HQ can create import batches.");
    }
    const dRef = doc(collection(db, "import_batches"));
    await setDoc(dRef, {
      ...batchData,
      id: dRef.id,
      state: user?.assignedState || (batchData as any).state || null,
      createdByUID: user?.uid || null,
      createdAt: serverTimestamp()
    });
    return dRef.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    return undefined;
  }
}

export async function getImportBatches(user?: UserProfile): Promise<ImportBatch[]> {
  const path = "import_batches";
  try {
    if (user && !isAuthorizedHQ(user)) {
      return [];
    }
    const q = user?.assignedState
      ? query(collection(db, "import_batches"), where("state", "==", user.assignedState))
      : collection(db, "import_batches");
    const snap = await getDocs(q);
    return snap.docs.map(d => d.data() as ImportBatch);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
    return [];
  }
}

export async function deleteImportBatchCascade(batchId: string, type: 'issues' | 'survey', user?: UserProfile): Promise<void> {
  if (batchId === undefined) return;
  try {
    if (user && !isAuthorizedHQ(user)) {
      throw new Error("Unauthorized: Only Municipality HQ can delete import batches.");
    }

    const batch = writeBatch(db);

    if (type === "issues") {
      const q = user?.assignedState
        ? query(collection(db, "issues"), where("importBatch", "==", batchId), where("state", "==", user.assignedState))
        : query(collection(db, "issues"), where("importBatch", "==", batchId));
      const snap = await getDocs(q);
      snap.docs.forEach((d) => {
        batch.delete(doc(db, "issues", d.id));
      });
    } else {
      const q = query(collection(db, "survey_responses"), where("importBatch", "==", batchId));
      const snap = await getDocs(q);
      snap.docs.forEach((d) => {
        batch.delete(doc(db, "survey_responses", d.id));
      });
    }

    batch.delete(doc(db, "import_batches", batchId));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `import_batches/${batchId}`);
  }
}

// ==========================================
// SURVEY RESPONSES OPERATIONS
// ==========================================
export async function getSurveyResponses(): Promise<SurveyResponse[]> {
  const path = "survey_responses";
  try {
    const snap = await getDocs(collection(db, "survey_responses"));
    return snap.docs.map(d => d.data() as SurveyResponse);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
    return [];
  }
}

export async function addSurveyResponsesBatch(responses: Partial<SurveyResponse>[]): Promise<void> {
  const path = "survey_responses";
  try {
    const batch = writeBatch(db);
    responses.forEach((resp) => {
      const dRef = doc(collection(db, "survey_responses"));
      batch.set(dRef, {
        id: dRef.id,
        ...resp,
        importedAt: serverTimestamp()
      });
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function checkAndSeedDatabase(): Promise<void> {
  // This is a placeholder function to allow the build to proceed.
  // The actual seeding logic is not critical for the application to run.
}
