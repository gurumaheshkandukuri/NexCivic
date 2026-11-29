// NexCivic Notification Service (Sprint 4B Hardened Production Infrastructure)
import { 
  collection, 
  doc, 
  getDoc,
  getDocs, 
  updateDoc, 
  deleteDoc,
  query, 
  where, 
  orderBy, 
  limit as firestoreLimit,
  startAfter,
  onSnapshot, 
  serverTimestamp, 
  writeBatch,
  addDoc,
  DocumentSnapshot
} from "firebase/firestore";
import { db, auth, OperationType, handleFirestoreError } from "../firebase-init";
import { ROLES } from "../constants/roles";

export type NotificationType = 
  | "NEW_COMPLAINT"
  | "COMPLAINT_ASSIGNED"
  | "INSPECTION_STARTED"
  | "INSPECTION_COMPLETED"
  | "RESOLUTION_APPROVED"
  | "STATUS_UPDATED"
  | "FEEDBACK_RECEIVED"
  | "SYSTEM_NOTIFICATION";

export type NotificationPriority = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";

export interface NotificationPayload {
  notificationId?: string;
  recipientUID: string;
  recipientRole?: string;
  title: string;
  body: string;
  type: NotificationType;
  issueId?: string;
  state?: string | null;
  read?: boolean;
  createdAt?: any;
  expiresAt?: any;
  metadata?: {
    eventId?: string;
    issueId?: string;
    createdBy?: string;
    recipientUID?: string;
    recipientRole?: string;
    sourceEvent?: string;
    priority?: NotificationPriority;
    deliverySuppressed?: boolean;
    state?: string | null;
    [key: string]: any;
  };
}

function checkIsHQRole(userRole?: string): boolean {
  return userRole === ROLES.MUNICIPALITY_HQ || userRole === "MunicipalityHQ" || userRole === "MunicipalityMgr";
}

async function getHqAssignedState(recipientUID: string): Promise<string | null> {
  if (!recipientUID) return null;
  try {
    const userSnap = await getDoc(doc(db, "users", recipientUID));
    if (userSnap.exists()) {
      return userSnap.data()?.assignedState || null;
    }
  } catch {
    // Non-fatal: falls back to personal notifications if user doc read fails
  }
  return null;
}

function mapNotificationDoc(d: any): NotificationPayload {
  const data = d.data();
  return {
    notificationId: d.id,
    recipientUID: data.recipientUID || data.userUID || "",
    recipientRole: data.recipientRole || "CITIZEN",
    title: data.title || "Notification",
    body: data.body || data.message || "",
    type: data.type || "SYSTEM_NOTIFICATION",
    issueId: data.issueId || data.relatedComplaintId || "",
    state: data.state ?? null,
    read: data.read ?? false,
    createdAt: data.createdAt,
    expiresAt: data.expiresAt,
    metadata: data.metadata || {}
  };
}

function filterActiveNotifications(items: NotificationPayload[], nowMs: number): NotificationPayload[] {
  return items.filter((item) => {
    if (!item.expiresAt) return true;
    const expMs = item.expiresAt.toMillis ? item.expiresAt.toMillis() : new Date(item.expiresAt).getTime();
    return expMs > nowMs;
  });
}

/**
 * Persistent Deduplication Check: Queries Firestore to verify if eventId was already dispatched to recipient
 */
export async function hasEventBeenDispatched(eventId: string, recipientUID: string): Promise<boolean> {
  if (!eventId || !recipientUID) return false;
  
  const currentUID = auth.currentUser?.uid;
  if (!currentUID) return false;

  // Citizens/Inspectors cannot query HQ broadcast docs under least-privilege rules
  if (recipientUID !== currentUID) {
    return false;
  }

  try {
    const q = query(
      collection(db, "notifications"),
      where("recipientUID", "==", recipientUID),
      where("metadata.eventId", "==", eventId),
      firestoreLimit(1)
    );
    const snap = await getDocs(q);
    return !snap.empty;
  } catch (err) {
    return false;
  }
}

/**
 * Create a new notification document in Firestore with metadata & expiration support
 */
export async function createNotification(payload: NotificationPayload): Promise<string | null> {
  const path = "notifications";
  try {
    // Persistent deduplication check
    if (payload.metadata?.eventId) {
      const alreadySent = await hasEventBeenDispatched(payload.metadata.eventId, payload.recipientUID);
      if (alreadySent) {
        console.log(`[NotificationService] Persistent deduplication: Blocked duplicate event ${payload.metadata.eventId}`);
        return null;
      }
    }

    const docData = {
      recipientUID: payload.recipientUID,
      userUID: payload.recipientUID, // backward compatibility
      recipientRole: payload.recipientRole || "CITIZEN",
      title: payload.title,
      message: payload.body, // backward compatibility
      body: payload.body,
      type: payload.type,
      issueId: payload.issueId || "",
      relatedComplaintId: payload.issueId || "",
      state: payload.state ?? payload.metadata?.state ?? null,
      read: false,
      createdAt: serverTimestamp(),
      expiresAt: payload.expiresAt || null,
      metadata: {
        eventId: payload.metadata?.eventId || `evt_${Date.now()}`,
        issueId: payload.issueId || "",
        createdBy: payload.metadata?.createdBy || "system",
        recipientUID: payload.recipientUID,
        recipientRole: payload.recipientRole || "CITIZEN",
        sourceEvent: payload.metadata?.sourceEvent || payload.type,
        priority: payload.metadata?.priority || "MEDIUM",
        deliverySuppressed: payload.metadata?.deliverySuppressed || false,
        ...(payload.metadata || {})
      }
    };

    const docRef = await addDoc(collection(db, "notifications"), docData);
    console.log(`[NotificationService] Created notification ${docRef.id} for recipient ${payload.recipientUID}`);
    return docRef.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
    return null;
  }
}

