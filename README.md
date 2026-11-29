# NexCivic

**AI-Powered Multi-State Civic Grievance Intelligence Platform (Andhra Pradesh & Telangana)**

**Live Deployment:** https://nexcivic-49dbe.web.app/

NexCivic is a civic grievance reporting, geo-telemetry, and municipal workflow platform serving **Andhra Pradesh** and **Telangana**. Built with **React**, **TypeScript**, **Vite**, **Tailwind CSS**, and **Firebase** (Authentication, Cloud Firestore, Cloud Storage, and Hosting), it streamlines citizen reporting, duplicate clustering, district-level field inspections, state-level headquarters oversight, and audit-grade PDF/CSV reporting.

---

## Key Capabilities

- **Citizen Grievance Portal & Offline Support**: Authenticated registration with optional AP/TS home jurisdiction, camera/image upload with binary magic-byte checks, GPS telemetry via browser geolocation + Leaflet/OpenStreetMap, IndexedDB offline complaint queuing (`offlineQueue`), duplicate proximity/perceptual-hash warnings, and citizen resolution ratings & PDF reports.
- **Interactive Geo-Explorer & Spatial Heatmaps**: Publicly accessible OpenStreetMap map (`isPublic == true` issues for anonymous and Citizen visitors; jurisdiction-scoped views for officials), severity grid heatmaps (`heatmapEngine`), category/status/priority filters, and 5 km proximity filtering.
- **3-Tier Municipal Resolution Workflow**: Structured lifecycle across `Submitted` -> `Assigned` -> `Accepted` -> `Inspection Started` -> `Inspection Completed` -> `Awaiting HQ Review` / `Recommended Resolution` / `Recommended Rejection` -> `Resolved` / `Rejected`, complete with timeline audit entries, before/after evidence photos, and inspection notes.
- **Executive Analytics, PDF & CSV Tooling**: Memoized municipality KPIs (`ExecutiveKPIs`), Recharts regional telemetry, lazy-loaded client PDF generation (`jsPDF`), and formula-safe monthly CSV exports (`generateCSV`).
- **Authenticated AI Assist with Zero-Cost Fallback**: Server-side Express API (`server.ts`) backed by `firebase-admin` token verification and Gemini (`gemini-2.5-flash`) for duplicate detection, falling back cleanly to local spatial, Jaccard text, and HTML5 canvas dHash perceptual similarity (`imageSimilarityEngine`) when offline or without an API key.

---

## Architecture & Multi-State RBAC Flow

NexCivic enforces a strict **3-tier Role-Based Access Control (RBAC)** model across **Andhra Pradesh** (13 districts / ULBs) and **Telangana** (33 districts / ULBs), separating public routing metadata from private user PII:

```text
  [ Citizen (CITIZEN) ]
     │  • Self-registers strictly with locked role='CITIZEN', xp=0, badges=[]
     │  • Submits complaint + AP/TS state, district, ULB, GPS & raster photo
     ▼
  [ /inspector_directory/{State}_{District} ]  &  [ /hq_directory/{State} ]
     │  • Non-PII routing directories (uid, name, state, district ONLY — no emails/phones)
     │  • Auto-assigns complaint without exposing /users collection to Citizens
     ▼
  [ Field Inspection Officer (FIELD_INSPECTOR) ]
     │  • Scoped strictly to assignedState + assignedDistrict in firestore.rules
     │  • Accepts case, records inspection timestamps, before/after evidence & recommendations
     ▼
  [ Municipality Headquarters (MUNICIPALITY_HQ) ]
     │  • Scoped strictly to assignedState ('Andhra Pradesh' vs. 'Telangana' isolation)
     │  • Reviews inspections, dispatches real directory inspectors, approves/rejects resolutions,
     │    runs duplicate scans & same-state CSV batch imports
     ▼
  [ Citizen Feedback & Audit Trail ]
        • Citizen submits 1–5 star rating, comments, and downloads Citizen Resolution Report PDF
        • Immutable /audit_logs entries & monotonic /counters sequence IDs (NC-YYYY-ST-DIST-######)
```

