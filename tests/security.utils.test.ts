import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { escapeHTML, sanitizeImageSrc } from "../src/utils/sanitizer";
import { generateCSV } from "../src/utils/csvExporter";
import { validateComplaintInput } from "../src/utils/validation";
import { validateImageFile } from "../src/utils/fileValidation";
import { getAuthErrorMessage } from "../src/ErrorHandler";
import { resolveOfficialLocationDefaults } from "../src/constants/locations";

describe("Security Utility & Regression Tests", () => {
  describe("escapeHTML (XSS & Invisible Unicode Sanitization)", () => {
    it("neutralizes script tags, event-handler image tags, quotes, and ampersands", () => {
      expect(escapeHTML('<script>alert("xss")</script>')).toBe(
        "&lt;script&gt;alert(&quot;xss&quot;)&lt;&#x2F;script&gt;"
      );
      expect(escapeHTML("<img src=x onerror='alert(1)'> & test")).toBe(
        "&lt;img src=x onerror=&#39;alert(1)&#39;&gt; &amp; test"
      );
    });

    it("strips zero-width Unicode and RTL override characters", () => {
      expect(escapeHTML("Hello\u200B\uFEFF\u202EWorld")).toBe("HelloWorld");
    });
  });

  describe("sanitizeImageSrc", () => {
    it("allows valid https:// URLs and raster base64 data URLs (jpeg/jpg/png/webp)", () => {
      expect(sanitizeImageSrc("https://example.com/photo.jpg")).toBe(
        "https://example.com/photo.jpg"
      );
      expect(sanitizeImageSrc("data:image/jpeg;base64,/9j/4AAQSkZJRg==")).toBe(
        "data:image/jpeg;base64,/9j/4AAQSkZJRg=="
      );
      expect(sanitizeImageSrc("data:image/png;base64,iVBORw0KGgo=")).toBe(
        "data:image/png;base64,iVBORw0KGgo="
      );
      expect(sanitizeImageSrc("data:image/webp;base64,UklGRh4AAABXRUJQ")).toBe(
        "data:image/webp;base64,UklGRh4AAABXRUJQ"
      );
    });

    it("blocks javascript:, data:text/html, data:image/svg+xml, and http:// vectors", () => {
      expect(sanitizeImageSrc("javascript:alert(1)")).toBeNull();
      expect(sanitizeImageSrc("data:text/html;base64,PHNjcmlwdD4=")).toBeNull();
      expect(sanitizeImageSrc("data:image/svg+xml;base64,PHN2Zz4=")).toBeNull();
      expect(sanitizeImageSrc("http://insecure.example.com/img.png")).toBeNull();
      expect(sanitizeImageSrc("")).toBeNull();
      expect(sanitizeImageSrc(null)).toBeNull();
    });
  });

  describe("generateCSV (CSV Formula Injection Defense)", () => {
    it("prefixes formula cells (=, +, -, @, tab, CR) with a single quote while preserving finite numbers", () => {
      const csv = generateCSV(
        [
          {
            eqFormula: '=CMD|"/C calc"!A0',
            plusFormula: "+SUM(A1:A2)",
            minusFormula: " -2+3",
            atFormula: "@SUM(1,1)",
            tabFormula: "\t=1+1",
            crFormula: "\r=1+1",
            lat: 17.385,
            negCoord: -78.4867
          }
        ],
        [
          { key: "eqFormula", label: "Eq" },
          { key: "plusFormula", label: "Plus" },
          { key: "minusFormula", label: "Minus" },
          { key: "atFormula", label: "At" },
          { key: "tabFormula", label: "Tab" },
          { key: "crFormula", label: "CR" },
          { key: "lat", label: "Lat" },
          { key: "negCoord", label: "NegCoord" }
        ]
      );

      const dataRow = csv.replace(/^\uFEFF/, "").split("\r\n")[1];
      expect(dataRow).toContain("\"'=CMD|\"\"/C calc\"\"!A0\"");
      expect(dataRow).toContain("'+SUM(A1:A2)");
      expect(dataRow).toContain("' -2+3");
      expect(dataRow).toContain("'@SUM(1,1)");
      expect(dataRow).toContain("'\t=1+1");
      expect(dataRow).toContain("\"'\\r=1+1\"".replace("\\r", "\r"));
      expect(dataRow.endsWith(",17.385,-78.4867")).toBe(true);
    });
  });

  describe("validateComplaintInput", () => {
    const validTelanganaInput = {
      title: "Severe Pothole Near Junction",
      description: "Large crater on main road causing traffic disruption and hazards.",
      category: "Road Damage",
      priority: "High",
      landmark: "Near Jubilee Hills Checkpost",
      district: "Hyderabad",
      state: "Telangana",
      ulb: "HYDERABAD (GHMC)",
      latitude: 17.385,
      longitude: 78.4867
    };

    it("accepts valid Telangana and Andhra Pradesh reports", () => {
      expect(validateComplaintInput(validTelanganaInput).isValid).toBe(true);
      expect(
        validateComplaintInput({
          ...validTelanganaInput,
          state: "Andhra Pradesh",
          district: "Krishna",
          ulb: "VIJAYAWADA MUNICIPAL CORPORATION",
          latitude: 16.5062,
          longitude: 80.648
        }).isValid
      ).toBe(true);
    });

    it("rejects XSS / SQL payloads, out-of-range GPS coordinates, missing/blank states, and oversized fields", () => {
      expect(
        validateComplaintInput({
          ...validTelanganaInput,
          title: "<img src=x onerror=alert(1)> Flood"
        }).isValid
      ).toBe(false);

      expect(
        validateComplaintInput({
          ...validTelanganaInput,
          landmark: "javascript:alert(1)"
        }).isValid
      ).toBe(false);

      expect(
        validateComplaintInput({
          ...validTelanganaInput,
          description: "Overflow issue; DROP TABLE issues;"
        }).isValid
      ).toBe(false);

      expect(
        validateComplaintInput({
          ...validTelanganaInput,
          latitude: 120,
          longitude: 78.4867
        }).isValid
      ).toBe(false);

      expect(
        validateComplaintInput({
          ...validTelanganaInput,
          state: "   "
        }).isValid
      ).toBe(false);

      expect(
        validateComplaintInput({
          ...validTelanganaInput,
          title: "A".repeat(121)
        }).isValid
      ).toBe(false);

      expect(
        validateComplaintInput({
          ...validTelanganaInput,
          description: "B".repeat(1001)
        }).isValid
      ).toBe(false);

      expect(
        validateComplaintInput({
          ...validTelanganaInput,
          landmark: "C".repeat(201)
        }).isValid
      ).toBe(false);
    });
  });

  describe("validateImageFile (Magic Bytes, Size, Extension & MIME Verification)", () => {
    const originalImage = globalThis.Image;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;

    beforeEach(() => {
      URL.createObjectURL = vi.fn(() => "blob:mock-image-url");
      URL.revokeObjectURL = vi.fn();

      class MockImage {
        width = 800;
        height = 600;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_value: string) {
          queueMicrotask(() => {
            if (this.onload) this.onload();
          });
        }
      }
      (globalThis as any).Image = MockImage;
    });

    afterEach(() => {
      (globalThis as any).Image = originalImage;
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      vi.restoreAllMocks();
    });

    it("accepts valid JPEG, PNG, and WebP magic-byte buffers", async () => {
      const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
      const webpBytes = new Uint8Array([
        0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
        0x57, 0x45, 0x42, 0x50
      ]);

      expect((await validateImageFile(new File([jpegBytes], "road.jpg", { type: "image/jpeg" }))).isValid).toBe(true);
      expect((await validateImageFile(new File([pngBytes], "drain.png", { type: "image/png" }))).isValid).toBe(true);
      expect((await validateImageFile(new File([webpBytes], "light.webp", { type: "image/webp" }))).isValid).toBe(true);
    });

    it("rejects spoofed EXE/HTML content disguised as .jpg/.png, oversized files, and disallowed formats", async () => {
      const exeBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
      const htmlBytes = new TextEncoder().encode("<html><script>alert(1)</script></html>");
      const validJpegHeader = new Uint8Array(5 * 1024 * 1024 + 1024);
      validJpegHeader[0] = 0xff;
      validJpegHeader[1] = 0xd8;
      validJpegHeader[2] = 0xff;

      const spoofedExe = await validateImageFile(new File([exeBytes], "payload.jpg", { type: "image/jpeg" }));
      expect(spoofedExe.isValid).toBe(false);

      const spoofedHtml = await validateImageFile(new File([htmlBytes], "script.png", { type: "image/png" }));
      expect(spoofedHtml.isValid).toBe(false);

      const oversized = await validateImageFile(new File([validJpegHeader], "huge.jpg", { type: "image/jpeg" }));
      expect(oversized.isValid).toBe(false);

      const svgFile = await validateImageFile(new File([htmlBytes], "vector.svg", { type: "image/svg+xml" }));
      expect(svgFile.isValid).toBe(false);

      const doubleExt = await validateImageFile(new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "photo.png.exe.jpg", { type: "image/jpeg" }));
      expect(doubleExt.isValid).toBe(false);
    });
  });

  describe("getAuthErrorMessage (Anti-Enumeration & Error Masking)", () => {
    it("unifies user-not-found, wrong-password, and invalid-credential messages", () => {
      const expected = "Invalid email or password.";
      expect(getAuthErrorMessage({ code: "auth/user-not-found" })).toBe(expected);
      expect(getAuthErrorMessage({ code: "auth/wrong-password" })).toBe(expected);
      expect(getAuthErrorMessage({ code: "auth/invalid-credential" })).toBe(expected);
    });

    it("maps Firestore permission-denied cleanly without masking root cause", () => {
      const msg = getAuthErrorMessage({ code: "permission-denied" });
      expect(msg).toContain("Permission denied");
    });

    it("masks arbitrary internal exceptions without exposing raw message strings", () => {
      const msg = getAuthErrorMessage(new Error("INTERNAL_DB_SECRET_STACK_TRACE"));
      expect(msg).toBe("An unexpected error occurred. Please try again.");
      expect(msg).not.toContain("INTERNAL_DB_SECRET_STACK_TRACE");
    });
  });

  describe("resolveOfficialLocationDefaults", () => {
    it("returns valid AP and TS defaults without legacy Mumbai or Delhi references", () => {
      const ap = resolveOfficialLocationDefaults("Andhra Pradesh");
      expect(ap.state).toBe("Andhra Pradesh");
      expect(ap.district).toBe("Krishna");
      expect(ap.ulb).toBe("VIJAYAWADA MUNICIPAL CORPORATION");
      expect(JSON.stringify(ap)).not.toMatch(/Mumbai|Delhi/i);

      const ts = resolveOfficialLocationDefaults("Telangana");
      expect(ts.state).toBe("Telangana");
      expect(ts.district).toBe("Hyderabad");
      expect(ts.ulb).toBe("HYDERABAD (GHMC)");
      expect(JSON.stringify(ts)).not.toMatch(/Mumbai|Delhi/i);
    });
  });
});
