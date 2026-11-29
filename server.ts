import express, { Request, Response, NextFunction } from "express";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { GoogleGenAI, Type } from "@google/genai";
import { createServer as createViteServer } from "vite";
import { initializeApp, cert, getApps, ServiceAccount } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

dotenv.config();

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8080;
const GEMINI_TIMEOUT_MS = 15000;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 20;

app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ limit: "2mb", extended: true }));

// Strict CORS allowlist for API endpoints
const ALLOWED_ORIGINS = new Set([
  "https://nexcivic-49dbe.web.app",
  "https://nexcivic-49dbe.firebaseapp.com",
  ...(process.env.NODE_ENV !== "production"
    ? ["http://localhost:8080", "http://127.0.0.1:8080", "http://localhost:5173"]
    : []),
]);

app.use("/api", (req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin) {
    if (!ALLOWED_ORIGINS.has(origin)) {
      return res.status(403).json({ error: "Origin not allowed." });
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  next();
});

// Initialize Firebase Admin for ID token verification
function getAdminAuth() {
  if (getApps().length === 0) {
    const credPath =
      process.env.GOOGLE_APPLICATION_CREDENTIALS ||
      path.resolve(process.cwd(), "serviceAccountKey.json");

    if (fs.existsSync(credPath)) {
      const sa = JSON.parse(fs.readFileSync(credPath, "utf8")) as ServiceAccount;
      initializeApp({ credential: cert(sa) });
    } else {
      initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || "nexcivic-49dbe" });
    }
  }
  return getAuth();
}

// Verify Firebase ID token on all AI routes
async function requireFirebaseAuth(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Authentication required." });
  }
  const idToken = authHeader.slice(7).trim();
  if (!idToken) {
    return res.status(401).json({ error: "Authentication token missing." });
  }

  try {
    const decoded = await getAdminAuth().verifyIdToken(idToken);
    (req as any).user = decoded;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired authentication token." });
  }
}

// In-memory rate limiter (keyed by authenticated UID + IP)
const rateLimitStore = new Map<string, { count: number; resetAt: number }>();

function rateLimitMiddleware(req: Request, res: Response, next: NextFunction) {
  const now = Date.now();
  if (rateLimitStore.size > 5000) {
    for (const [key, entry] of rateLimitStore.entries()) {
      if (entry.resetAt <= now) rateLimitStore.delete(key);
    }
  }

  const uid = (req as any).user?.uid || "anon";
  const clientIp = req.ip || req.socket.remoteAddress || "unknown";
  const bucketKey = `${uid}:${clientIp}`;

  const current = rateLimitStore.get(bucketKey);
  if (!current || current.resetAt <= now) {
    rateLimitStore.set(bucketKey, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return next();
  }

  if (current.count >= RATE_LIMIT_MAX_REQUESTS) {
    const retryAfterSec = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
    res.setHeader("Retry-After", String(retryAfterSec));
    return res.status(429).json({ error: "Too many requests. Please wait before retrying." });
  }

  current.count += 1;
  next();
}

app.use("/api/gemini", requireFirebaseAuth, rateLimitMiddleware);

// Lazily construct Gemini client only when configured
function getGeminiClient(): GoogleGenAI | null {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key || key === "MY_GEMINI_API_KEY" || key === "dummy_key") {
    return null;
  }
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function sanitizePromptText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

async function generateWithTimeout<T>(promise: Promise<T>, timeoutMs: number = GEMINI_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Upstream request timed out")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Help handle JSON parsing reliably from LLM outputs
function cleanAndParseJSON(text: string) {
  let raw = text.trim();
  if (raw.startsWith("```json")) {
    raw = raw.substring(7);
  }
  if (raw.endsWith("```")) {
    raw = raw.substring(0, raw.length - 3);
  }
  return JSON.parse(raw.trim());
}

// 1. Auto-Categorize Issue Route
app.post("/api/gemini/categorize", async (req: Request, res: Response) => {
  const title = sanitizePromptText(req.body?.title, 160);
  const description = sanitizePromptText(req.body?.description, 1500);
  if (!title && !description) {
    return res.status(400).json({ error: "Title or description is required." });
  }

  const ai = getGeminiClient();
  if (!ai) {
    return res.status(503).json({ error: "AI service is not configured.", fallback: true });
  }

  try {
    const prompt = `You are a professional civic issue classifier.
Given this issue title: ${JSON.stringify(title || "N/A")}
And description: ${JSON.stringify(description || "N/A")}

Classify into EXACTLY ONE category:
[Pothole, Garbage Overflow, Water Leakage, Street Light, Drainage, Infrastructure, Other]

Also determine the priority severity: [Low, Medium, High, Critical]

Return JSON only conforming to:
{
  "category": "category string",
  "priority": "priority string",
  "confidence": 95
}
Do not return any explanations or markdown wrappers. Must be plain JSON.`;

    const response = await generateWithTimeout(
      ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: prompt,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              category: { type: Type.STRING },
              priority: { type: Type.STRING },
              confidence: { type: Type.INTEGER },
            },
            required: ["category", "priority", "confidence"],
          },
        },
      })
    );

    res.json(cleanAndParseJSON(response.text || "{}"));
  } catch (error) {
    console.error("Gemini Categorization Error:", error);
    res.status(500).json({ error: "AI processing failed.", fallback: true });
  }
});