### Role & Jurisdiction Isolation Matrix

| Role | `/users/{uid}` Access | `/issues/{issueId}` Read Scope | `/issues/{issueId}` Write Scope | Notification Scope |
| :--- | :--- | :--- | :--- | :--- |
| **Anonymous Visitor** | Denied | `isPublic == true` only | Denied | N/A |
| **Citizen (`CITIZEN`)** | Read/create own profile (non-privileged fields only on update) | Own complaints + `isPublic == true` | Create own AP/TS complaints; update `rating`, `ratingFeedback`, `comments`, `isPublic` on own issues; atomic `+1` upvote via `/issue_supports/{issueId}_{uid}` | Own `recipientUID` |
| **Field Inspector (`FIELD_INSPECTOR`)** | Read/update own non-privileged fields | Assigned issues or matching `assignedState` + `assignedDistrict` | Same-state & same-district updates (`state`, `district`, `reportedByUID` immutable) | Own `recipientUID` |
| **Municipality HQ (`MUNICIPALITY_HQ`)** | Read/update users in matching `assignedState` (`role` & `assignedState` immutable) | Issues within matching `assignedState` (`Andhra Pradesh` or `Telangana` strictly isolated) | Same-state updates, deletes, and same-state CSV batch creates | Own `recipientUID` + same-state `MUNICIPALITY_HQ_ALL` broadcasts |

---

## Security & Production Hardening

- **Firestore Security Rules (`firestore.rules`)**: Zero client privilege escalation on `/users/{userId}`, strict AP/TS state isolation for HQ accounts, district-level isolation for Field Inspectors, field-level allowlists on citizen updates, idempotent `/issue_supports/{issueId}_{uid}` anti-spam upvote rules (`+1` increment validation), monotonic +1 `/counters`, and append-only `/audit_logs` & `/activity_log`.
- **Cloud Storage Rules (`storage.rules`)**: Cross-service Firestore contributor checks (`isIssueContributor`), strict raster MIME allowlist (`image/jpeg`, `image/jpg`, `image/png`, `image/webp`), `5 MB` file limit, path-traversal guards, and overwrite denial (`resource == null`).
- **XSS, Upload & CSV Injection Defenses**: DOM-node Leaflet popups built with `.textContent` and `sanitizeImageSrc` (`InteractiveMap.tsx`, `ReportIssue.tsx`), binary magic-byte header verification (`FF D8 FF`, `89 50 4E 47`, `RIFF....WEBP`) alongside double-extension checks (`fileValidation.ts`), HTML entity & invisible-Unicode escaping (`sanitizer.ts`), and Excel formula neutralization (`=`, `+`, `-`, `@`, `\t`, `\r` prefixing in `csvExporter.ts`).
- **HTTP Headers, CSP & Service Worker (`firebase.json`, `public/sw.js`)**: Enforces `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, and a strict `Content-Security-Policy` aligned with Leaflet/OpenStreetMap tiles and Firebase endpoints. `public/sw.js` (`v1.0.5`) bypasses cross-origin fetches (`url.origin !== self.location.origin`) and crawler files (`/robots.txt`, `/sitemap.xml`) while keeping same-origin `/assets/` cache-first.
- **Auth & Privacy Hardening**: Anti-enumeration login/reset responses (`"Invalid email or password."` in `src/ErrorHandler.ts`, generic reset confirmation in `AuthPage.tsx`), Firebase ID token verification & `20 req / 15 min` rate limiting on `server.ts`, secret-free frontend bundle (`build.sourcemap: false`, server bundled to `dist-server/server.cjs` outside `dist/`), and opt-in analytics consent stored in `localStorage` (`nexcivic_analytics_consent`, defaulting to untracked).

---

## Project Structure

```text
NexCivic/
├── .github/workflows/ci.yml      # GitHub Actions CI (typecheck, unit tests, build)
├── public/                       # PWA icons, manifest.json, sw.js, robots.txt, sitemap.xml
├── scripts/                      # Admin SDK seeding (seedOfficialAccounts.ts) & audit scripts
├── src/
│   ├── components/               # Dashboards, ReportIssue, InteractiveMap, MapExplorer, AuthPage, Modals
│   ├── constants/                # AP/TS districts & ULBs (locations.ts), roles, status, priorities
│   ├── hooks/                    # Bounded Firestore listeners (useLiveIssues, useLiveAnalytics)
│   ├── services/                 # issueService, userService, notificationService/Workflow, offlineQueue
│   ├── utils/                    # sanitizer, validation, fileValidation, csvExporter, lazy pdfGenerator
│   ├── App.tsx                   # React.lazy route splitting, Suspense fallbacks, consent banner
│   └── ErrorHandler.ts           # Anti-enumeration auth & Firestore error mapping
├── tests/
│   ├── security.utils.test.ts    # Vitest security utility & regression test suite
│   ├── firestore.rules.test.ts   # Firestore Security Rules emulator unit tests
│   └── storage.rules.test.ts     # Storage Security Rules emulator unit tests
├── firestore.rules               # Production Cloud Firestore authorization rules
├── firestore.indexes.json        # Composite Firestore query indexes
├── storage.rules                 # Production Cloud Storage rules
├── firebase.json                 # Firebase Hosting CSP/caching headers & Firestore rules config
├── server.ts                     # Hardened Express API + Firebase Admin ID-token middleware
└── package.json
```

---

## Testing & CI/CD

### Automated Checks

```bash
# 1. TypeScript typecheck across src/ and tests/
npx tsc --noEmit

