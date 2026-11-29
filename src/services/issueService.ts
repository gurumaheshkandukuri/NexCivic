import { 
  collection, 
  doc, 
  setDoc, 
  getDoc, 
  updateDoc, 
  query, 
  where, 
  orderBy, 
  onSnapshot, 
  arrayUnion, 
  serverTimestamp, 
  writeBatch,
  runTransaction,
  getDocs,
  limit
} from "firebase/firestore";
import { ref, uploadBytes, uploadBytesResumable, getDownloadURL, uploadString } from "firebase/storage";
import { db, auth, storage, OperationType, handleFirestoreError } from "../firebase-init";
import { Issue, UserProfile, TimelineItem, Comment } from "../types";
import { ROLES } from "../constants/roles";
import { STATUS } from "../constants/status";
import { createNotification, getAdvancedNotificationPayload } from "./notificationService";
import { createActivityLog } from "./userService";
import { issueEvents } from "./issueEvents";
import { sanitizeString, containsDangerousPayload, validateGPS } from "../utils/validation";
import { sanitizeImageSrc } from "../utils/sanitizer";
import { validateImageFile, compressImageIfNeeded } from "../utils/fileValidation";
import { getHaversineDistanceKm } from "./heatmapEngine";
import { computeImageDHash, compareImageHashes } from "./imageSimilarityEngine";

import { stateCodes, districtCodes } from "../constants/locations";

export const MAX_IMAGES_PER_STAGE = 3;
export const MAX_TOTAL_IMAGE_PAYLOAD_BYTES = 750 * 1024; // 750 KB safe headroom under 1 MiB Firestore document cap

export class IssueValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IssueValidationError";
  }
}

function getUtf8ByteLength(val: string): number {
  return new TextEncoder().encode(val).length;
}

function computeImagePayloadBytes(
  imageData?: string | null,
  inspectionImages: string[] = [],
  resolutionImages: string[] = []
): number {
  let total = imageData ? getUtf8ByteLength(imageData) : 0;
  for (const img of inspectionImages) total += getUtf8ByteLength(img);
  for (const img of resolutionImages) total += getUtf8ByteLength(img);
  return total;
}

function sanitizeImageArray(images: string[] | undefined, maxCount: number = MAX_IMAGES_PER_STAGE): string[] {
  if (!images || !Array.isArray(images)) return [];
  if (images.length > maxCount) {
    throw new IssueValidationError(`Maximum ${maxCount} images allowed per stage.`);
  }
  return images.map((raw) => {
    const safe = sanitizeImageSrc(raw);
    if (!safe) {
      throw new IssueValidationError("Invalid or unsafe image format detected.");
    }
    return safe;
  });
}

function sanitizeBoundedText(
  value: string | undefined,
  fieldLabel: string,
  minLen: number,
  maxLen: number
): string {
  const clean = sanitizeString(value || "");
  if (minLen > 0 && clean.length < minLen) {
    throw new IssueValidationError(`${fieldLabel} must be at least ${minLen} characters.`);
  }
  if (clean.length > maxLen) {
    throw new IssueValidationError(`${fieldLabel} cannot exceed ${maxLen} characters.`);
  }
  if (clean && containsDangerousPayload(clean)) {
    throw new IssueValidationError(`${fieldLabel} contains prohibited HTML/script payload.`);
  }
  return clean;
}

export interface DuplicateScanMatch {
  primaryIssueId: string;
  primaryIssueTitle: string;
  duplicateIssueId: string;
  duplicateTitle: string;
  reason: string;
}

function tokenizeText(text: string): Set<string> {
  const words = (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);
  return new Set(words);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  a.forEach((token) => {
    if (b.has(token)) intersection++;
  });
  return intersection / (a.size + b.size - intersection);
}

async function detectDuplicatesLocally(issues: Issue[]): Promise<DuplicateScanMatch[]> {
  const active = issues.filter((i) => !i.isDuplicate && (i.uid || i.complaintId));
  if (active.length < 2) return [];

  const getCreatedMs = (i: Issue) => {
    if (i.createdAt?.seconds) return i.createdAt.seconds * 1000;
    const parsed = i.createdAt ? new Date(i.createdAt).getTime() : Date.now();
    return Number.isNaN(parsed) ? Date.now() : parsed;
  };

  const sorted = [...active].sort((a, b) => getCreatedMs(a) - getCreatedMs(b));
  const hashCache = new Map<string, string | null>();
  const tokenCache = new Map<string, Set<string>>();

  for (const item of sorted.slice(0, 60)) {
    const id = item.uid || item.complaintId;
    tokenCache.set(id, tokenizeText(`${item.title || ""} ${item.description || ""} ${item.landmark || ""}`));
    const safeSrc = sanitizeImageSrc(item.imageData || item.imageUrl);
    if (safeSrc) {
      hashCache.set(id, await computeImageDHash(safeSrc));
    } else {
      hashCache.set(id, null);
    }
  }

  const matches: DuplicateScanMatch[] = [];
  const pairedDuplicates = new Set<string>();
  const subset = sorted.slice(0, 60);

  for (let i = 0; i < subset.length; i++) {
    const primary = subset[i];
    const primaryId = primary.uid || primary.complaintId;
    if (pairedDuplicates.has(primaryId)) continue;

    for (let j = i + 1; j < subset.length; j++) {
      const candidate = subset[j];
      const dupId = candidate.uid || candidate.complaintId;
      if (pairedDuplicates.has(dupId)) continue;

      const sameCategory = (primary.category || "").toLowerCase() === (candidate.category || "").toLowerCase();
      const hasCoords =
        typeof primary.latitude === "number" &&
        typeof primary.longitude === "number" &&
        typeof candidate.latitude === "number" &&
        typeof candidate.longitude === "number";

      const distKm = hasCoords
        ? getHaversineDistanceKm(primary.latitude!, primary.longitude!, candidate.latitude!, candidate.longitude!)
        : Infinity;

      const h1 = hashCache.get(primaryId);
      const h2 = hashCache.get(dupId);
      const hashCmp = h1 && h2 ? compareImageHashes(h1, h2) : null;
      const textSim = jaccardSimilarity(tokenCache.get(primaryId)!, tokenCache.get(dupId)!);

      const isProximityTextMatch = sameCategory && distKm <= 0.25 && textSim >= 0.3;
      const isTightSpatialMatch = sameCategory && distKm <= 0.05;
      const isVisualGeoMatch = Boolean(hashCmp?.isVisualMatch && distKm <= 0.5);

      if (isVisualGeoMatch || isProximityTextMatch || isTightSpatialMatch) {
        const reasons: string[] = [];
        if (hashCmp?.isVisualMatch) reasons.push(`${hashCmp.similarityPercentage}% visual image match (dHash)`);
        if (Number.isFinite(distKm)) reasons.push(`${Math.round(distKm * 1000)}m proximity`);
        if (textSim >= 0.3) reasons.push(`${Math.round(textSim * 100)}% text overlap`);
        if (sameCategory) reasons.push(`same category (${primary.category})`);

        pairedDuplicates.add(dupId);
        matches.push({
          primaryIssueId: primaryId,
          primaryIssueTitle: primary.title || "Primary Issue",
          duplicateIssueId: dupId,
          duplicateTitle: candidate.title || "Duplicate Issue",
          reason: reasons.join(" + ")
        });
      }
    }
  }

  return matches;
}