// 1.5. Suggest Department Route
app.post("/api/gemini/suggest-department", async (req: Request, res: Response) => {
  const title = sanitizePromptText(req.body?.title, 160);
  const description = sanitizePromptText(req.body?.description, 1500);
  if (!description && !title) {
    return res.status(400).json({ error: "Title or description is required." });
  }

  const ai = getGeminiClient();
  if (!ai) {
    return res.json({ suggestedDepartment: "Other" });
  }

  try {
    const prompt = `You are a civic department categorizer. Given the title ${JSON.stringify(title || "N/A")} and description ${JSON.stringify(description || "N/A")}, determine which department should handle this civic issue.
Choose EXACTLY ONE from this list:
[Sanitation, Roads, Utilities, Other]

Return JSON representing the choice matching:
{
  "suggestedDepartment": "DepartmentName"
}
Do not include any explanations, markdown code fences or wrappers. Return plain JSON only.`;

    const response = await generateWithTimeout(
      ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: prompt,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              suggestedDepartment: { type: Type.STRING },
            },
            required: ["suggestedDepartment"],
          },
        },
      })
    );

    res.json(cleanAndParseJSON(response.text || "{}"));
  } catch (error) {
    console.error("Gemini Suggested Department Error:", error);
    res.json({ suggestedDepartment: "Other" });
  }
});

// 2. Analyze Photo Route
app.post("/api/gemini/analyze-photo", async (req: Request, res: Response) => {
  const imageBase64 = typeof req.body?.imageBase64 === "string" ? req.body.imageBase64.trim() : "";
  if (!imageBase64 || imageBase64.length > 1_800_000 || !/^[A-Za-z0-9+/=\s]+$/.test(imageBase64)) {
    return res.status(400).json({ error: "Valid base64 image data (max ~1.3MB) is required." });
  }

  const ai = getGeminiClient();
  if (!ai) {
    return res.status(503).json({ error: "AI service is not configured." });
  }

  try {
    const imagePart = {
      inlineData: {
        mimeType: "image/jpeg",
        data: imageBase64,
      },
    };
    const textPart = {
      text: `Analyze this civic issue photo.
Identify: issue type category (must be Pothole, Garbage Overflow, Water Leakage, Street Light, Drainage, Infrastructure, Or Other), severity (must be Low, Medium, High, Critical), descriptive details, and estimated confidence.

Return JSON only in this format:
{
  "category": "Pothole",
  "priority": "High",
  "description": "Clear explanation of what was analyzed in the image",
  "confidence": 90
}`,
    };

    const response = await generateWithTimeout(
      ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: { parts: [imagePart, textPart] },
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              category: { type: Type.STRING },
              priority: { type: Type.STRING },
              description: { type: Type.STRING },
              confidence: { type: Type.INTEGER },
            },
            required: ["category", "priority", "description", "confidence"],
          },
        },
      })
    );

    res.json(cleanAndParseJSON(response.text || "{}"));
  } catch (error) {
    console.error("Gemini Vision Error:", error);
    res.status(500).json({ error: "AI image analysis failed." });
  }
});

