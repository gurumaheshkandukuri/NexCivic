import { 
  collection, 
  doc, 
  setDoc, 
  getDoc, 
  getDocs, 
  updateDoc, 
  query, 
  where, 
  orderBy, 
  limit, 
  onSnapshot, 
  serverTimestamp, 
  addDoc
} from "firebase/firestore";
import { db, OperationType, handleFirestoreError } from "../firebase-init";
import { UserProfile, ActivityLog } from "../types";
import { ROLES } from "../constants/roles";

export async function getUserProfile(userId: string): Promise<UserProfile | null> {
  const path = `users/${userId}`;
  try {
    const snap = await getDoc(doc(db, "users", userId));
    return snap.exists() ? (snap.data() as UserProfile) : null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
    return null;
  }
}

const ALLOWED_CITIZEN_STATES = new Set(["Andhra Pradesh", "Telangana"]);

export async function createUserProfile(userId: string, data: Partial<UserProfile>): Promise<void> {
  // Always provision public self-registrations strictly as Citizen with locked privileges and validated AP/TS home jurisdiction
  const safeState =
    typeof data.assignedState === "string" && ALLOWED_CITIZEN_STATES.has(data.assignedState.trim())
      ? data.assignedState.trim()
      : null;
  const safeDistrict =
    typeof data.assignedDistrict === "string" && data.assignedDistrict.trim().length > 0
      ? data.assignedDistrict.trim()
      : null;
  const safeULBs = Array.isArray(data.assignedULBs)
    ? data.assignedULBs
        .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
        .map((u) => u.trim())
        .slice(0, 1)
    : [];

  const payload: UserProfile = {
    uid: userId,
    name: (data.name || "").trim() || "Anonymous User",
    email: (data.email || "").trim(),
    phone: (data.phone || "").trim(),
    role: ROLES.CITIZEN,
    assignedState: safeState,
    assignedDistrict: safeDistrict,
    assignedULBs: safeULBs,
    xp: 0,
    badges: [],
    createdAt: serverTimestamp(),
    lastLogin: serverTimestamp(),
    isActive: true,
    avatar: data.avatar || null,
  };

  const path = `users/${userId}`;
  try {
    await setDoc(doc(db, "users", userId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function updateUserProfile(userId: string, updates: Partial<UserProfile>): Promise<void> {
  const path = `users/${userId}`;
  try {
    // Strip privileged authorization & gamification fields from client profile updates
    const safeUpdates: Record<string, any> = {};
    const allowedFields = ["name", "phone", "avatar", "lastLogin", "notificationPreferences"];
    for (const key of allowedFields) {
      if ((updates as any)[key] !== undefined) {
        safeUpdates[key] = (updates as any)[key];
      }
    }
    if (Object.keys(safeUpdates).length === 0) return;

    await updateDoc(doc(db, "users", userId), safeUpdates);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export interface InspectorDirectoryEntry {
  id: string;
  uid: string;
  name: string;
  state: string;
  district: string;
}

/**
 * Queries non-PII inspector routing entries from /inspector_directory, optionally filtered by state.
 */
export async function getInspectorDirectory(state?: string | null): Promise<InspectorDirectoryEntry[]> {
  const path = "inspector_directory";
  try {
    const q = state
      ? query(collection(db, "inspector_directory"), where("state", "==", state))
      : query(collection(db, "inspector_directory"));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<InspectorDirectoryEntry, "id">),
    }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
    return [];
  }
}

export async function getAllUsers(): Promise<UserProfile[]> {
  const path = "users";
  try {
    const snap = await getDocs(collection(db, "users"));
    return snap.docs.map(d => d.data() as UserProfile);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
    return [];
  }
}

export function subscribeLeaderboard(callback: (users: UserProfile[]) => void) {
  const path = "users";
  try {
    const q = query(
      collection(db, "users"),
      where("role", "==", ROLES.CITIZEN),
      orderBy("xp", "desc"),
      limit(10)
    );
    return onSnapshot(q, (snap) => {
      callback(snap.docs.map(d => d.data() as UserProfile));
    }, (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
    return () => {};
  }
}

export async function createActivityLog(type: string, data: any, userId: string): Promise<void> {
  const path = "activity_log";
  try {
    await addDoc(collection(db, "activity_log"), {
      type,
      data,
      userId,
      timestamp: serverTimestamp()
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export function subscribeActivityLogs(callback: (logs: ActivityLog[]) => void) {
  const path = "activity_log";
  try {
    const q = query(collection(db, "activity_log"), orderBy("timestamp", "desc"), limit(50));
    return onSnapshot(q, (snap) => {
      callback(snap.docs.map(d => ({ id: d.id, ...d.data() } as ActivityLog)));
    }, (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
    return () => {};
  }
}