/**
 * Mark a single notification as read
 */
export async function markAsRead(notificationId: string): Promise<void> {
  if (!notificationId) return;
  const path = `notifications/${notificationId}`;
  try {
    await updateDoc(doc(db, "notifications", notificationId), {
      read: true,
      readAt: serverTimestamp()
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Mark all unread notifications for a user as read (strictly state-scoped for HQ broadcasts)
 */
export async function markAllAsRead(recipientUID: string, userRole?: string): Promise<void> {
  if (!recipientUID) return;
  const path = "notifications";
  try {
    const personalQ = query(
      collection(db, "notifications"),
      where("recipientUID", "==", recipientUID),
      where("read", "==", false)
    );
    const personalSnap = await getDocs(personalQ);

    const docsToUpdate = new Map<string, any>();
    personalSnap.docs.forEach((d) => docsToUpdate.set(d.id, d.ref));

    if (checkIsHQRole(userRole)) {
      const assignedState = await getHqAssignedState(recipientUID);
      if (assignedState) {
        const broadcastQ = query(
          collection(db, "notifications"),
          where("recipientUID", "==", "MUNICIPALITY_HQ_ALL"),
          where("state", "==", assignedState),
          where("read", "==", false)
        );
        const broadcastSnap = await getDocs(broadcastQ);
        broadcastSnap.docs.forEach((d) => docsToUpdate.set(d.id, d.ref));
      }
    }

    if (docsToUpdate.size === 0) return;

    const batch = writeBatch(db);
    docsToUpdate.forEach((docRef) => {
      batch.update(docRef, {
        read: true,
        readAt: serverTimestamp()
      });
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Delete a notification document
 */
export async function deleteNotification(notificationId: string): Promise<void> {
  if (!notificationId) return;
  const path = `notifications/${notificationId}`;
  try {
    await deleteDoc(doc(db, "notifications", notificationId));
    console.log(`[NotificationService] Deleted notification ${notificationId}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

/**
 * Real-time notification listener scoped to personal recipientUID and (for HQ) assignedState broadcasts
 */
export function subscribeNotifications(
  recipientUID: string, 
  callback: (items: NotificationPayload[], unreadCount: number, lastDocSnap: DocumentSnapshot | null) => void,
  pageSize: number = 50,
  userRole?: string
) {
  if (!recipientUID) return () => {};
  const path = "notifications";
  let isDisposed = false;
  let isFirstPersonalLoad = true;
  let isFirstBroadcastLoad = true;
  let personalItems: NotificationPayload[] = [];
  let broadcastItems: NotificationPayload[] = [];
  let latestSnap: DocumentSnapshot | null = null;
  let unsubBroadcast: () => void = () => {};

  const emitMerged = () => {
    const mergedMap = new Map<string, NotificationPayload>();
    [...personalItems, ...broadcastItems].forEach((item) => {
      if (item.notificationId) mergedMap.set(item.notificationId, item);
    });
    const combined = Array.from(mergedMap.values()).sort((a, b) => {
      const timeA = a.createdAt?.toMillis ? a.createdAt.toMillis() : (a.createdAt ? new Date(a.createdAt).getTime() : 0);
      const timeB = b.createdAt?.toMillis ? b.createdAt.toMillis() : (b.createdAt ? new Date(b.createdAt).getTime() : 0);
      return timeB - timeA;
    }).slice(0, pageSize);

    const unreadCount = combined.filter((item) => !item.read).length;
    callback(combined, unreadCount, latestSnap);
  };

  const triggerBrowserAlert = (snap: any, isFirst: boolean) => {
    if (!isFirst && typeof Notification !== "undefined" && Notification.permission === "granted") {
      snap.docChanges().forEach((change: any) => {
        if (change.type === "added") {
          const newNotif = change.doc.data();
          try {
            new Notification(newNotif.title || "NexCivic Alert", {
              body: newNotif.body || newNotif.message || "",
              icon: "/icon-192.png",
              badge: "/favicon.ico"
            });
          } catch (e) {
            console.warn("[NotificationService] Browser Notification API trigger error:", e);
          }
        }
      });
    }
  };

  try {
    const qPersonal = query(
      collection(db, "notifications"),
      where("recipientUID", "==", recipientUID),
      orderBy("createdAt", "desc"),
      firestoreLimit(pageSize)
    );

    const unsubPersonal = onSnapshot(qPersonal, (snap) => {
      const nowMs = Date.now();
      latestSnap = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
      personalItems = filterActiveNotifications(snap.docs.map(mapNotificationDoc), nowMs);
      triggerBrowserAlert(snap, isFirstPersonalLoad);
      isFirstPersonalLoad = false;
      emitMerged();
    }, (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    });

    if (checkIsHQRole(userRole)) {
      getHqAssignedState(recipientUID).then((assignedState) => {
        if (isDisposed || !assignedState) return;
        const qBroadcast = query(
          collection(db, "notifications"),
          where("recipientUID", "==", "MUNICIPALITY_HQ_ALL"),
          where("state", "==", assignedState),
          orderBy("createdAt", "desc"),
          firestoreLimit(pageSize)
        );
        unsubBroadcast = onSnapshot(qBroadcast, (snap) => {
          const nowMs = Date.now();
          broadcastItems = filterActiveNotifications(snap.docs.map(mapNotificationDoc), nowMs);
          triggerBrowserAlert(snap, isFirstBroadcastLoad);
          isFirstBroadcastLoad = false;
          emitMerged();
        }, (error) => {
          handleFirestoreError(error, OperationType.LIST, path);
        });
      });
    }

    return () => {
      isDisposed = true;
      unsubPersonal();
      unsubBroadcast();
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
    return () => {};
  }
}

/**
 * Pagination helper to load older notification pages
 */
export async function loadMoreNotifications(
  recipientUID: string, 
  lastSnap: DocumentSnapshot,
  pageSize: number = 20
): Promise<{ items: NotificationPayload[]; newLastSnap: DocumentSnapshot | null }> {
  if (!recipientUID || !lastSnap) return { items: [], newLastSnap: null };
  try {
    const q = query(
      collection(db, "notifications"),
      where("recipientUID", "==", recipientUID),
      orderBy("createdAt", "desc"),
      startAfter(lastSnap),
      firestoreLimit(pageSize)
    );
    const snap = await getDocs(q);
    const nowMs = Date.now();
    const newLastSnap = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;

    const items = filterActiveNotifications(snap.docs.map(mapNotificationDoc), nowMs);

    return { items, newLastSnap };
  } catch (err) {
    return { items: [], newLastSnap: null };
  }
}

/**
 * Get count of unread notifications (strictly state-scoped for HQ broadcasts)
 */
export async function getUnreadCount(recipientUID: string, userRole?: string): Promise<number> {
  if (!recipientUID) return 0;
  try {
    const qPersonal = query(
      collection(db, "notifications"),
      where("recipientUID", "==", recipientUID),
      where("read", "==", false)
    );
    const personalSnap = await getDocs(qPersonal);
    const uniqueIds = new Set<string>(personalSnap.docs.map((d) => d.id));

    if (checkIsHQRole(userRole)) {
      const assignedState = await getHqAssignedState(recipientUID);
      if (assignedState) {
        const qBroadcast = query(
          collection(db, "notifications"),
          where("recipientUID", "==", "MUNICIPALITY_HQ_ALL"),
          where("state", "==", assignedState),
          where("read", "==", false)
        );
        const broadcastSnap = await getDocs(qBroadcast);
        broadcastSnap.docs.forEach((d) => uniqueIds.add(d.id));
      }
    }

    return uniqueIds.size;
  } catch (error) {
    return 0;
  }
}

// Backwards-compatibility Aliases & Helpers
export const markNotificationAsRead = markAsRead;
export const markAllNotificationsAsRead = markAllAsRead;
export const subscribeToNotifications = (
  userId: string, 
  callback: (notifications: any[], metadata: { hasPendingWrites: boolean; fromCache: boolean }) => void,
  userRole?: string
) => {
  return subscribeNotifications(userId, (items) => {
    callback(items, { hasPendingWrites: false, fromCache: false });
  }, 50, userRole);
};

export function getAdvancedNotificationPayload(params: any): any {
  return {
    targetUID: params.targetUID,
    userUID: params.targetUID,
    recipientUID: params.targetUID,
    state: params.state ?? null,
    title: params.title,
    message: params.message || params.body,
    body: params.body || params.message,
    type: params.type || "SYSTEM_NOTIFICATION",
    category: params.category || "SYSTEM",
    severity: params.severity || "medium",
    version: 1,
    read: false,
    deliveryStatus: "pending",
    createdAt: serverTimestamp(),
    expiresAt: params.expiresAt || null,
    metadata: {
      eventId: params.metadata?.eventId || `evt_${Date.now()}`,
      issueId: params.relatedComplaintId || params.complaintUID || "",
      createdBy: params.actorUID || "system",
      recipientUID: params.targetUID,
      recipientRole: "CITIZEN",
      sourceEvent: params.type || "SYSTEM",
      priority: params.severity === "high" ? "HIGH" : "MEDIUM",
      state: params.state ?? null,
      ...(params.metadata || {})
    }
  };
}