// 3. Semantic Duplicate Check Route
app.post("/api/gemini/check-duplicates", async (req: Request, res: Response) => {
  const newIssue = req.body?.newIssue;
  const existingIssues = req.body?.existingIssues;
  if (!newIssue || !Array.isArray(existingIssues)) {
    return res.status(400).json({ error: "newIssue and existingIssues array are required." });
  }

  const ai = getGeminiClient();
  if (!ai) {
    return res.status(503).json({ error: "AI service is not configured." });
  }

  const safeNewIssue = {
    title: sanitizePromptText(newIssue.title, 160),
    description: sanitizePromptText(newIssue.description, 1000),
    category: sanitizePromptText(newIssue.category, 60),
  };
  const safeExisting = existingIssues.slice(0, 25).map((issue: any) => ({
    id: sanitizePromptText(String(issue?.id || ""), 80),
    title: sanitizePromptText(issue?.title, 160),
    description: sanitizePromptText(issue?.description, 600),
    category: sanitizePromptText(issue?.category, 60),
  }));

  try {
    const prompt = `New reported civic issue (JSON data):
${JSON.stringify(safeNewIssue)}

Existing nearby problems (JSON data):
${JSON.stringify(safeExisting)}

Determine if any existing issue describes the identical physical/structural problem.
Only return similarity if they are highly similar. Let the similarity_score be a value from 0 to 1.
Reasoning should explain why they are or are not identical.

Return JSON in this format:
{
  "duplicates": [
    { "id": "matched_issue_id", "similarity_score": 0.85, "reason": "Both describe the exact main road water-main leak at this specific junction" }
  ]
}
If there are no actual semantic duplicates, return:
{ "duplicates": [] }`;

    const response = await generateWithTimeout(
      ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: prompt,
        config: {
          responseMimeType: "application/json",
        },
      })
    );

    res.json(cleanAndParseJSON(response.text || '{"duplicates": []}'));
  } catch (error) {
    console.error("Gemini Duplicate Check Error:", error);
    res.status(500).json({ error: "Duplicate check failed." });
  }
});

// 4. Resolution Steps Route
app.post("/api/gemini/suggest-resolution", async (req: Request, res: Response) => {
  const category = sanitizePromptText(req.body?.category, 60) || "Civic Issue";
  const priority = sanitizePromptText(req.body?.priority, 30) || "Medium";
  const title = sanitizePromptText(req.body?.title, 160) || "N/A";
  const description = sanitizePromptText(req.body?.description, 1500) || "N/A";

  const ai = getGeminiClient();
  if (!ai) {
    return res.status(503).json({ error: "AI service is not configured." });
  }

  try {
    const prompt = `Generate a standard technical resolution blueprint for this reported civic problem (JSON input):
${JSON.stringify({ category, priority, title, description })}

Suggest steps that municipality field workers should execute to resolve this efficiently, estimated days to complete, and materials or crews required.

Respond with JSON only, matching this schema:
{
  "steps": ["Step 1 description", "Step 2 description", "Step 3 description"],
  "estimatedDays": 3,
  "resources": ["Crew of 3 cleaners", "Protective equipment", "Excavator"]
}`;

    const response = await generateWithTimeout(
      ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: prompt,
        config: {
          responseMimeType: "application/json",
        },
      })
    );

    res.json(cleanAndParseJSON(response.text || "{}"));
  } catch (error) {
    console.error("Gemini Suggest Resolution Error:", error);
    res.status(500).json({ error: "AI resolution recommendation failed." });
  }
});