# 2. Security utility & regression unit tests (Vitest)
npm run test:unit

# 3. Full production client (dist/) + server (dist-server/server.cjs) build
npm run build
```

### Firebase Emulator Rules Tests

`tests/firestore.rules.test.ts` and `tests/storage.rules.test.ts` use `@firebase/rules-unit-testing` against the live `firestore.rules` and `storage.rules` files. Running the Firebase Local Emulator Suite requires **Firebase CLI** and **Java (JDK 21+)**:

```bash
npm run test:rules
```

### Continuous Integration

On every push or pull request to `main` or `master`, [`.github/workflows/ci.yml`](.github/workflows/ci.yml) automatically runs:
1. `npm ci`
2. `npx tsc --noEmit`
3. `npm run test:unit`
4. `npm run build`

---

## Local Setup & Deployment

### 1. Prerequisites
- Node.js `>= 20` (CI runs Node `22`) and `npm`
- Optional for rules emulator testing or deployment: `firebase-tools` (`firebase --version`) and Java JDK 21+

### 2. Environment Configuration
Copy `.env.example` to `.env` and set your local values (never commit `.env` or `serviceAccountKey.json`):

```bash
cp .env.example .env
```

Available environment variables documented in `.env.example`:
- `GEMINI_API_KEY` — Gemini API key for server-side duplicate triage (`server.ts`; optional locally, falls back to local perceptual-hash/spatial duplicate scanning)
- `APP_URL` — Application base URL
- `OFFICIAL_SEED_PASSWORD`, `AUDIT_ADMIN_EMAIL`, `AUDIT_ADMIN_PASSWORD` — Required only when running local administrative scripts in `scripts/`

### 3. Install & Run Locally

```bash
npm ci
npm run dev
```

By default, `server.ts` starts on `http://localhost:8080` with Vite middleware in development mode.

### 4. Production Build & Firebase Deploy

```bash
npm run build
firebase deploy
```

Ensure both Hosting (`dist/`, `firebase.json`) and security rules (`firestore.rules`, `firestore.indexes.json`, `storage.rules`) are deployed when updating Firebase configuration.

---

## Developer

**Guru Mahesh Kandukuri**