/**
 * Attempts authenticated Gemini duplicate scan first, automatically falling back
 * to zero-cost local dHash + Haversine + text similarity if Hosting returns HTML or API is unavailable.
 */
export async function scanIssueDuplicatesWithFallback(
  issues: Issue[]
): Promise<{ duplicates: DuplicateScanMatch[]; source: "gemini" | "local" }> {
  if (!issues || issues.length < 2) {
    return { duplicates: [], source: "local" };
  }

  try {
    const idToken = auth.currentUser ? await auth.currentUser.getIdToken() : null;
    if (idToken) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetch("/api/gemini/scan-duplicates", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${idToken}`
          },
          body: JSON.stringify({
            issues: issues.slice(0, 50).map((i) => ({
              id: i.uid || i.complaintId,
              title: i.title,
              description: i.description,
              category: i.category,
              lat: i.latitude,
              lng: i.longitude
            }))
          }),
          signal: controller.signal
        });
        const contentType = res.headers.get("content-type") || "";
        if (res.ok && contentType.includes("application/json")) {
          const data = await res.json();
          if (Array.isArray(data?.duplicates)) {
            return { duplicates: data.duplicates, source: "gemini" };
          }
        }
      } finally {
        clearTimeout(timeout);
      }
    }
  } catch {
    // Expected on Spark Firebase Hosting (static rewrite) or offline: fall through to local engine
  }

  const localMatches = await detectDuplicatesLocally(issues);
  return { duplicates: localMatches, source: "local" };
}

function isHQRole(role?: string | null): boolean {
  return (
    role === ROLES.MUNICIPALITY_HQ ||
    role === "MunicipalityHQ" ||
    role === "MunicipalityMgr"
  );
}

function isInspectorRole(role?: string | null): boolean {
  return role === ROLES.FIELD_INSPECTOR || role === "FieldInspector";
}

function assertInspectorAuthorized(user: UserProfile, issue: Issue): void {
  if (!user || !user.uid || !isInspectorRole(user.role)) {
    throw new Error("Unauthorized: Valid Field Inspector profile required.");
  }
  if (!user.assignedState || user.assignedState !== issue.state) {
    throw new Error("Unauthorized: Issue belongs to a different state jurisdiction.");
  }
  if (issue.assignedInspectorUID !== user.uid && issue.district !== user.assignedDistrict) {
    throw new Error("Unauthorized: You are not assigned to this complaint or district.");
  }
}

async function getHqRecipientUidsForState(state?: string | null): Promise<string[]> {
  if (!state) return [];
  const uids = new Set<string>();
  try {
    const directSnap = await getDoc(doc(db, "hq_directory", state));
    if (directSnap.exists() && directSnap.data()?.uid) {
      uids.add(directSnap.data().uid);
    }
    const q = query(collection(db, "hq_directory"), where("state", "==", state));
    const qSnap = await getDocs(q);
    qSnap.docs.forEach((d) => {
      const uid = d.data()?.uid;
      if (uid) uids.add(uid);
    });
  } catch (err) {
    console.warn("[issueService] HQ directory lookup warning:", err);
  }
  return Array.from(uids);
}

export async function createIssue(issueData: Partial<Issue>): Promise<{ id: string, complaintId: string, assignedInspectorName: string | null } | undefined> {
  const path = "issues";

  // 0. Strict Input & Payload Validation (runs outside network fallback so invalid input throws cleanly)
  const minDescLen = issueData.source === "csv_import" ? 3 : 10;
  const cleanTitle = sanitizeBoundedText(issueData.title, "Title", 3, 120);
  const cleanDescription = sanitizeBoundedText(issueData.description, "Description", minDescLen, 1000);
  const cleanLandmark = sanitizeBoundedText(issueData.landmark, "Landmark", 0, 200);
  const cleanUlb = sanitizeString(issueData.ulb || "").slice(0, 120);
  const cleanArea = sanitizeString(issueData.area || cleanUlb || "").slice(0, 120);

  if (issueData.latitude !== undefined && issueData.longitude !== undefined) {
    if (!validateGPS(Number(issueData.latitude), Number(issueData.longitude))) {
      throw new IssueValidationError("Invalid GPS coordinates provided.");
    }
  }

  const rawImg = (issueData as any).imageData || (issueData as any).imageUrl || "";
  const safeImageData = rawImg ? sanitizeImageSrc(rawImg) : null;
  if (rawImg && !safeImageData) {
    throw new IssueValidationError("Invalid or unsupported image data format.");
  }

  const safeInspectionImgs = sanitizeImageArray(issueData.inspectionImages);
  const safeResolutionImgs = sanitizeImageArray(issueData.resolutionImages);
  if (computeImagePayloadBytes(safeImageData, safeInspectionImgs, safeResolutionImgs) > MAX_TOTAL_IMAGE_PAYLOAD_BYTES) {
    throw new IssueValidationError("Uploaded image payload exceeds 750 KB Firestore limit. Please upload smaller images.");
  }

  try {
    // 1. Auto Assignment Lookup (Must happen before transaction)
    let assignedInspectorUID: string | null = null;
    let assignedInspectorName: string | null = null;
    const assignedInspectorEmail: string | null = null;

    const stateCode = stateCodes[issueData.state || ""] || "XX";
    const districtCode = districtCodes[issueData.district || ""] || "XXX";

    if (issueData.state && issueData.district) {
      try {
        const dirId = `${issueData.state}_${issueData.district}`;
        const dirSnap = await getDoc(doc(db, "inspector_directory", dirId));
        if (dirSnap.exists()) {
          const inspectorData = dirSnap.data();
          assignedInspectorUID = inspectorData.uid || null;
          assignedInspectorName = inspectorData.name || null;
        } else {
          const q = query(
            collection(db, "inspector_directory"),
            where("state", "==", issueData.state),
            where("district", "==", issueData.district),
            limit(1)
          );
          const querySnapshot = await getDocs(q);
          if (!querySnapshot.empty) {
            const inspectorData = querySnapshot.docs[0].data();
            assignedInspectorUID = inspectorData.uid || null;
            assignedInspectorName = inspectorData.name || null;
          }
        }
      } catch (err) {
        console.warn("[createIssue] Auto-assignment lookup warning:", err);
      }
    }

    // 2. Transaction for Complaint ID Generation and Issue Creation
    const counterDocId = `${stateCode}_${districtCode}`;
    const counterDocRef = doc(db, "counters", counterDocId);
    const newIssueRef = doc(collection(db, "issues"));
    const id = newIssueRef.id;

    let complaintId = "";
    let seq = 1;
    const year = new Date().getFullYear();

    await runTransaction(db, async (transaction) => {
      const counterDoc = await transaction.get(counterDocRef);
      
      if (!counterDoc.exists()) {
        seq = 1;
      } else {
        seq = (counterDoc.data().currentSequence || 0) + 1;
      }
      
      // NC-YYYY-STATECODE-DISTRICTCODE-000001
      const paddedSeq = String(seq).padStart(6, "0");
      complaintId = `NC-${year}-${stateCode}-${districtCode}-${paddedSeq}`;

      transaction.set(counterDocRef, {
        currentSequence: seq,
        updatedAt: serverTimestamp()
      }, { merge: true });

      const nowTs = Date.now();
      const initialTimeline: TimelineItem[] = [
        {
          id: `${nowTs}_1_${issueData.reportedByUID || "system"}`,
          status: STATUS.SUBMITTED,
          updatedByUID: issueData.reportedByUID || "system",
          updatedByName: issueData.reportedByName || "System",
          updatedByRole: ROLES.CITIZEN,
          remarks: `Issue submitted by citizen. Complaint ID Generated: ${complaintId}`,
          timestamp: new Date(nowTs).toISOString()
        }
      ];

      if (assignedInspectorUID) {
        initialTimeline.push({
          id: `${nowTs}_2_system`,
          status: STATUS.ASSIGNED,
          updatedByUID: "system",
          updatedByName: "System",
          updatedByRole: "System",
          remarks: `Inspector Auto Assigned: ${assignedInspectorName}`,
          timestamp: new Date(nowTs + 1).toISOString()
        });
      }

      const payload: Issue = {
        uid: id,
        complaintId: complaintId,
        sequenceNumber: seq,
        title: cleanTitle || "Untitled Civic Issue",
        description: cleanDescription || "No description provided",
        category: issueData.category || "Other",
        priority: issueData.priority || "Medium",
        status: assignedInspectorUID ? STATUS.ASSIGNED : STATUS.SUBMITTED,
        state: issueData.state || "",
        district: issueData.district || "",
        ulb: cleanUlb,
        area: cleanArea,
        landmark: cleanLandmark,
        imageUrl: null,
        imageData: safeImageData,
        latitude: issueData.latitude || 19.076,
        longitude: issueData.longitude || 72.8777,
        reportedByUID: issueData.reportedByUID || "anonymous",
        reportedByName: issueData.reportedByName || "Anonymous Reporter",
        assignedInspectorUID: assignedInspectorUID,
        assignedInspectorName: assignedInspectorName,
        assignedInspectorEmail: assignedInspectorEmail,
        assignedDistrict: issueData.district || null,
        assignedState: issueData.state || null,
        communitySupportCount: issueData.communitySupportCount || 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        lastUpdatedBy: issueData.reportedByUID || "anonymous",
        lastUpdatedAt: serverTimestamp(),
        inspectionImages: safeInspectionImgs,
        resolutionImages: safeResolutionImgs,
        timeline: initialTimeline,
        comments: [],
        
        // Legacy fields
        isDuplicate: false,
        duplicateOf: null,
        duplicates: [],
        hotScore: 20,
        source: issueData.source || "app",
        importBatch: issueData.importBatch || null,
        isPublic: (issueData as any).isPublic !== false,
        rating: null,
      };

      transaction.set(newIssueRef, payload);

      // Notifications inside transaction
      if (issueData.reportedByUID && issueData.reportedByUID !== "anonymous") {
        const citizenNotifRef = doc(collection(db, "notifications"));
        transaction.set(citizenNotifRef, getAdvancedNotificationPayload({
          targetUID: issueData.reportedByUID,
          type: "COMPLAINT_SUBMITTED",
          category: "WORKFLOW",
          title: "Complaint Submitted",
          message: `Your complaint "${cleanTitle}" has been successfully submitted. ID: ${complaintId}`,
          severity: "low",
          actorUID: "system",
          complaintUID: id,
          complaintId: complaintId,
          state: issueData.state,
          district: issueData.district,
          actionRoute: `/dashboard/issue/${id}`
        }));
      }

      if (assignedInspectorUID) {
        const inspectorNotifRef = doc(collection(db, "notifications"));
        transaction.set(inspectorNotifRef, getAdvancedNotificationPayload({
          targetUID: assignedInspectorUID,
          type: "INSPECTOR_ASSIGNED",
          category: "WORKFLOW",
          title: "New Assignment",
          message: `A new complaint "${issueData.title || ''}" has been auto-assigned to you. ID: ${complaintId}`,
          severity: "medium",
          actorUID: "system",
          complaintUID: id,
          complaintId: complaintId,
          state: issueData.state,
          district: issueData.district,
          actionRoute: `/dashboard/issue/${id}`
        }));

        if (issueData.reportedByUID && issueData.reportedByUID !== "anonymous") {
          const citizenAssignNotifRef = doc(collection(db, "notifications"));
          transaction.set(citizenAssignNotifRef, getAdvancedNotificationPayload({
            targetUID: issueData.reportedByUID,
            type: "CASE_ASSIGNED",
            category: "WORKFLOW",
            title: "Inspector Assigned",
            message: `Your complaint ID: ${complaintId} has been assigned to inspector ${assignedInspectorName}.`,
            severity: "low",
            actorUID: "system",
            complaintUID: id,
            complaintId: complaintId,
            state: issueData.state,
            district: issueData.district,
            actionRoute: `/dashboard/issue/${id}`
          }));
        }
      }
    });

    // STEP 6: Document created

    // TEMPORARILY DISABLED FIREBASE STORAGE ENTIRELY
    /*
    // Upload image OUTSIDE the transaction to avoid timeout and retry issues
    if ((issueData as any).imageFile) {
      // ... storage code bypassed for Zero-Cost fallback ...
    }
    */

    // Emit Decoupled Lifecycle Event
    issueEvents.emit("ISSUE_CREATED", {
      issueId: id,
      complaintId: complaintId,
      title: cleanTitle || "Untitled Civic Issue",
      category: issueData.category || "Other",
      district: issueData.district || "",
      state: issueData.state || "",
      reportedByUID: issueData.reportedByUID || "anonymous",
      assignedInspectorUID: assignedInspectorUID || undefined,
      assignedInspectorName: assignedInspectorName || undefined
    });

    // Since ReportIssue.tsx uses the returned ID (uid), return uid so that component knows to update itself
    // We return an object containing id, complaintId, and assignedInspectorName
    return { id, complaintId, assignedInspectorName };
  } catch (error) {
    if (error instanceof IssueValidationError) {
      throw error;
    }
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function addCommentToIssue(issueId: string, comment: { userId: string; name: string; text: string; role: string }): Promise<void> {
  const path = `issues/${issueId}`;
  try {
    const snap = await getDoc(doc(db, "issues", issueId));
    if (!snap.exists()) throw new Error("Issue not found");
    const issue = snap.data() as Issue;

    if (comment.role === ROLES.CITIZEN || comment.role === "Citizen") {
      if (issue.reportedByUID !== comment.userId) throw new Error("Unauthorized: Citizens can only comment on their own complaints.");
    } else if (isInspectorRole(comment.role)) {
      const userSnap = await getDoc(doc(db, "users", comment.userId));
      const uData = userSnap.exists() ? (userSnap.data() as UserProfile) : null;
      if (!uData || !uData.assignedState || uData.assignedState !== issue.state ||
          (issue.assignedInspectorUID !== comment.userId && issue.district !== uData.assignedDistrict)) {
        throw new Error("Unauthorized: You are not assigned to this complaint or district.");
      }
    } else if (isHQRole(comment.role)) {
      const userSnap = await getDoc(doc(db, "users", comment.userId));
      const uData = userSnap.exists() ? (userSnap.data() as UserProfile) : null;
      if (!uData || !uData.assignedState || uData.assignedState !== issue.state) {
        throw new Error("Unauthorized: This complaint is outside your assigned state.");
      }
    } else {
      throw new Error("Unauthorized: Invalid role for commenting.");
    }

    const cleanCommentText = sanitizeBoundedText(comment.text, "Comment", 1, 1000);
    const cleanCommentAuthor = sanitizeString(comment.name || "User").slice(0, 80);

    const commentPayload: Comment = {
      userUID: comment.userId,
      userName: cleanCommentAuthor,
      role: comment.role,
      message: cleanCommentText,
      createdAt: new Date().toISOString()
    };
    
    const batch = writeBatch(db);
    batch.update(doc(db, "issues", issueId), {
      comments: arrayUnion(commentPayload),
      updatedAt: serverTimestamp(),
      lastUpdatedBy: comment.userId,
      lastUpdatedAt: serverTimestamp()
    });

    const isCitizen = comment.role === ROLES.CITIZEN;

    // Notify relevant parties based on role
    if (isCitizen) {
      if (issue.assignedInspectorUID) {
        const notifRef = doc(collection(db, "notifications"));
        batch.set(notifRef, getAdvancedNotificationPayload({
          targetUID: issue.assignedInspectorUID,
          type: "system", // Or a new type if desired, kept system for comments per current logic
          category: "WORKFLOW",
          title: "New Comment",
          message: `Resident ${comment.name} commented on assigned issue "${issue.title}".`,
          severity: "low",
          actorUID: comment.userId,
          complaintUID: issueId,
          complaintId: issue.complaintId,
          state: issue.state,
          district: issue.district,
          actionRoute: `/dashboard/issue/${issueId}`
        }));
      }
    } else {
      if (issue.reportedByUID && issue.reportedByUID !== "anonymous") {
        const notifRef = doc(collection(db, "notifications"));
        batch.set(notifRef, getAdvancedNotificationPayload({
          targetUID: issue.reportedByUID,
          type: "system",
          category: "WORKFLOW",
          title: "New Comment",
          message: `Official ${comment.name} left a comment on your report "${issue.title}".`,
          severity: "low",
          actorUID: comment.userId,
          complaintUID: issueId,
          complaintId: issue.complaintId,
          state: issue.state,
          district: issue.district,
          actionRoute: `/dashboard/issue/${issueId}`
        }));
      }
    }
    
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function confirmIssue(issueId: string, userId: string, userName: string): Promise<void> {
  const path = `issues/${issueId}`;
  if (!issueId || !userId) {
    throw new Error("Invalid complaint or user identifier.");
  }
  try {
    const supportDocId = `${issueId}_${userId}`;
    const userRef = doc(db, "users", userId);
    const supportRef = doc(db, "issue_supports", supportDocId);
    const issueRef = doc(db, "issues", issueId);

    await runTransaction(db, async (transaction) => {
      const userSnap = await transaction.get(userRef);
      if (!userSnap.exists()) throw new Error("User not found");
      const uData = userSnap.data() as UserProfile;
      if (uData.role !== ROLES.CITIZEN && (uData.role as string) !== "Citizen") {
        throw new Error("Unauthorized: Only Citizens can confirm complaints.");
      }

      const supportSnap = await transaction.get(supportRef);
      if (supportSnap.exists()) {
        throw new Error("You have already confirmed this issue.");
      }

      const issueSnap = await transaction.get(issueRef);
      if (!issueSnap.exists()) {
        throw new Error("Issue not found");
      }
      const issue = issueSnap.data() as Issue;
      if (issue.isPublic === false) {
        throw new Error("Unauthorized: Only public issues can be confirmed.");
      }
      const currentSupportCount = typeof issue.communitySupportCount === "number" ? issue.communitySupportCount : 0;
      const newSupportCount = currentSupportCount + 1;

      const priorityWeight = { Critical: 40, High: 30, Medium: 20, Low: 10 };
      const pWeight = priorityWeight[issue.priority as keyof typeof priorityWeight] || 20;
      const hotScore = newSupportCount * 10 + pWeight;

      let updatedPriority = issue.priority;
      if (newSupportCount >= 10) {
        updatedPriority = "Critical";
      } else if (newSupportCount >= 5 && (issue.priority === "Low" || issue.priority === "Medium")) {
        updatedPriority = "High";
      }

      transaction.set(supportRef, {
        issueId,
        userId,
        userUID: userId,
        userName: userName || uData.name || "Citizen",
        supportedAt: serverTimestamp()
      });

      transaction.update(issueRef, {
        communitySupportCount: newSupportCount,
        priority: updatedPriority,
        hotScore,
        updatedAt: serverTimestamp(),
        lastUpdatedBy: userId,
        lastUpdatedAt: serverTimestamp()
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function updateIssueStatus(
  issueId: string, 
  status: string, 
  details: { 
    beforePhotoUrl?: string; 
    afterPhotoUrl?: string; 
    comments?: string;
    assignedDept?: string;
    assignedOfficer?: string;
    assignedOfficerUID?: string;
    updatedByUID?: string;
    updatedByName?: string;
    updatedByRole?: string;
  } | undefined,
  user: UserProfile
): Promise<void> {
  const path = `issues/${issueId}`;
  try {
    if (!user || !user.uid || !user.role) {
      throw new Error("Unauthorized: Authenticated Municipality HQ user profile is required.");
    }
    const isHQ =
      user.role === ROLES.MUNICIPALITY_HQ ||
      (user.role as string) === "MunicipalityHQ" ||
      (user.role as string) === "MunicipalityMgr";
    if (!isHQ) {
      throw new Error("Unauthorized: Only Municipality HQ can use the generic update functionality.");
    }

    const snap = await getDoc(doc(db, "issues", issueId));
    if (!snap.exists()) return;
    const issue = snap.data() as Issue;

    if (!user.assignedState || user.assignedState !== issue.state) {
      throw new Error("Unauthorized: This complaint is outside your assigned state.");
    }

    const timelineItem: TimelineItem = { id: `${Date.now()}_${Math.random()}`, status: status as any, updatedByUID: user.uid,
      updatedByName: user.name || details?.updatedByName || "HQ Official",
      updatedByRole: user.role,
      remarks: details?.comments || `Status updated to ${status}`,
      timestamp: new Date().toISOString()
    };

    const updates: any = {
      status,
      timeline: arrayUnion(timelineItem),
      updatedAt: serverTimestamp(),
      lastUpdatedBy: user.uid,
      lastUpdatedAt: serverTimestamp()
    };

    if (details?.assignedOfficer) {
      updates.assignedInspectorName = details.assignedOfficer;
    }
    if (details?.assignedOfficerUID) {
      updates.assignedInspectorUID = details.assignedOfficerUID;
    }

    if (status === STATUS.RESOLVED && details?.afterPhotoUrl) {
      updates.resolutionImages = arrayUnion(details.afterPhotoUrl);
    }
    
    if (details?.comments) {
      const commentPayload: Comment = {
        userUID: user.uid,
        userName: user.name || details?.updatedByName || "Administrative Officer",
        role: user.role,
        message: `Inspection/Resolution Note: ${details.comments}`,
        createdAt: new Date().toISOString()
      };
      updates.comments = arrayUnion(commentPayload);
    }

    const batch = writeBatch(db);

    batch.update(doc(db, "issues", issueId), updates);

    const reporterId = issue.reportedByUID;
    if (reporterId && reporterId !== "anonymous") {
      let message = `Your issue "${issue.title}" has been updated to ${status}.`;
      if (details?.comments) {
        message = `Official notes posted for your issue "${issue.title}": "${details.comments.substring(0, 45)}..."`;
      } else if (status === STATUS.RESOLVED) {
        message = `Your reported problem "${issue.title}" is now successfully resolved! Rate the resolution.`;
      }

      if (status === STATUS.RESOLVED) {
        // Specifically notify citizen of HQ Approval (XP changes require trusted server/Admin SDK)
        batch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
          targetUID: reporterId,
          type: "HQ_APPROVED",
          category: "WORKFLOW",
          title: "Resolution Approved by HQ",
          message: `Municipality HQ has reviewed and approved the resolution for your issue "${issue.title}".`,
          severity: "medium",
          actorUID: user.uid,
          complaintUID: issueId,
          complaintId: issue.complaintId,
          state: issue.state,
          district: issue.district,
          actionRoute: `/dashboard/issue/${issueId}`
        }));
      }
      
      const typeMap: Record<string, string> = {
        [STATUS.RESOLVED]: "COMPLAINT_RESOLVED",
        [STATUS.REJECTED]: "HQ_REJECTED",
      };

      batch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
        targetUID: reporterId,
        type: typeMap[status] || "issue_status_changed",
        category: "WORKFLOW",
        title: "Status Update",
        message,
        severity: "medium",
        actorUID: user.uid,
        complaintUID: issueId,
        complaintId: issue.complaintId,
        state: issue.state,
        district: issue.district,
        actionRoute: `/dashboard/issue/${issueId}`
      }));
    }

    if (status === STATUS.RESOLVED && issue.assignedInspectorUID) {
      batch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
        targetUID: issue.assignedInspectorUID,
        type: "HQ_APPROVED",
        category: "WORKFLOW",
        title: "HQ Approved Resolution",
        message: `Municipality HQ has approved your resolution for complaint ID: ${issue.complaintId}.`,
        severity: "low",
        actorUID: user.uid,
        complaintUID: issueId,
        complaintId: issue.complaintId,
        state: issue.state,
        district: issue.district,
        actionRoute: `/dashboard/issue/${issueId}`
      }));
    }

    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function rejectResolutionHQ(
  issueId: string,
  user: UserProfile,
  remarks: string
): Promise<void> {
  const path = `issues/${issueId}`;
  try {
    const docRef = doc(db, "issues", issueId);
    const snap = await getDoc(docRef);
    if (!snap.exists()) return;
    const issue = snap.data() as Issue;

    if (!user || !user.uid || !isHQRole(user.role)) {
      throw new Error("Unauthorized: Only HQ can reject resolutions.");
    }
    if (!user.assignedState || user.assignedState !== issue.state) {
      throw new Error("Unauthorized: Outside assigned state.");
    }

    const batch = writeBatch(db);

    const timelineItem: TimelineItem = {
      id: crypto.randomUUID(),
      status: STATUS.IN_PROGRESS as any,
      timestamp: new Date().toISOString(),
      updatedByUID: user.uid,
      updatedByName: user.name,
      updatedByRole: user.role,
      remarks: `HQ Rejected Resolution: ${remarks}`
    };

    batch.update(docRef, {
      status: STATUS.IN_PROGRESS,
      recommendationStatus: null,
      lastUpdatedBy: user.uid,
      lastUpdatedAt: serverTimestamp(),
      timeline: arrayUnion(timelineItem)
    });

    // Notify Inspector
    if (issue.assignedInspectorUID) {
      batch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
        targetUID: issue.assignedInspectorUID,
        type: "HQ_REJECTED",
        category: "WORKFLOW",
        title: "Resolution Rejected by HQ",
        message: `HQ ${user.name} rejected your resolution for ${issue.complaintId}. Notes: ${remarks}`,
        severity: "high",
        actorUID: user.uid,
        complaintUID: issueId,
        complaintId: issue.complaintId,
        state: issue.state,
        district: issue.district,
        actionRoute: `/dashboard/issue/${issueId}`
      }));
    }

    // Notify Citizen
    if (issue.reportedByUID && issue.reportedByUID !== "anonymous") {
      batch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
        targetUID: issue.reportedByUID,
        type: "HQ_REJECTED",
        category: "WORKFLOW",
        title: "Further Inspection Required",
        message: `HQ has requested further inspection for your issue "${issue.title}". It remains In Progress.`,
        severity: "medium",
        actorUID: user.uid,
        complaintUID: issueId,
        complaintId: issue.complaintId,
        state: issue.state,
        district: issue.district,
        actionRoute: `/dashboard/issue/${issueId}`
      }));
    }

    await batch.commit();
    await createActivityLog("reject_resolution_hq", { issueId, remarks }, user.uid);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

// -----------------------------------------------------
// SPRINT 4B - FIELD INSPECTOR WORKFLOW (STRICT FSM)
// -----------------------------------------------------

export async function uploadInspectionImage(
  file: File, 
  complaintId: string, 
  type: 'before' | 'after',
  onProgress?: (progress: number) => void
): Promise<string> {
  const validation = await validateImageFile(file);
  if (!validation.isValid) {
    throw new IssueValidationError(validation.error || "Invalid inspection image file.");
  }

  const preparedFile = await compressImageIfNeeded(file, 1280, 960, 0.75);

  return new Promise((resolve, reject) => {
    // Simulate progress
    if (onProgress) onProgress(50);

    const reader = new FileReader();
    reader.onloadend = () => {
        // Create an image to render and compress
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement("canvas");
          let width = img.width;
          let height = img.height;
          
          // Max dimension 800px to ensure base64 string stays well under Firestore limits
          const MAX_DIMENSION = 800;
          if (width > height && width > MAX_DIMENSION) {
            height *= MAX_DIMENSION / width;
            width = MAX_DIMENSION;
          } else if (height > MAX_DIMENSION) {
            width *= MAX_DIMENSION / height;
            height = MAX_DIMENSION;
          }

          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            reject(new Error("Canvas rendering context unavailable for image compression."));
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          let compressedBase64 = canvas.toDataURL("image/jpeg", 0.6); // 60% quality jpeg
          if (getUtf8ByteLength(compressedBase64) > 180 * 1024) {
            compressedBase64 = canvas.toDataURL("image/jpeg", 0.45);
          }
          if (onProgress) onProgress(100);
          resolve(compressedBase64);
        };
        img.onerror = (err) => {
          console.error("Image loading error for compression:", err);
          reject(err);
        };
        img.src = reader.result as string;
    };
    reader.onerror = (error) => {
        console.error("FileReader Error:", error);
        reject(error);
    };
    reader.readAsDataURL(preparedFile);

    /* TEMPORARILY DISABLED FIREBASE STORAGE
    try {
      const filename = `${Date.now()}_${file.name}`;
      const storageRef = ref(storage, `issues/${complaintId}/${type}/${filename}`);
      const uploadTask = uploadBytesResumable(storageRef, file);
      
      uploadTask.on(
        'state_changed',
        (snapshot) => {
          const progress = (snapshot.bytesTransferred / snapshot.totalBytes) * 100;
          if (onProgress) onProgress(progress);
        },
        (error) => {
          console.error("Firebase Storage Upload Error:", error);
          reject(error);
        },
        async () => {
          const downloadURL = await getDownloadURL(uploadTask.snapshot.ref);
          resolve(downloadURL);
        }
      );
    } catch (error) {
      console.error("Firebase Storage Upload Error:", error);
      reject(error);
    }
    */
  });
}

export async function acceptCase(issueId: string, user: UserProfile): Promise<void> {
  const path = `issues/${issueId}`;
  try {
    const docRef = doc(db, "issues", issueId);
    const snap = await getDoc(docRef);
    if (!snap.exists()) throw new Error("Issue not found");
    const data = snap.data() as Issue;

    assertInspectorAuthorized(user, data);
    if (data.status !== STATUS.ASSIGNED) throw new Error("Invalid transition: Issue is not in ASSIGNED state.");

    const timelineItem: TimelineItem = {
      id: crypto.randomUUID(),
      status: STATUS.ACCEPTED,
      timestamp: new Date().toISOString(),
      updatedByUID: user.uid,
      updatedByName: user.name,
      updatedByRole: user.role,
      remarks: "Inspector Accepted"
    };

    const batch = writeBatch(db);
    batch.update(docRef, {
      status: STATUS.ACCEPTED,
      lastUpdatedBy: user.uid,
      lastUpdatedAt: serverTimestamp(),
      timeline: arrayUnion(timelineItem)
    });

    batch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
      targetUID: data.reportedByUID, // Notify citizen
      type: "CASE_ACCEPTED",
      category: "WORKFLOW",
      title: "Case Accepted",
      message: `Your complaint ID: ${data.complaintId} has been accepted by the inspector and is scheduled for field visit.`,
      severity: "low",
      actorUID: user.uid,
      complaintUID: issueId,
      complaintId: data.complaintId,
      state: data.state,
      district: data.district,
      actionRoute: `/dashboard/issue/${issueId}`
    }));

    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function startInspection(issueId: string, user: UserProfile, complaintId: string, citizenUid: string): Promise<void> {
  const path = `issues/${issueId}`;
  try {
    const docRef = doc(db, "issues", issueId);
    const snap = await getDoc(docRef);
    if (!snap.exists()) throw new Error("Issue not found");
    const data = snap.data() as Issue;

    assertInspectorAuthorized(user, data);
    if (data.status !== STATUS.ACCEPTED) throw new Error("Invalid transition: Issue is not ACCEPTED.");

    const timelineItem: TimelineItem = {
      id: crypto.randomUUID(),
      status: STATUS.INSPECTION_STARTED,
      timestamp: new Date().toISOString(),
      updatedByUID: user.uid,
      updatedByName: user.name,
      updatedByRole: user.role,
      remarks: "Inspection Started"
    };

    const batch = writeBatch(db);
    batch.update(docRef, {
      status: STATUS.INSPECTION_STARTED,
      inspectionStartedAt: serverTimestamp(),
      lastUpdatedBy: user.uid,
      lastUpdatedAt: serverTimestamp(),
      timeline: arrayUnion(timelineItem)
    });

    if (citizenUid && citizenUid !== "anonymous") {
      batch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
        targetUID: citizenUid,
        type: "INSPECTION_STARTED",
        category: "WORKFLOW",
        title: "Inspection Started",
        message: `Field inspection has started for your complaint ID: ${complaintId}`,
        severity: "medium",
        actorUID: user.uid,
        complaintUID: issueId,
        complaintId: complaintId,
        state: data.state,
        district: data.district,
        actionRoute: `/dashboard/issue/${issueId}`
      }));
    }

    await batch.commit();

    // Emit Decoupled Event
    issueEvents.emit("INSPECTION_STARTED", {
      issueId,
      complaintId,
      title: data.title || "Civic Issue",
      state: data.state || "",
      reportedByUID: citizenUid,
      assignedInspectorUID: user.uid,
      assignedInspectorName: user.name
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function completeInspection(
  issueId: string, 
  user: UserProfile, 
  complaintId: string, 
  citizenUid: string, 
  beforeImages: string[], 
  afterImages: string[], 
  notesPayload: {
    workCompleted: string;
    materialsUsed: string;
    estimatedCost: string;
    timeSpent: string;
    remarks: string;
  }
): Promise<void> {
  const path = `issues/${issueId}`;
  try {
    const docRef = doc(db, "issues", issueId);
    const snap = await getDoc(docRef);
    if (!snap.exists()) throw new Error("Issue not found");
    const data = snap.data() as Issue;

    assertInspectorAuthorized(user, data);
    if (data.status !== STATUS.INSPECTION_STARTED) throw new Error("Invalid transition: Inspection was not started.");

    const safeBeforeImages = sanitizeImageArray(beforeImages, MAX_IMAGES_PER_STAGE);
    const safeAfterImages = sanitizeImageArray(afterImages, MAX_IMAGES_PER_STAGE);
    if (computeImagePayloadBytes(data.imageData, safeBeforeImages, safeAfterImages) > MAX_TOTAL_IMAGE_PAYLOAD_BYTES) {
      throw new IssueValidationError("Combined complaint and inspection images exceed the maximum document size limit.");
    }

    const cleanRemarks = sanitizeBoundedText(notesPayload.remarks || "", "Inspection remarks", 0, 1000);
    const cleanWorkCompleted = sanitizeBoundedText(notesPayload.workCompleted || "", "Work completed", 0, 1000);
    const cleanMaterialsUsed = sanitizeBoundedText(notesPayload.materialsUsed || "", "Materials used", 0, 1000);
    const cleanEstimatedCost = sanitizeBoundedText(notesPayload.estimatedCost || "", "Estimated cost", 0, 200);
    const cleanTimeSpent = sanitizeBoundedText(notesPayload.timeSpent || "", "Time spent", 0, 200);

    const timelineItem: TimelineItem = {
      id: crypto.randomUUID(),
      status: STATUS.INSPECTION_COMPLETED,
      timestamp: new Date().toISOString(),
      updatedByUID: user.uid,
      updatedByName: user.name,
      updatedByRole: user.role,
      remarks: `Inspection Completed. Remarks: ${cleanRemarks || 'None'}. Images uploaded: ${safeBeforeImages.length} before, ${safeAfterImages.length} after.`
    };

    const batch = writeBatch(db);

    batch.update(docRef, {
      status: STATUS.INSPECTION_COMPLETED,
      inspectionCompletedAt: serverTimestamp(),
      inspectionImages: safeBeforeImages,
      resolutionImages: safeAfterImages,
      workCompleted: cleanWorkCompleted || null,
      materialsUsed: cleanMaterialsUsed || null,
      estimatedCost: cleanEstimatedCost || null,
      timeSpent: cleanTimeSpent || null,
      inspectionRemarks: cleanRemarks || null,
      lastUpdatedBy: user.uid,
      lastUpdatedAt: serverTimestamp(),
      timeline: arrayUnion(timelineItem)
    });

    if (citizenUid && citizenUid !== "anonymous") {
      batch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
        targetUID: citizenUid,
        type: "INSPECTION_COMPLETED",
        category: "WORKFLOW",
        title: "Inspection Completed",
        message: `Inspection completed. Your complaint is now awaiting Municipality HQ review.`,
        severity: "medium",
        actorUID: user.uid,
        complaintUID: issueId,
        complaintId: complaintId,
        state: data.state,
        district: data.district,
        actionRoute: `/dashboard/issue/${issueId}`
      }));
    }
    
    // Notify HQ via non-PII directory lookup
    if (data.state) {
      const hqUids = await getHqRecipientUidsForState(data.state);
      hqUids.forEach((hqUid) => {
        batch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
          targetUID: hqUid,
          type: "NOTES_SUBMITTED", // As requested: NOTES_SUBMITTED
          category: "WORKFLOW",
          title: "Inspection Completed & Notes Submitted",
          message: `Inspector ${user.name} has completed inspection, uploaded evidence, and submitted notes for ${complaintId}.`,
          severity: "high",
          actorUID: user.uid,
          complaintUID: issueId,
          complaintId: complaintId,
          state: data.state,
          district: data.district,
          actionRoute: `/dashboard/issue/${issueId}`
        }));
      });
    }

    await batch.commit();

    // Emit Decoupled Event
    issueEvents.emit("INSPECTION_COMPLETED", {
      issueId,
      complaintId,
      title: data.title || "Civic Issue",
      state: data.state || "",
      assignedInspectorUID: user.uid,
      assignedInspectorName: user.name
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function submitRecommendation(
  issueId: string, 
  user: UserProfile, 
  recommendation: 'RESOLVE' | 'REJECT', 
  remarks: string
): Promise<void> {
  const path = `issues/${issueId}`;
  try {
    const docRef = doc(db, "issues", issueId);
    const snap = await getDoc(docRef);
    if (!snap.exists()) throw new Error("Issue not found");
    const data = snap.data() as Issue;

    assertInspectorAuthorized(user, data);
    if (data.status !== STATUS.INSPECTION_COMPLETED) throw new Error("Invalid transition: Inspection must be completed first.");

    const timelineItem: TimelineItem = {
      id: crypto.randomUUID(),
      status: STATUS.AWAITING_HQ_REVIEW,
      timestamp: new Date().toISOString(),
      updatedByUID: user.uid,
      updatedByName: user.name,
      updatedByRole: user.role,
      remarks: `Recommendation Submitted (${recommendation}): ${remarks}`
    };

    const batch = writeBatch(db);

    batch.update(docRef, {
      status: STATUS.AWAITING_HQ_REVIEW,
      recommendationStatus: recommendation,
      recommendationRemarks: remarks,
      recommendationTimestamp: serverTimestamp(),
      lastUpdatedBy: user.uid,
      lastUpdatedAt: serverTimestamp(),
      timeline: arrayUnion(timelineItem)
    });

    // Notify HQ via non-PII directory lookup
    if (data.state) {
      const hqUids = await getHqRecipientUidsForState(data.state);
      hqUids.forEach((hqUid) => {
        batch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
          targetUID: hqUid,
          type: "HQ_REVIEW_STARTED",
          category: "WORKFLOW",
          title: "Recommendation Submitted",
          message: `Inspector ${user.name} submitted recommendation ${recommendation} for issue ${issueId}`,
          severity: "high",
          actorUID: user.uid,
          complaintUID: issueId,
          complaintId: data.complaintId,
          state: data.state,
          district: data.district,
          actionRoute: `/dashboard/issue/${issueId}`
        }));
      });
    }

    await batch.commit();
    await createActivityLog("submit_recommendation", { issueId, recommendation }, user.uid);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

// -----------------------------------------------------

export async function submitIssueRating(issueId: string, rating: number, userId: string): Promise<void> {
  const path = `issues/${issueId}`;
  try {
    const snap = await getDoc(doc(db, "issues", issueId));
    if (!snap.exists()) throw new Error("Issue not found");
    const issue = snap.data() as Issue;

    if (issue.reportedByUID !== userId) {
      throw new Error("Unauthorized: Only the creator of this complaint can submit a rating.");
    }

    await updateDoc(doc(db, "issues", issueId), {
      rating,
      updatedAt: serverTimestamp()
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export function subscribeToIssues(
  options: {
    scope: "all" | "user" | "inspector" | "hq";
    userId?: string;
    role?: string;
    state?: string;
    district?: string;
    maxResults?: number;
    filters?: { category?: string; priority?: string; status?: string; };
  }, 
  callback: (issues: Issue[], metadata: { hasPendingWrites: boolean; fromCache: boolean }) => void
) {
  const path = "issues";
  try {
    let conditions: any[] = [];
    
    if (options.scope === "user" && options.userId) {
      conditions.push(where("reportedByUID", "==", options.userId));
    } else if (options.scope === "inspector" && options.userId) {
      conditions.push(where("assignedInspectorUID", "==", options.userId));
    } else if (options.scope === "hq" && options.state) {
      conditions.push(where("state", "==", options.state));
    } else if (options.scope === "all") {
      conditions.push(where("isPublic", "==", true));
    } else {
      // Guard against un-scoped query
      callback([], { hasPendingWrites: false, fromCache: false });
      return () => {};
    }

    if (options.filters) {
      if (options.filters.category && options.filters.category !== "All") conditions.push(where("category", "==", options.filters.category));
      if (options.filters.priority && options.filters.priority !== "All") conditions.push(where("priority", "==", options.filters.priority));
      if (options.filters.status && options.filters.status !== "All") conditions.push(where("status", "==", options.filters.status));
    }

    const boundedLimit =
      typeof options.maxResults === "number" && Number.isFinite(options.maxResults) && options.maxResults > 0
        ? Math.min(Math.floor(options.maxResults), 500)
        : 100;
    conditions.push(limit(boundedLimit));

    const q = query(collection(db, "issues"), ...conditions);
    
    return onSnapshot(q, (snap) => {
      const docs = snap.docs.map(d => {
        const raw = d.data() as Issue;
        if (options.scope === "all") {
          return {
            uid: d.id,
            complaintId: raw.complaintId,
            category: raw.category,
            priority: raw.priority,
            status: raw.status,
            latitude: raw.latitude,
            longitude: raw.longitude,
            district: raw.district,
            ulb: raw.ulb,
            createdAt: raw.createdAt,
            title: raw.title,
            description: raw.description,
            imageUrl: raw.imageUrl,
            imageData: raw.imageData,
            inspectionImages: raw.inspectionImages || [],
            resolutionImages: raw.resolutionImages || [],
            timeline: raw.timeline || [],
            rating: raw.rating,
            ratingFeedback: raw.ratingFeedback,
            communitySupportCount: raw.communitySupportCount,
            reportedByName: raw.reportedByName,
            reportedByUID: raw.reportedByUID,
            area: raw.area,
            state: raw.state,
            landmark: raw.landmark,
            updatedAt: raw.updatedAt,
          } as Issue;
        } else {
          return { uid: d.id, ...raw } as Issue;
        }
      });

      docs.sort((a, b) => {
        const timeA = a.createdAt?.seconds ? a.createdAt.seconds : (a.createdAt ? new Date(a.createdAt).getTime()/1000 : Date.now()/1000);
        const timeB = b.createdAt?.seconds ? b.createdAt.seconds : (b.createdAt ? new Date(b.createdAt).getTime()/1000 : Date.now()/1000);
        return timeB - timeA;
      });

      callback(docs, { hasPendingWrites: snap.metadata.hasPendingWrites, fromCache: snap.metadata.fromCache });
    }, (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
    return () => {};
  }
}

export async function mergeIssues(primaryId: string, duplicateIds: string[], user: UserProfile): Promise<void> {
  const path = `issues/${primaryId}`;
  try {
    if (!user || !user.uid || (!isHQRole(user.role) && !isInspectorRole(user.role))) {
      throw new Error("Unauthorized: Only Field Inspectors or Municipality HQ can merge issues.");
    }

    const assertCanModifyIssue = (issue: Issue) => {
      if (isHQRole(user.role)) {
        if (!user.assignedState || user.assignedState !== issue.state) {
          throw new Error("Unauthorized: Issue is outside your assigned state.");
        }
      } else {
        assertInspectorAuthorized(user, issue);
      }
    };

    const primaryRef = doc(db, "issues", primaryId);
    const primarySnap = await getDoc(primaryRef);
    if (!primarySnap.exists()) throw new Error("Primary issue not found.");
    assertCanModifyIssue(primarySnap.data() as Issue);

    const validatedDuplicates: Array<{ id: string; ref: ReturnType<typeof doc>; issue: Issue }> = [];
    for (const dupId of duplicateIds) {
      const dupRef = doc(db, "issues", dupId);
      const dupSnap = await getDoc(dupRef);
      if (dupSnap.exists()) {
        const dupIssue = dupSnap.data() as Issue;
        assertCanModifyIssue(dupIssue);
        validatedDuplicates.push({ id: dupId, ref: dupRef, issue: dupIssue });
      }
    }

    const batch = writeBatch(db);
    batch.update(primaryRef, {
      duplicates: arrayUnion(...duplicateIds),
      updatedAt: serverTimestamp(),
      lastUpdatedBy: user.uid,
      lastUpdatedAt: serverTimestamp()
    });

    validatedDuplicates.forEach(({ ref: dupRef }) => {
      batch.update(dupRef, {
        isDuplicate: true,
        duplicateOf: primaryId,
        status: STATUS.RESOLVED,
        updatedAt: serverTimestamp(),
        lastUpdatedBy: user.uid,
        lastUpdatedAt: serverTimestamp(),
        timeline: arrayUnion({
          id: crypto.randomUUID(),
          status: STATUS.RESOLVED,
          timestamp: new Date().toISOString(),
          updatedByUID: user.uid,
          updatedByName: user.name || "Official",
          updatedByRole: user.role,
          remarks: `Issue closed as duplicate of ${primaryId}.`
        })
      });
    });

    await batch.commit();

    await createActivityLog("merge_issues", { primaryId, duplicateIds }, user.uid);

    for (const { id: dupId, issue } of validatedDuplicates) {
      if (issue.reportedByUID && issue.reportedByUID !== "anonymous") {
        const dupBatch = writeBatch(db);
        dupBatch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
          targetUID: issue.reportedByUID,
          type: "SYSTEM",
          category: "WORKFLOW",
          title: "Issue Merged",
          message: `Your report "${issue.title}" was identified as a duplicate of another report and has been merged for streamlined resolution tracking.`,
          severity: "low",
          actorUID: user.uid,
          complaintUID: dupId,
          complaintId: issue.complaintId,
          state: issue.state,
          district: issue.district,
          actionRoute: `/dashboard/issue/${primaryId}`
        }));
        await dupBatch.commit();
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}

export async function submitResolutionRating(
  issueId: string,
  user: UserProfile,
  rating: number,
  feedback: string
): Promise<void> {
  const path = `issues/${issueId}`;
  try {
    const docRef = doc(db, "issues", issueId);
    const snap = await getDoc(docRef);
    if (!snap.exists()) throw new Error("Issue not found");
    const data = snap.data() as Issue;

    if (data.reportedByUID !== user.uid) throw new Error("Unauthorized");
    if (data.status !== STATUS.RESOLVED) throw new Error("Invalid state for rating");
    if (typeof rating !== "number" || !Number.isFinite(rating) || rating < 1 || rating > 5) {
      throw new IssueValidationError("Rating must be a valid number between 1 and 5.");
    }
    const cleanFeedback = sanitizeBoundedText(feedback || "", "Feedback", 0, 1000);

    const batch = writeBatch(db);

    batch.update(docRef, {
      rating,
      ratingFeedback: cleanFeedback,
      updatedAt: serverTimestamp()
    });

    if (data.assignedInspectorUID) {
      batch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
        targetUID: data.assignedInspectorUID,
        type: "RATING_RECEIVED",
        category: "WORKFLOW",
        title: "Resolution Rated",
        message: `Citizen rated your resolution for ${data.complaintId}: ${rating} Stars.`,
        severity: "low",
        actorUID: user.uid,
        complaintUID: issueId,
        complaintId: data.complaintId,
        state: data.state,
        district: data.district,
        actionRoute: `/dashboard/issue/${issueId}`
      }));
    }

    if (data.state) {
      const hqUids = await getHqRecipientUidsForState(data.state);
      hqUids.forEach((hqUid) => {
        batch.set(doc(collection(db, "notifications")), getAdvancedNotificationPayload({
          targetUID: hqUid,
          type: "RATING_RECEIVED",
          category: "WORKFLOW",
          title: "Resolution Rated",
          message: `Issue ${data.complaintId} received a rating of ${rating} Stars.`,
          severity: "low",
          actorUID: user.uid,
          complaintUID: issueId,
          complaintId: data.complaintId,
          state: data.state,
          district: data.district,
          actionRoute: `/dashboard/issue/${issueId}`
        }));
      });
    }

    await batch.commit();

    // Emit Decoupled Event
    issueEvents.emit("FEEDBACK_SUBMITTED", {
      issueId,
      complaintId: data.complaintId,
      title: data.title || "Civic Issue",
      state: data.state || "",
      rating,
      citizenName: user.name,
      reportedByUID: user.uid,
      assignedInspectorUID: data.assignedInspectorUID || undefined
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    throw error;
  }
}