// 5. Scan Duplicates for Array list Route
app.post("/api/gemini/scan-duplicates", async (req: Request, res: Response) => {
  const issues = req.body?.issues;
  if (!issues || !Array.isArray(issues)) {
    return res.status(400).json({ error: "Issues list is required." });
  }

  const ai = getGeminiClient();
  if (!ai) {
    return res.status(503).json({ error: "AI service is not configured." });
  }

  const safeIssues = issues.slice(0, 50).map((issue: any) => ({
    id: sanitizePromptText(String(issue?.id || ""), 80),
    title: sanitizePromptText(issue?.title, 160),
    description: sanitizePromptText(issue?.description, 500),
    category: sanitizePromptText(issue?.category, 60),
    lat: typeof issue?.lat === "number" ? Number(issue.lat.toFixed(5)) : null,
    lng: typeof issue?.lng === "number" ? Number(issue.lng.toFixed(5)) : null,
  }));

  try {
    const prompt = `You are a municipal records auditor. Given this collection of civic issue reports (JSON data), scan them to identify any pairs of duplicates representing the same physical location and issue category.

Collection:
${JSON.stringify(safeIssues)}

Identify duplicates and match them. Return JSON format conforming to:
{
  "duplicates": [
    {
      "primaryIssueId": "id_of_the_older_issue",
      "primaryIssueTitle": "title",
      "duplicateIssueId": "id_of_the_newer_duplicate_issue",
      "duplicateTitle": "title",
      "reason": "Specific reason why they are clones"
    }
  ]
}
If there are no duplicates, return: { "duplicates": [] }`;

    const response = await generateWithTimeout(
      ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: prompt,
        config: {
          responseMimeType: "application/json",
        },
      })
    );

    res.json(cleanAndParseJSON(response.text || '{"duplicates": []}'));
  } catch (error) {
    console.error("Duplicate scanning failed:", error);
    res.status(500).json({ error: "Duplicate scan failed." });
  }
});

// 6. Survey Insights Route
app.post("/api/gemini/survey-insights", async (req: Request, res: Response) => {
  const responses = req.body?.responses || req.body?.surveyData;
  if (!responses || !Array.isArray(responses)) {
    return res.status(400).json({ error: "Responses array is required." });
  }

  const ai = getGeminiClient();
  if (!ai) {
    return res.status(503).json({ error: "AI service is not configured." });
  }

  const safeResponses = responses.slice(0, 40).map((r: any) => ({
    city: sanitizePromptText(r?.city, 60),
    ageGroup: sanitizePromptText(r?.ageGroup, 30),
    issueFrequency: sanitizePromptText(r?.issueFrequency, 60),
    satisfaction: typeof r?.authoritySatisfaction === "number" ? r.authoritySatisfaction : null,
    suggestions: sanitizePromptText(r?.suggestions, 300),
  }));

  try {
    const prompt = `You are a civic analytics consultant. Analyze these citizen general satisfaction survey summaries (JSON data):
${JSON.stringify(safeResponses)}

Deliver continuous strategic text summaries, insights, overall satisfaction ratings, areas that are problematic, and suggestions to boost municipality efficiency.

Return a clean, conversational text summary representing:
- Overall citizen satisfaction level.
- Demographics overview (Age, City, App comfort level).
- Hardest hit locations and most recurring categories of civic issues.
- Priority dispatch checklists for municipal commissioners.`;

    const response = await generateWithTimeout(
      ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: prompt,
      })
    );

    res.json({ insights: response.text || "No insights returned." });
  } catch (error) {
    console.error("Gemini Survey Analytics Error:", error);
    res.status(500).json({ error: "Survey analysis failed." });
  }
});

// Serve frontend assets
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
  });
}

startServer();
