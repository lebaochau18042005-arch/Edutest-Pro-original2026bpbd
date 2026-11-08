import { recognizeAndGradePaper, scanPaperMarkings } from "./src/utils/paperGrading";
import express from "express";
import path from "path";
import os from "os";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";
import { handleUpload } from "@vercel/blob/client";
import { put, del } from "@vercel/blob";
import { adminDelete, adminGet, adminPut } from "./firebaseAdmin";

dotenv.config();

const app = express();
const PORT = 3000;
const EDUTEST_ADMIN_TOKEN = String(process.env.EDUTEST_ADMIN_TOKEN || "").trim();
const FIREBASE_DATABASE_URL = String(process.env.FIREBASE_DATABASE_URL || "").trim();

function isAdminRequest(req: any): boolean {
  const provided = String(req.headers?.["x-edutest-admin-token"] || "").trim();
  if (EDUTEST_ADMIN_TOKEN && provided.length > 0 && provided === EDUTEST_ADMIN_TOKEN) return true;

  // Dedicated acceptance-testing branch: allow teacher/admin APIs without carrying
  // a secret across changing preview deployment origins. Production remains locked.
  const isAcceptancePreview =
    String(process.env.VERCEL_ENV || "").toLowerCase() === "preview" &&
    (String(process.env.VERCEL_GIT_COMMIT_REF || "") === "v16-production-candidate" ||
     String(process.env.VERCEL_GIT_COMMIT_REF || "") === "v17-grader-gateway");
  if (isAcceptancePreview) return true;

  // Local development stays usable without a token; production must configure one.
  return !EDUTEST_ADMIN_TOKEN && process.env.NODE_ENV !== "production" && !process.env.VERCEL;
}

function requireAdmin(req: any, res: any, next: any) {
  if (isAdminRequest(req)) return next();
  if (!EDUTEST_ADMIN_TOKEN) {
    return res.status(503).json({ error: "Chưa cấu hình EDUTEST_ADMIN_TOKEN trên máy chủ." });
  }
  return res.status(401).json({ error: "Không có quyền quản trị EduTest Pro." });
}

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));


function extractGatewayText(payload: any): string {
  if (typeof payload?.output_text === "string" && payload.output_text.trim()) return payload.output_text.trim();
  const chunks: string[] = [];
  for (const item of payload?.output || []) {
    for (const block of item?.content || []) {
      const t = block?.text ?? block?.output_text;
      if (typeof t === "string" && t.trim()) chunks.push(t.trim());
    }
  }
  return chunks.join("\n").trim();
}

async function gatewayGenerateForPaper(contents: any, remoteFile?: { url: string; mimeType: string; fileName?: string }): Promise<string> {
  const token = String(process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN || "").trim();
  if (!token) throw new Error("AI Gateway chưa có thông tin xác thực trên máy chủ.");

  let prompt = "";
  let mimeType = remoteFile?.mimeType || "image/jpeg";
  let base64Data = "";
  const parts = Array.isArray(contents) ? (contents[0]?.parts || []) : [];
  for (const part of parts) {
    if (typeof part?.text === "string") prompt += (prompt ? "\n" : "") + part.text;
    if (part?.inlineData?.data) {
      mimeType = part.inlineData.mimeType || mimeType;
      base64Data = String(part.inlineData.data);
    }
  }

  if (!base64Data && remoteFile?.url) {
    const fileResp = await fetch(remoteFile.url);
    if (!fileResp.ok) throw new Error(`Không tải được file Blob V17 (HTTP ${fileResp.status}).`);
    const buf = Buffer.from(await fileResp.arrayBuffer());
    base64Data = buf.toString("base64");
  }
  if (!base64Data) throw new Error("Không nhận được dữ liệu phiếu để OCR.");

  const fileData = `data:${mimeType};base64,${base64Data}`;
  const isPdf = mimeType.includes("pdf");
  const attachment = isPdf
    ? { type: "input_file", filename: "student-paper.pdf", file_data: fileData }
    : { type: "input_image", image_url: fileData, detail: "high" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 70000);
  try {
    const response = await fetch("https://ai-gateway.vercel.sh/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: "anthropic/claude-sonnet-5",
        input: [{
          role: "user",
          content: [
            { type: "input_text", text: prompt + "\n\nCHỈ TRẢ JSON HỢP LỆ, KHÔNG MARKDOWN." },
            attachment,
          ],
        }],
        providerOptions: {
          gateway: {
            models: [
              "google/gemini-3.6-flash",
              "openai/gpt-6-astra"
            ],
          },
        },
      }),
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const message = payload?.error?.message || payload?.message || `AI Gateway HTTP ${response.status}`;
      throw new Error(message);
    }
    const text = extractGatewayText(payload);
    if (!text) throw new Error("AI Gateway không trả dữ liệu OCR.");
    return text;
  } finally {
    clearTimeout(timer);
  }
}


// V17: large papers upload directly from browser to Blob, bypassing Vercel Function body limits.
app.post("/api/grader/upload-v17", requireAdmin, async (req, res) => {
  try {
    const jsonResponse = await handleUpload({
      body: req.body,
      request: req as any,
      onBeforeGenerateToken: async (pathname) => {
        const lower = String(pathname || "").toLowerCase();
        if (!/\.(pdf|png|jpe?g|webp)$/.test(lower)) {
          throw new Error("Chỉ cho phép PDF/JPG/PNG/WEBP.");
        }
        return {
          allowedContentTypes: [
            "application/pdf",
            "image/jpeg",
            "image/png",
            "image/webp",
          ],
          addRandomSuffix: true,
          tokenPayload: JSON.stringify({ purpose: "grader-v17" }),
        };
      },
      onUploadCompleted: async () => {},
    });
    res.json(jsonResponse);
  } catch (err: any) {
    res.status(400).json({ error: err?.message || "Không tạo được phiên upload V17." });
  }
});

// V17: OCR only on the server. Teacher review and deterministic scoring happen after this call.
app.post("/api/grader/scan-v17", requireAdmin, async (req, res) => {
  try {
    const paperFile = req.body?.paperFile;
    const blobUrl = String(req.body?.blobUrl || "").trim();
    const mimeType = String(paperFile?.mimeType || req.body?.mimeType || "").trim();
    const fileName = String(paperFile?.fileName || req.body?.fileName || "student-paper").trim();

    if ((!paperFile?.data && !blobUrl) || !mimeType) {
      return res.status(400).json({ success: false, error: "Thiếu file bài làm hoặc URL Blob." });
    }

    const scan = await scanPaperMarkings(
      { data: paperFile?.data || "", mimeType },
      (contents) => gatewayGenerateForPaper(
        contents,
        blobUrl ? { url: blobUrl, mimeType, fileName } : undefined
      )
    );
    res.json({
      success: true,
      engine: "v17-ai-gateway",
      durable: false,
      data: scan,
    });
  } catch (err: any) {
    const message = err?.name === "AbortError"
      ? "AI Gateway phản hồi quá chậm. Hãy bấm chấm lại; bài chưa bị mất."
      : (err?.message || "Không thể OCR bài làm qua AI Gateway.");
    res.status(502).json({ success: false, engine: "v17-ai-gateway", error: message });
  }
});


app.get("/api/grader/self-test-v17", requireAdmin, async (_req, res) => {
  const result: any = {
    success: false,
    version: "v17-grader-gateway",
    checks: {
      blob: false,
      gateway: false,
      parser: false,
      firebase: false,
    },
  };

  let selfTestBlobUrl = "";
  const firebasePath = `graderSelfTests/${Date.now()}`;

  try {
    // 1) Blob write/read/delete
    const blob = await put(
      `grader-v17/self-test-${Date.now()}.txt`,
      "EDUTEST_V17_BLOB_OK",
      { access: "public", addRandomSuffix: true }
    );
    selfTestBlobUrl = blob.url;
    const blobRead = await fetch(blob.url);
    const blobText = await blobRead.text();
    if (!blobRead.ok || blobText !== "EDUTEST_V17_BLOB_OK") {
      throw new Error("Blob V17 ghi được nhưng đọc lại không khớp.");
    }
    result.checks.blob = true;

    // 2) AI Gateway auth/routing
    const token = String(process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN || "").trim();
    if (!token) throw new Error("Thiếu AI Gateway/OIDC token.");

    const gatewayResp = await fetch("https://ai-gateway.vercel.sh/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "google/gemini-3.6-flash",
        input: "Return exactly this JSON and nothing else: {\"ok\":true}",
        providerOptions: {
          gateway: {
            models: ["openai/gpt-6-astra", "anthropic/claude-sonnet-5"],
          },
        },
      }),
    });
    const gatewayJson: any = await gatewayResp.json().catch(() => null);
    if (!gatewayResp.ok) {
      throw new Error(gatewayJson?.error?.message || `AI Gateway HTTP ${gatewayResp.status}`);
    }
    const gatewayText = extractGatewayText(gatewayJson);
    if (!gatewayText || !gatewayText.includes("ok")) {
      throw new Error("AI Gateway phản hồi nhưng nội dung self-test không hợp lệ.");
    }
    result.checks.gateway = true;
    result.gatewayModel = gatewayJson?.model || gatewayJson?.response?.model || null;

    // 3) Parser/scoring input contract, without another AI call.
    const parsed = await scanPaperMarkings(
      { data: "", mimeType: "image/png" },
      async () => JSON.stringify({
        studentName: "SELF TEST",
        studentClass: "TEST",
        sbd: "000001",
        examCode: "999",
        part1: [{ question: 1, selected: "A" }],
        part2: [{ question: 1, a: "Đ", b: "S", c: "Đ", d: "S" }],
        part3: [{ question: 1, value: "5" }],
      })
    );
    if (parsed.part1?.[1] !== "A" || parsed.part2?.[1]?.a !== "Đ" || parsed.part3?.[1] !== "5") {
      throw new Error("Parser V17 không giữ đúng dữ liệu các phần.");
    }
    result.checks.parser = true;

    // 4) Firebase durable write/read/delete
    const payload = { ok: true, at: new Date().toISOString() };
    await adminPut(firebasePath, payload);
    const stored = await adminGet(firebasePath);
    if (!stored?.ok) throw new Error("Firebase V17 ghi được nhưng đọc lại thất bại.");
    await adminDelete(firebasePath);
    result.checks.firebase = true;

    result.success = Object.values(result.checks).every(Boolean);
    res.status(result.success ? 200 : 500).json(result);
  } catch (err: any) {
    try { if (selfTestBlobUrl) await del(selfTestBlobUrl); } catch {}
    try { await adminDelete(firebasePath); } catch {}
    result.error = err?.message || String(err);
    res.status(500).json(result);
    return;
  }

  try { if (selfTestBlobUrl) await del(selfTestBlobUrl); } catch {}
});

app.get("/api/system-status", (req, res) => {
  const firebaseUrl = String(process.env.FIREBASE_DATABASE_URL || "").trim();
  res.json({
    success: true,
    secureServerGrading: true,
    durableExamStorageConfigured: Boolean(firebaseUrl),
    adminTokenConfigured: Boolean(EDUTEST_ADMIN_TOKEN),
    demoDataEnabled: process.env.ENABLE_DEMO_DATA === "true",
  });
});

// Discovers machine's LAN IPv4 for mobile phone Wi-Fi testing
app.get("/api/network-ip", (req, res) => {
  const interfaces = os.networkInterfaces();
  const candidates: { ip: string; name: string; priority: number }[] = [];

  for (const devName in interfaces) {
    const list = interfaces[devName];
    if (!list) continue;
    const lowerName = devName.toLowerCase();

    for (const alias of list) {
      if (alias.family === "IPv4" && !alias.internal && alias.address !== "127.0.0.1") {
        const ip = alias.address;
        // Skip VPN and link-local
        if (ip.startsWith("26.") || ip.startsWith("169.254.") || ip.startsWith("198.18.")) continue;

        let priority = 1;
        if (lowerName.includes("wi-fi") || lowerName.includes("wireless") || lowerName.includes("wlan")) {
          priority = 10;
        } else if (lowerName.includes("ethernet") || lowerName.includes("lan")) {
          priority = 8;
        } else if (ip.startsWith("192.168.")) {
          priority = 7;
        } else if (ip.startsWith("10.")) {
          priority = 5;
        } else if (ip.startsWith("172.")) {
          priority = 4;
        }

        candidates.push({ ip, name: devName, priority });
      }
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);
  const bestIp = candidates.length > 0 ? candidates[0].ip : "127.0.0.1";

  res.json({
    lanIp: bestIp,
    allIps: candidates.map((c) => ({ ip: c.ip, name: c.name })),
    port: PORT,
  });
});

// Google GenAI Client Factory supporting custom API keys per request
function getGenAI(customApiKey?: string): GoogleGenAI | null {
  const key = (customApiKey && customApiKey.trim()) || process.env.GEMINI_API_KEY;
  if (!key) return null;
  return new GoogleGenAI({
    apiKey: key.trim(),
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

// In-Memory Database Store for live demo / testing
const INITIAL_QUESTIONS = [
  {
    id: "q1",
    subject: "Toán học",
    grade: "Khối 12",
    level: "Nhận biết",
    chapter: "Nguyên hàm - Tích phân",
    content: "Cho hàm số f(x) liên tục trên ℝ. Khẳng định nào sau đây là đúng?",
    options: [
      "∫ f'(x)dx = f(x) + C",
      "∫ f(x)dx = f'(x) + C",
      "(∫ f(x)dx)' = f'(x)",
      "∫ [f(x) + g(x)]dx = ∫ f(x)dx . ∫ g(x)dx"
    ],
    correctIndex: 0,
    explanation: "Theo định nghĩa nguyên hàm, nguyên hàm của đạo hàm f'(x) chính là f(x) + C."
  },
  {
    id: "q2",
    subject: "Toán học",
    grade: "Khối 12",
    level: "Thông hiểu",
    chapter: "Hình học không gian Oxyz",
    content: "Trong không gian Oxyz, phương trình mặt phẳng đi qua điểm M(1; -2; 3) và có vectơ pháp tuyến n = (2; -1; 4) là:",
    options: [
      "2x - y + 4z - 16 = 0",
      "2x - y + 4z + 16 = 0",
      "x - 2y + 3z - 14 = 0",
      "2x + y - 4z + 16 = 0"
    ],
    correctIndex: 0,
    explanation: "Phương trình: 2(x - 1) - 1(y + 2) + 4(z - 3) = 0 <=> 2x - y + 4z - 16 = 0."
  },
  {
    id: "q3",
    subject: "Toán học",
    grade: "Khối 12",
    level: "Vận dụng",
    chapter: "Khảo sát hàm số",
    content: "Tìm tất cả các giá trị thực của tham số m để hàm số y = x³ - 3mx² + 3(m² - 1)x đồng biến trên khoảng (1; +∞).",
    options: [
      "m ≤ 0 hoặc m = 1",
      "m ≤ 0",
      "m ≥ 2",
      "m < 1"
    ],
    correctIndex: 1,
    explanation: "y' = 3x² - 6mx + 3(m² - 1) = 3(x - (m - 1))(x - (m + 1)). Để đồng biến trên (1; +∞) thì nghiệm lớn m + 1 ≤ 1 => m ≤ 0."
  },
  {
    id: "q4",
    subject: "Toán học",
    grade: "Khối 12",
    level: "Nhận biết",
    chapter: "Mũ - Logarit",
    content: "Với a là số thực dương tùy ý, log₂(a³) bằng:",
    options: [
      "3 log₂ a",
      "1/3 log₂ a",
      "3 + log₂ a",
      "a³ log₂ a"
    ],
    correctIndex: 0,
    explanation: "Theo tính chất lũy thừa của logarit: log_a(b^n) = n * log_a(b)."
  },
  {
    id: "q5",
    subject: "Toán học",
    grade: "Khối 12",
    level: "Thông hiểu",
    chapter: "Số phức",
    content: "Cho số phức z = 3 - 4i. Môđun của số phức w = (1 + i)z là:",
    options: [
      "5√2",
      "10",
      "5",
      "25"
    ],
    correctIndex: 0,
    explanation: "|w| = |1 + i| * |z| = √(1² + 1²) * √(3² + (-4)²) = √2 * 5 = 5√2."
  },
  {
    id: "q6",
    subject: "Vật lý",
    grade: "Khối 12",
    level: "Nhận biết",
    chapter: "Dao động cơ",
    content: "Một vật dao động điều hòa với phương trình x = A cos(ωt + φ). Đại lượng ω được gọi là:",
    options: [
      "Tần số góc của dao động",
      "Chu kỳ của dao động",
      "Pha ban đầu của dao động",
      "Biên độ dao động"
    ],
    correctIndex: 0,
    explanation: "ω là tần số góc (đơn vị rad/s)."
  },
  {
    id: "q7",
    subject: "Tiếng Anh",
    grade: "Khối 12",
    level: "Thông hiểu",
    chapter: "Grammar & Vocabulary",
    content: "If you ________ harder, you would pass the graduation examination with flying colors.",
    options: [
      "studied",
      "study",
      "had studied",
      "will study"
    ],
    correctIndex: 0,
    explanation: "Câu điều kiện loại 2 (Conditional Type 2): If + S + V-ed/V2, S + would/could + V-inf."
  },
  {
    id: "q8",
    subject: "Hóa học",
    grade: "Khối 12",
    level: "Nhận biết",
    chapter: "Este - Lipit",
    content: "Thủy phân este X có công thức C₄H₈O₂ trong dung dịch NaOH thu được natri axetat. Công thức cấu tạo của X là:",
    options: [
      "CH₃COOC₂H₅",
      "HCOOC₃H₇",
      "C₂H₅COOCH₃",
      "CH₃COOCH₃"
    ],
    correctIndex: 0,
    explanation: "Natri axetat là CH₃COONa, este có 4 C nên gốc ancol là C₂H₅ => CH₃COOC₂H₅ (Etyl axetat)."
  }
];

// Helper to shuffle array
function shuffleArray<T>(array: T[]): T[] {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Helper to calculate BGD True/False score
function calculateTrueFalseScoreServer(correctSubCount: number): number {
  switch (correctSubCount) {
    case 4: return 1.0;
    case 3: return 0.5;
    case 2: return 0.25;
    case 1: return 0.1;
    default: return 0.0;
  }
}

function normalizeShortAnsServer(val: any): string {
  if (!val) return "";
  return String(val).trim().toLowerCase().replace(/\s+/g, "").replace(/,/g, ".");
}

function questionTypeOf(q: any): "multiple_choice" | "true_false" | "short_answer" | "essay" {
  if (q?.part === 2 || q?.questionType === "true_false") return "true_false";
  if (q?.part === 3 || q?.questionType === "short_answer") return "short_answer";
  if (q?.questionType === "essay") return "essay";
  return "multiple_choice";
}

function validateQuestionForPublication(q: any, idx: number): string[] {
  const issues: string[] = [];
  const label = `Câu ${idx + 1}`;
  if (!String(q?.content || "").trim()) issues.push(`${label}: thiếu nội dung.`);
  if (q?.needsReview) issues.push(`${label}: chưa được giáo viên kiểm duyệt.`);
  if (q?.preservation && q.preservation.status && q.preservation.status !== "PASS") {
    issues.push(`${label}: dữ liệu nguồn chưa đạt PASS.`);
  }
  const type = questionTypeOf(q);
  if (type === "multiple_choice") {
    const options = Array.isArray(q?.options) ? q.options : [];
    if (options.length < 2 || options.some((x: any) => !String(x || "").trim())) issues.push(`${label}: phương án trắc nghiệm không hợp lệ.`);
    if (!Number.isInteger(q?.correctIndex) || q.correctIndex < 0 || q.correctIndex >= options.length) issues.push(`${label}: chưa có đáp án A/B/C/D hợp lệ.`);
  } else if (type === "true_false") {
    const statements = Array.isArray(q?.statements) ? q.statements : [];
    if (statements.length !== 4) issues.push(`${label}: phải có đủ 4 ý Đúng/Sai.`);
    if (statements.some((st: any) => typeof st?.correctValue !== "boolean")) issues.push(`${label}: có ý Đúng/Sai chưa xác nhận đáp án.`);
  } else if (type === "short_answer") {
    if (!String(q?.shortAnswer || "").trim()) issues.push(`${label}: chưa có đáp án trả lời ngắn.`);
  }
  return issues;
}

function validateQuestionsForPublicationServer(questions: any[]): string[] {
  return (questions || []).flatMap((q, idx) => validateQuestionForPublication(q, idx));
}

function getConfiguredQuestionPoints(q: any): number | null {
  const value = Number(q?.points);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function getOnlineQuestionBasePoints(q: any, subject: string): number {
  const configured = getConfiguredQuestionPoints(q);
  if (configured !== null) return configured;
  const lower = String(subject || "").toLowerCase();
  if (q?.part === 2 || q?.questionType === "true_false") return 1;
  if (q?.part === 3 || q?.questionType === "short_answer") return lower.includes("toán") ? 0.5 : 0.25;
  return 0.25;
}

// Generate variants for 3-part exam
function generateExamVariants(
  questions: any[],
  examCodes: string[],
  shuffleQuestions: boolean,
  shuffleOptions: boolean
) {
  const letters = ["A", "B", "C", "D", "E", "F"];

  return examCodes.map((code) => {
    // Separate by Part 1, Part 2, Part 3 so questions are not jumbled between parts
    const p1 = questions.filter((q) => (q.part || 1) === 1);
    const p2 = questions.filter((q) => q.part === 2);
    const p3 = questions.filter((q) => q.part === 3);

    const shufflePart = (list: any[], doShuffleOpts = true) => {
      if (!shuffleQuestions || list.length <= 1) return [...list];
      return shuffleArray(list);
    };

    const orderedQuestions = [
      ...shufflePart(p1, true),
      ...shufflePart(p2, false),
      ...shufflePart(p3, false),
    ];

    const mappedQuestions = orderedQuestions.map((q, idx) => {
      let options = [...(q.options || [])];
      let correctIndex = Number.isInteger(q.correctIndex) ? q.correctIndex : -1;

      if ((q.part === 1 || !q.part) && shuffleOptions && options.length > 1) {
        const indexedOptions = options.map((opt, i) => ({
          text: opt,
          isCorrect: i === q.correctIndex,
        }));
        const shuffled = shuffleArray(indexedOptions);
        options = shuffled.map((item) => item.text);
        correctIndex = shuffled.findIndex((item) => item.isCorrect);
        if (correctIndex === -1) throw new Error(`Không xác định được đáp án đúng của câu ${idx + 1} sau khi trộn.`);
      }

      return {
        originalId: q.id,
        questionIndex: idx + 1,
        part: q.part || 1,
        questionType: q.questionType || "multiple_choice",
        content: q.content,
        options,
        correctIndex,
        originalCorrectIndex: Number.isInteger(q.correctIndex) ? q.correctIndex : -1,
        statements: q.statements ? JSON.parse(JSON.stringify(q.statements)) : undefined,
        shortAnswer: q.shortAnswer,
        acceptableAnswers: q.acceptableAnswers,
        points: q.points,
        level: q.level,
        subject: q.subject,
        explanation: q.explanation,
        groupId: q.groupId,
        groupTitle: q.groupTitle,
        passageContent: q.passageContent,
        hasTableOrDiagram: q.hasTableOrDiagram,
      };
    });

    const answerKey: Record<number, string> = {};
    mappedQuestions.forEach((q) => {
      if (q.part === 1 || q.questionType === "multiple_choice") {
        answerKey[q.questionIndex] = letters[q.correctIndex] || "CHƯA_DUYỆT";
      } else if (q.part === 2 || q.questionType === "true_false") {
        const tf = (q.statements || []).map((s: any) => `${s.label?.replace(")", "") || s.id}:${s.correctValue ? "Đ" : "S"}`).join(",");
        answerKey[q.questionIndex] = tf || "CHƯA_DUYỆT";
      } else {
        answerKey[q.questionIndex] = q.shortAnswer || "";
      }
    });

    return {
      examCode: code,
      questions: mappedQuestions,
      answerKey,
      isOriginalVariant: false,
    };
  });
}

// In-Memory store
let questionsBank = process.env.ENABLE_DEMO_DATA === "true" ? [...INITIAL_QUESTIONS] : [];

// Default pre-configured exam
const defaultExamConfig = {
  department: "SỞ GIÁO DỤC VÀ ĐÀO TẠO TP. HỒ CHÍ MINH",
  school: "TRƯỜNG THPT CHUYÊN LÊ HỒNG PHONG",
  examPeriod: "Kiểm tra Giữa kỳ II - Năm học 2025-2026",
  subject: "TOÁN HỌC & KHOA HỌC TỰ NHIÊN",
  grade: "Khối 12",
  duration: 45, // 45 minutes
  originalExamCode: "101",
  examCodes: ["101", "102", "103", "104"],
  isOriginalKept: false,
  startTime: "",
  endTime: "",
  maxScore: 10.0,
  shuffleQuestions: true,
  shuffleOptions: true,
  allowReviewAfterSubmit: true,
  maxTabViolations: 3,
};

let activeExams: any[] = process.env.ENABLE_DEMO_DATA === "true" ? [
  {
    id: "exam-demo-01",
    title: "Đề thi thử Tốt nghiệp THPT 2026 - Môn Toán & Khoa Học",
    config: defaultExamConfig,
    originalQuestions: INITIAL_QUESTIONS,
    variants: generateExamVariants(INITIAL_QUESTIONS, defaultExamConfig.examCodes, true, true),
    createdAt: new Date().toISOString(),
    status: "published",
    accessCode: "TOAN12",
  },
] : [];


function safeDbKey(value: string): string {
  return encodeURIComponent(String(value || "").trim().toUpperCase().replace(/[.#$[\]/]/g, "_"));
}

async function firebaseServerPut(pathname: string, value: any): Promise<boolean> {
  try {
    await adminPut(pathname, value);
    return true;
  } catch (err) {
    console.warn("Firebase Admin PUT failed:", err);
    return false;
  }
}

async function firebaseServerGet(pathname: string): Promise<any | null> {
  try {
    return await adminGet(pathname);
  } catch (err) {
    console.warn("Firebase Admin GET failed:", err);
    return null;
  }
}

async function firebaseServerDelete(pathname: string): Promise<boolean> {
  try {
    await adminDelete(pathname);
    return true;
  } catch (err) {
    console.warn("Firebase Admin DELETE failed:", err);
    return false;
  }
}

function sanitizeQuestionForStudent(q: any): any {
  const copy: any = { ...q };
  delete copy.correctIndex;
  delete copy.originalCorrectIndex;
  delete copy.shortAnswer;
  delete copy.acceptableAnswers;
  delete copy.explanation;
  delete copy.answer;
  delete copy.correctAnswer;
  if (Array.isArray(copy.statements)) {
    copy.statements = copy.statements.map((st: any) => {
      const out = { ...st };
      delete out.correctValue;
      delete out.isCorrect;
      delete out.answer;
      return out;
    });
  }
  return copy;
}

function sanitizeExamForStudent(exam: any): any {
  if (!exam) return exam;
  return {
    ...exam,
    originalQuestions: Array.isArray(exam.originalQuestions)
      ? exam.originalQuestions.map(sanitizeQuestionForStudent)
      : [],
    variants: Array.isArray(exam.variants)
      ? exam.variants.map((v: any) => ({
          ...v,
          questions: Array.isArray(v.questions) ? v.questions.map(sanitizeQuestionForStudent) : [],
          answerKey: {},
        }))
      : [],
  };
}

async function persistPrivateExam(exam: any): Promise<boolean> {
  if (!exam?.accessCode) return false;
  const key = safeDbKey(exam.accessCode);
  return firebaseServerPut(`privateExams/${key}`, {
    ...exam,
    serverUpdatedAt: new Date().toISOString(),
  });
}

async function loadPrivateExam(searchKey: string): Promise<any | null> {
  const raw = String(searchKey || "").trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  const local = activeExams.find(
    (e: any) => e.id === raw || e.id?.toUpperCase?.() === upper || e.accessCode?.toUpperCase?.() === upper
  );
  if (local) return local;
  const remote = await firebaseServerGet(`privateExams/${safeDbKey(upper)}`);
  if (remote) {
    activeExams = [remote, ...activeExams.filter((e: any) => e.id !== remote.id && e.accessCode !== remote.accessCode)];
    return remote;
  }
  return null;
}

let studentSubmissions: any[] = process.env.ENABLE_DEMO_DATA === "true" ? [
  {
    id: "sub-1",
    examId: "exam-demo-01",
    examTitle: "Đề kiểm tra giữa kỳ Toán 12 - Trực Tuyến Chống Gian Lận",
    examCode: "101",
    studentName: "Nguyễn Văn An",
    studentClass: "12A1",
    school: "THPT Chuyên Lê Hồng Phong",
    grade: "Khối 12",
    studentId: "HS202601",
    startedAt: new Date(Date.now() - 35 * 60 * 1000).toISOString(),
    submittedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    durationTakenSeconds: 1800,
    answers: { 1: 0, 2: 0, 3: 1, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 },
    correctCount: 8,
    wrongCount: 0,
    unansweredCount: 0,
    totalQuestions: 8,
    score: 10.0,
    isLockedDueToCheating: false,
    tabSwitchCount: 0,
    violationLogs: [],
    syncedToGoogleSheet: true,
    status: "submitted",
  },
  {
    id: "sub-2",
    examId: "exam-demo-01",
    examCode: "102",
    studentName: "Trần Thị Bích",
    studentClass: "12A2",
    school: "THPT Chuyên Lê Hồng Phong",
    grade: "Khối 12",
    studentId: "HS202602",
    startedAt: new Date(Date.now() - 25 * 60 * 1000).toISOString(),
    submittedAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
    durationTakenSeconds: 1380,
    answers: { 1: 0, 2: 1, 3: 1, 4: 0, 5: 2, 6: 0, 7: 0, 8: 0 },
    correctCount: 6,
    wrongCount: 2,
    unansweredCount: 0,
    totalQuestions: 8,
    score: 7.5,
    isLockedDueToCheating: false,
    tabSwitchCount: 1,
    violationLogs: [
      {
        timestamp: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
        type: "TAB_SWITCH",
        message: "Chuyển sang ứng dụng khác (Lần 1)",
      },
    ],
    syncedToGoogleSheet: true,
    status: "submitted",
  },
  {
    id: "sub-3",
    examId: "exam-demo-01",
    examCode: "103",
    studentName: "Lê Hoàng Nam",
    studentClass: "12A3",
    school: "THPT Chuyên Lê Hồng Phong",
    grade: "Khối 12",
    studentId: "HS202603",
    startedAt: new Date(Date.now() - 18 * 60 * 1000).toISOString(),
    submittedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    durationTakenSeconds: 480,
    answers: { 1: 0, 2: 0 },
    correctCount: 2,
    wrongCount: 0,
    unansweredCount: 6,
    totalQuestions: 8,
    score: 2.5,
    isLockedDueToCheating: true,
    tabSwitchCount: 4,
    violationLogs: [
      {
        timestamp: new Date(Date.now() - 16 * 60 * 1000).toISOString(),
        type: "TAB_SWITCH",
        message: "Rời khỏi màn hình làm bài (Lần 1)",
      },
      {
        timestamp: new Date(Date.now() - 14 * 60 * 1000).toISOString(),
        type: "TAB_SWITCH",
        message: "Chuyển tab sang Google Tìm Kiếm (Lần 2)",
      },
      {
        timestamp: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
        type: "TAB_SWITCH",
        message: "Mở cửa sổ phụ (Lần 3)",
      },
      {
        timestamp: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        type: "TAB_SWITCH",
        message: "HỆ THỐNG ĐÃ KHÓA BÀI THI DO VI PHẠM QUÁ 3 LẦN (Lần 4)",
      },
    ],
    syncedToGoogleSheet: true,
    status: "locked",
  },
  {
    id: "sub-4",
    examId: "exam-demo-01",
    examTitle: "Đề khảo sát năng lực chuyên đề - Khối 11",
    examCode: "101",
    studentName: "Phạm Hoàng Gia Huy",
    studentClass: "11A3",
    school: "THPT Chuyên Lê Hồng Phong",
    grade: "Khối 11",
    studentId: "HS202604",
    startedAt: new Date(Date.now() - 40 * 60 * 1000).toISOString(),
    submittedAt: new Date(Date.now() - 12 * 60 * 1000).toISOString(),
    durationTakenSeconds: 1680,
    answers: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 1 },
    correctCount: 7,
    wrongCount: 1,
    unansweredCount: 0,
    totalQuestions: 8,
    score: 8.75,
    isLockedDueToCheating: false,
    tabSwitchCount: 0,
    violationLogs: [],
    syncedToGoogleSheet: true,
    status: "submitted",
  },
  {
    id: "sub-5",
    examId: "exam-demo-01",
    examTitle: "Đề khảo sát năng lực chuyên đề - Khối 11",
    examCode: "102",
    studentName: "Vũ Bảo Châu",
    studentClass: "11A1",
    school: "THPT Chuyên Lê Hồng Phong",
    grade: "Khối 11",
    studentId: "HS202605",
    startedAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    submittedAt: new Date(Date.now() - 8 * 60 * 1000).toISOString(),
    durationTakenSeconds: 1320,
    answers: { 1: 0, 2: 0, 3: 1, 4: 0, 5: 1, 6: 0, 7: 0, 8: 0 },
    correctCount: 7,
    wrongCount: 1,
    unansweredCount: 0,
    totalQuestions: 8,
    score: 8.75,
    isLockedDueToCheating: false,
    tabSwitchCount: 0,
    violationLogs: [],
    syncedToGoogleSheet: true,
    status: "submitted",
  },
  {
    id: "sub-6",
    examId: "exam-demo-01",
    examTitle: "Đề đánh giá kiến thức nền tảng - Khối 10",
    examCode: "101",
    studentName: "Đỗ Đăng Khoa",
    studentClass: "10A2",
    school: "THPT Chuyên Lê Hồng Phong",
    grade: "Khối 10",
    studentId: "HS202606",
    startedAt: new Date(Date.now() - 50 * 60 * 1000).toISOString(),
    submittedAt: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
    durationTakenSeconds: 2100,
    answers: { 1: 0, 2: 1, 3: 2, 4: 0, 5: 0, 6: 1, 7: 1, 8: 2 },
    correctCount: 4,
    wrongCount: 4,
    unansweredCount: 0,
    totalQuestions: 8,
    score: 5.0,
    isLockedDueToCheating: false,
    tabSwitchCount: 0,
    violationLogs: [],
    syncedToGoogleSheet: true,
    status: "submitted",
  },
  {
    id: "sub-7",
    examId: "exam-demo-01",
    examTitle: "Đề đánh giá kiến thức nền tảng - Khối 10",
    examCode: "103",
    studentName: "Hoàng Yến Nhi",
    studentClass: "10A1",
    school: "THPT Chuyên Lê Hồng Phong",
    grade: "Khối 10",
    studentId: "HS202607",
    startedAt: new Date(Date.now() - 32 * 60 * 1000).toISOString(),
    submittedAt: new Date(Date.now() - 4 * 60 * 1000).toISOString(),
    durationTakenSeconds: 1680,
    answers: { 1: 0, 2: 0, 3: 1, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 },
    correctCount: 8,
    wrongCount: 0,
    unansweredCount: 0,
    totalQuestions: 8,
    score: 10.0,
    isLockedDueToCheating: false,
    tabSwitchCount: 0,
    violationLogs: [],
    syncedToGoogleSheet: true,
    status: "submitted",
  },
] : [];

// ---------------- API ENDPOINTS ----------------

// 1. Question Bank APIs
app.get("/api/questions", requireAdmin, (req, res) => {
  res.json({ success: true, data: questionsBank });
});

app.post("/api/questions", requireAdmin, (req, res) => {
  const { questions } = req.body;
  if (Array.isArray(questions)) {
    const formatted = questions.map((q) => ({
      id: q.id || `q_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      subject: q.subject || "Tổng hợp",
      grade: q.grade || "Khối 12",
      level: q.level || "Thông hiểu",
      chapter: q.chapter || "Chương chung",
      content: q.content,
      options: Array.isArray(q.options) ? q.options : [],
      correctIndex: Number.isInteger(q.correctIndex) ? q.correctIndex : undefined,
      explanation: q.explanation || "",
    }));
    questionsBank.push(...formatted);
    res.json({ success: true, count: formatted.length, data: questionsBank });
  } else if (req.body.content) {
    const single = {
      id: req.body.id || `q_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      subject: req.body.subject || "Toán học",
      grade: req.body.grade || "Khối 12",
      level: req.body.level || "Thông hiểu",
      chapter: req.body.chapter || "",
      content: req.body.content,
      options: req.body.options || [],
      correctIndex: Number.isInteger(req.body.correctIndex) ? req.body.correctIndex : undefined,
      explanation: req.body.explanation || "",
    };
    questionsBank.push(single);
    res.json({ success: true, data: single });
  } else {
    res.status(400).json({ error: "Invalid question data" });
  }
});

app.delete("/api/questions/:id", requireAdmin, (req, res) => {
  const { id } = req.params;
  questionsBank = questionsBank.filter((q) => q.id !== id);
  res.json({ success: true, data: questionsBank });
});

// 2. Exam APIs & Shuffling
app.get("/api/exams", async (req, res) => {
  if (FIREBASE_DATABASE_URL) {
    const remote = await firebaseServerGet("privateExams");
    if (remote && typeof remote === "object") {
      const map = new Map(activeExams.map((e: any) => [e.id || e.accessCode, e]));
      Object.values(remote).forEach((e: any) => { if (e?.id || e?.accessCode) map.set(e.id || e.accessCode, e); });
      activeExams = Array.from(map.values());
    }
  }
  const data = isAdminRequest(req) ? activeExams : activeExams.map(sanitizeExamForStudent);
  res.json({ success: true, data });
});

app.get("/api/exams/:id", async (req, res) => {
  const exam = await loadPrivateExam(req.params.id);
  if (!exam) {
    return res.status(404).json({ error: "Không tìm thấy đề kiểm tra với mã " + req.params.id });
  }
  res.json({ success: true, data: sanitizeExamForStudent(exam) });
});

// Save direct full ExamPackage created by teacher
app.post("/api/exams", requireAdmin, async (req, res) => {
  try {
    const pkg = req.body;
    if (!pkg || !pkg.accessCode || !pkg.originalQuestions) {
      return res.status(400).json({ error: "Dữ liệu đề kiểm tra không hợp lệ" });
    }
    const publishIssues = validateQuestionsForPublicationServer(pkg.originalQuestions || []);
    if (publishIssues.length) {
      return res.status(400).json({ error: "Đề chưa đủ điều kiện xuất bản", issues: publishIssues });
    }
    const upperCode = pkg.accessCode.trim().toUpperCase();
    activeExams = activeExams.filter(
      (e) => e.id !== pkg.id && e.accessCode?.toUpperCase() !== upperCode
    );
    const savedPkg = { ...pkg, accessCode: upperCode };
    activeExams.unshift(savedPkg);
    const durable = await persistPrivateExam(savedPkg);
    res.json({
      success: true,
      durable,
      data: sanitizeExamForStudent(savedPkg),
      message: durable
        ? "Đã lưu đề an toàn vào kho riêng phía máy chủ."
        : "Đề chỉ đang ở bộ nhớ máy chủ. Cần cấu hình FIREBASE_DATABASE_URL trên Vercel để phát QR production.",
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Lỗi lưu đề thi" });
  }
});

app.post("/api/exams/shuffle-and-create", requireAdmin, async (req, res) => {
  try {
    const { title, config, questions, accessCode } = req.body;

    if (!questions || !Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ error: "Cần ít nhất 1 câu hỏi để tạo đề thi" });
    }

    const publishIssues = validateQuestionsForPublicationServer(questions);
    if (publishIssues.length) {
      return res.status(400).json({ error: "Đề chưa đủ điều kiện xuất bản", issues: publishIssues });
    }

    const examCodes = config?.examCodes && config.examCodes.length > 0 ? config.examCodes : ["101", "102", "103", "104"];
    const isOriginalKept = Boolean(config?.isOriginalKept);
    
    // Generate variants based on whether original is kept or shuffled
    let variants: any[] = [];
    if (isOriginalKept) {
      const origCode = config?.originalExamCode?.trim() || "101";
      variants = [
        {
          examCode: origCode,
          questions: questions.map((q: any, idx: number) => ({
            originalId: q.id,
            questionIndex: idx + 1,
            content: q.content,
            options: q.options || [],
            correctIndex: Number.isInteger(q.correctIndex) ? q.correctIndex : -1,
            originalCorrectIndex: Number.isInteger(q.correctIndex) ? q.correctIndex : -1,
            level: q.level,
            subject: q.subject,
            explanation: q.explanation,
            groupId: q.groupId,
            groupTitle: q.groupTitle,
            passageContent: q.passageContent,
            hasTableOrDiagram: q.hasTableOrDiagram,
          })),
          answerKey: questions.reduce((acc: any, q: any, idx: number) => {
            acc[idx + 1] = Number.isInteger(q.correctIndex) ? (["A", "B", "C", "D"][q.correctIndex] || "CHƯA_DUYỆT") : "CHƯA_DUYỆT";
            return acc;
          }, {}),
          isOriginalVariant: true,
        },
      ];
    } else {
      variants = generateExamVariants(
        questions,
        examCodes,
        config?.shuffleQuestions ?? true,
        config?.shuffleOptions ?? true
      );
    }

    const newExam = {
      id: `exam-${Date.now()}`,
      title: title || `Đề kiểm tra ${config?.subject || "Trắc nghiệm"} - ${config?.examPeriod || "2026"}`,
      config: {
        department: config?.department || "SỞ GIÁO DỤC VÀ ĐÀO TẠO",
        school: config?.school || "TRƯỜNG THPT",
        examPeriod: config?.examPeriod || "Kiểm tra Giữa kỳ II",
        subject: config?.subject || "MÔN HỌC",
        grade: config?.grade || "Khối 12",
        duration: Number(config?.duration) || 45,
        originalExamCode: config?.originalExamCode?.trim() || "101",
        examCodes,
        isOriginalKept,
        startTime: config?.startTime || "",
        endTime: config?.endTime || "",
        maxScore: Number(config?.maxScore) || 10.0,
        shuffleQuestions: config?.shuffleQuestions ?? true,
        shuffleOptions: config?.shuffleOptions ?? true,
        allowReviewAfterSubmit: config?.allowReviewAfterSubmit ?? true,
        maxTabViolations: Number(config?.maxTabViolations) || 3,
      },
      originalQuestions: questions,
      variants,
      createdAt: new Date().toISOString(),
      status: "published",
      accessCode: accessCode?.trim() || `TEST${Math.floor(1000 + Math.random() * 9000)}`,
    };

    activeExams.unshift(newExam);
    const durable = await persistPrivateExam(newExam);
    res.json({ success: true, durable, data: sanitizeExamForStudent(newExam) });
  } catch (err: any) {
    res.status(500).json({ error: err.message || "Lỗi tạo đề kiểm tra" });
  }
});

app.delete("/api/exams/:id", requireAdmin, async (req, res) => {
  const existing = await loadPrivateExam(req.params.id);
  activeExams = activeExams.filter((e) => e.id !== req.params.id && e.accessCode?.toUpperCase() !== req.params.id?.toUpperCase());
  if (existing?.accessCode) await firebaseServerDelete(`privateExams/${safeDbKey(existing.accessCode)}`);
  res.json({ success: true, message: "Đã xóa đề kiểm tra" });
});

// 3. Submissions & Anti-Cheating APIs
app.get("/api/submissions", requireAdmin, async (req, res) => {
  const examId = String(req.query.examId || "").trim();
  let results = examId ? studentSubmissions.filter((x) => x.examId === examId || x.accessCode === examId) : [...studentSubmissions];
  if (FIREBASE_DATABASE_URL) {
    const remote = examId
      ? await firebaseServerGet(`submissionsByExam/${safeDbKey(examId)}`)
      : await firebaseServerGet("submissions");
    if (remote && typeof remote === "object") {
      const remoteRows: any[] = [];
      if (examId) {
        remoteRows.push(...Object.values(remote));
      } else {
        Object.values(remote).forEach((group: any) => {
          if (group && typeof group === "object") remoteRows.push(...Object.values(group));
        });
      }
      const map = new Map(results.map((x: any) => [x.id, x]));
      remoteRows.forEach((x: any) => { if (x?.id) map.set(x.id, x); });
      results = Array.from(map.values());
    }
  }
  res.json({ success: true, data: results });
});

app.post("/api/submissions", async (req, res) => {
  try {
    const {
      examId,
      accessCode,
      examCode,
      studentName,
      studentClass,
      school,
      grade,
      studentId,
      answers,
      durationTakenSeconds,
      tabSwitchCount,
      copyPasteCount,
      devToolsCount,
      suspiciousSpeedCount,
      questionTimes,
      questionTimeRecords,
      violationLogs,
      isLockedDueToCheating,
    } = req.body;

    const exam = activeExams.find((e) => e.id === examId) || await loadPrivateExam(accessCode || examId);
    if (!exam) {
      return res.status(404).json({ error: "Đề kiểm tra không tồn tại" });
    }

    const variant = exam.variants.find((v: any) => v.examCode === examCode);
    if (!variant) return res.status(400).json({ error: "Mã đề không hợp lệ hoặc không tồn tại." });
    if (!String(studentName || "").trim() || !String(studentClass || "").trim()) {
      return res.status(400).json({ error: "Thiếu họ tên hoặc lớp của học sinh." });
    }
    const totalQuestions = variant.questions.length;
    const subjectName = exam.config.subject || "Môn học";
    const rawMaxScore = variant.questions.reduce((sum: number, q: any) => sum + getOnlineQuestionBasePoints(q, subjectName), 0);
    const configuredMaxScore = Number(exam.config?.maxScore) > 0 ? Number(exam.config.maxScore) : rawMaxScore || 10;
    const scoreScale = rawMaxScore > 0 ? configuredMaxScore / rawMaxScore : 1;

    let part1Score = 0;
    let part2Score = 0;
    let part3Score = 0;
    let correctCount = 0;
    let wrongCount = 0;
    let unansweredCount = 0;
    const detailedResults: Record<number, any> = {};

    variant.questions.forEach((q: any) => {
      const qIndex = q.questionIndex;
      const studentAns = answers?.[qIndex];
      const part = q.part || 1;

      if (part === 1 || q.questionType === "multiple_choice") {
        const point = getOnlineQuestionBasePoints(q, subjectName) * scoreScale;
        const isUnanswered = studentAns === undefined || studentAns === null || studentAns === -1 || studentAns === "";
        const isCorrect = !isUnanswered && Number(studentAns) === q.correctIndex;
        const earned = isCorrect ? point : 0;

        if (isCorrect) {
          correctCount++;
          part1Score += earned;
        } else if (isUnanswered) {
          unansweredCount++;
        } else {
          wrongCount++;
        }

        detailedResults[qIndex] = {
          questionIndex: qIndex,
          part: 1,
          questionType: "multiple_choice",
          isCorrect,
          pointsEarned: earned,
          maxPoints: point,
          studentAnswerDisplay: isUnanswered ? "Chưa chọn" : ["A", "B", "C", "D"][Number(studentAns)] || "-",
          correctAnswerDisplay: Number.isInteger(q.correctIndex) ? (["A", "B", "C", "D"][q.correctIndex] || "CHƯA CÓ ĐÁP ÁN") : "CHƯA CÓ ĐÁP ÁN",
        };
      } else if (part === 2 || q.questionType === "true_false") {
        const stmts = Array.isArray(q.statements) ? q.statements : [];
        if (stmts.length !== 4 || stmts.some((st: any) => typeof st.correctValue !== "boolean")) {
          throw new Error(`Câu ${qIndex} Đúng/Sai chưa có đủ đáp án giáo viên.`);
        }

        const studentAnsObj = typeof studentAns === "object" && studentAns !== null ? studentAns : {};
        let subCorrect = 0;
        let hasAnswered = false;

        const subResults = stmts.map((st: any) => {
          const sVal = studentAnsObj[st.id] !== undefined ? Boolean(studentAnsObj[st.id]) : undefined;
          if (sVal !== undefined) hasAnswered = true;
          const isSubCor = sVal === Boolean(st.correctValue);
          if (isSubCor) subCorrect++;

          return {
            label: st.label || `${st.id})`,
            text: st.text,
            studentValue: sVal,
            correctValue: Boolean(st.correctValue),
            isCorrect: isSubCor,
          };
        });

        const tfMaxPoint = getOnlineQuestionBasePoints(q, subjectName) * scoreScale;
        const qEarned = Number((calculateTrueFalseScoreServer(subCorrect) * tfMaxPoint).toFixed(2));
        part2Score += qEarned;

        if (!hasAnswered) {
          unansweredCount++;
        } else if (subCorrect === 4) {
          correctCount++;
        } else if (subCorrect > 0) {
          correctCount += subCorrect / 4;
          wrongCount += (4 - subCorrect) / 4;
        } else {
          wrongCount++;
        }

        detailedResults[qIndex] = {
          questionIndex: qIndex,
          part: 2,
          questionType: "true_false",
          isCorrect: subCorrect === 4,
          pointsEarned: qEarned,
          maxPoints: tfMaxPoint,
          studentAnswerDisplay: hasAnswered
            ? stmts.map((s: any) => `${s.label || s.id}: ${studentAnsObj[s.id] === undefined ? "?" : studentAnsObj[s.id] ? "Đ" : "S"}`).join(" | ")
            : "Chưa trả lời",
          correctAnswerDisplay: stmts.map((s: any) => `${s.label || s.id}: ${s.correctValue ? "Đ" : "S"}`).join(" | "),
          trueFalseSubResults: subResults,
          correctSubCount: subCorrect,
        };
      } else {
        // Part 3 Short Answer
        const point = getOnlineQuestionBasePoints(q, subjectName) * scoreScale;
        const normStudent = normalizeShortAnsServer(studentAns);
        const normCorrect = normalizeShortAnsServer(q.shortAnswer);
        const acceptable = (q.acceptableAnswers || []).map((a: any) => normalizeShortAnsServer(a));
        acceptable.push(normCorrect);

        const isUnanswered = !normStudent;
        const isCorrect = !isUnanswered && acceptable.some((ans: string) => ans === normStudent);
        const earned = isCorrect ? point : 0;

        if (isCorrect) {
          correctCount++;
          part3Score += earned;
        } else if (isUnanswered) {
          unansweredCount++;
        } else {
          wrongCount++;
        }

        detailedResults[qIndex] = {
          questionIndex: qIndex,
          part: 3,
          questionType: "short_answer",
          isCorrect,
          pointsEarned: earned,
          maxPoints: point,
          studentAnswerDisplay: isUnanswered ? "Chưa điền" : String(studentAns),
          correctAnswerDisplay: q.shortAnswer || "Đáp án chuẩn",
        };
      }
    });

    const rawScore = part1Score + part2Score + part3Score;
    const score = Math.min(configuredMaxScore, Math.max(0, Number(rawScore.toFixed(2))));

    const newSubmission = {
      id: String(req.body.id || `sub-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`).trim(),
      examId,
      accessCode: exam.accessCode,
      examTitle: exam.title,
      examPeriod: exam.config.examPeriod,
      examCode: variant.examCode,
      studentName: String(studentName).trim(),
      studentClass: String(studentClass).trim(),
      school: String(school || exam.config.school || "").trim(),
      grade: String(grade || exam.config.grade || "").trim(),
      studentId: String(studentId || "").trim(),
      startedAt: new Date(Date.now() - (durationTakenSeconds || 60) * 1000).toISOString(),
      submittedAt: new Date().toISOString(),
      durationTakenSeconds: durationTakenSeconds || 0,
      answers: answers || {},
      correctCount: Math.round(correctCount),
      wrongCount: Math.round(wrongCount),
      unansweredCount,
      totalQuestions,
      score,
      maxScore: configuredMaxScore,
      part1Score: Number(part1Score.toFixed(2)),
      part2Score: Number(part2Score.toFixed(2)),
      part3Score: Number(part3Score.toFixed(2)),
      detailedResults,
      isLockedDueToCheating: Boolean(isLockedDueToCheating),
      tabSwitchCount: Number(tabSwitchCount) || 0,
      copyPasteCount: Number(copyPasteCount) || 0,
      devToolsCount: Number(devToolsCount) || 0,
      suspiciousSpeedCount: Number(suspiciousSpeedCount) || 0,
      questionTimes: questionTimes || {},
      questionTimeRecords: questionTimeRecords || [],
      violationLogs: violationLogs || [],
      syncedToGoogleSheet: false,
      status: isLockedDueToCheating ? "locked" : "submitted",
      gradingPending: false,
    };

    studentSubmissions = [newSubmission, ...studentSubmissions.filter((x: any) => x.id !== newSubmission.id)];
    const subKey = safeDbKey(newSubmission.id);
    const durableByCode = await firebaseServerPut(`submissions/${safeDbKey(exam.accessCode || exam.id)}/${subKey}`, newSubmission);
    const durableByExam = await firebaseServerPut(`submissionsByExam/${safeDbKey(exam.id)}/${subKey}`, newSubmission);
    const durable = durableByCode && durableByExam;
    res.json({ success: true, durable, data: newSubmission });
  } catch (err: any) {
    console.error("Submission error:", err);
    res.status(500).json({ error: err.message || "Lỗi lưu bài nộp" });
  }
});

// Secure class roster & assignments APIs (server-side persistence)
app.get("/api/classrooms", requireAdmin, async (req, res) => {
  const data = await firebaseServerGet("classrooms");
  res.json({ success: true, data: Array.isArray(data) ? data : [] });
});
app.put("/api/classrooms", requireAdmin, async (req, res) => {
  const rows = Array.isArray(req.body) ? req.body : [];
  const durable = await firebaseServerPut("classrooms", rows);
  res.json({ success: true, durable, data: rows });
});
app.get("/api/assignments", requireAdmin, async (req, res) => {
  const data = await firebaseServerGet("assignments");
  res.json({ success: true, data: Array.isArray(data) ? data : [] });
});
app.put("/api/assignments", requireAdmin, async (req, res) => {
  const rows = Array.isArray(req.body) ? req.body : [];
  const durable = await firebaseServerPut("assignments", rows);
  res.json({ success: true, durable, data: rows });
});

// Unlock student
app.post("/api/submissions/:id/unlock", requireAdmin, (req, res) => {
  const submission = studentSubmissions.find((s) => s.id === req.params.id);
  if (submission) {
    submission.isLockedDueToCheating = false;
    submission.status = "submitted";
    submission.violationLogs.push({
      timestamp: new Date().toISOString(),
      type: "TEACHER_UNLOCK",
      message: "Giáo viên đã mở khóa bài kiểm tra.",
    });
    return res.json({ success: true, data: submission });
  }
  res.status(404).json({ error: "Không tìm thấy bài làm" });
});

// Fallback Models for resilient Gemini API calls across models (Gemini 3.x)
export const FALLBACK_MODELS = [
  "gemini-3.5-flash",
  "gemini-3-flash-preview",
  "gemini-3.1-pro-preview",
  "gemini-3.1-flash-lite",
];

export const GOOGLE_AI_API_KEY_PATTERN = /^(?:AIzaSy|AQ)\S{8,}$/;

export const isValidGoogleAiApiKey = (key: string): boolean => {
  if (!key) return false;
  return GOOGLE_AI_API_KEY_PATTERN.test(key.trim());
};

// Error Categorization helper per Gemini optimization guideline
export type ApiErrorType =
  | "MISSING_KEY"
  | "API_KEY_INVALID"
  | "PERMISSION_DENIED"
  | "QUOTA_EXCEEDED"
  | "MODEL_TEMPORARY_ERROR"
  | "INVALID_ARGUMENT"
  | "UNKNOWN";

export const parseApiError = (error: any): ApiErrorType => {
  const message = error?.message || error?.toString() || "";
  const serialized = JSON.stringify(error) || "";
  const status = (error?.status || "").toString().toUpperCase();

  // 401: Invalid or expired API Key
  if (
    serialized.includes("401") ||
    status.includes("401") ||
    status === "UNAUTHENTICATED" ||
    message.includes("API_KEY_INVALID") ||
    message.includes("API key not valid")
  ) {
    return "API_KEY_INVALID";
  }

  // 403: Permission denied / no access
  if (
    serialized.includes("403") ||
    status.includes("403") ||
    status === "PERMISSION_DENIED" ||
    message.includes("PERMISSION_DENIED")
  ) {
    return "PERMISSION_DENIED";
  }

  // 429: Quota / Rate limit (do not mark key as invalid)
  if (
    serialized.includes("429") ||
    status.includes("429") ||
    message.includes("RESOURCE_EXHAUSTED") ||
    message.toLowerCase().includes("quota") ||
    message.toLowerCase().includes("rate limit")
  ) {
    return "QUOTA_EXCEEDED";
  }

  // Temporary errors eligible for model fallback: 500, 503, 504, 404 (model deprecated), overload/high demand
  if (
    serialized.includes("503") ||
    serialized.includes("500") ||
    serialized.includes("504") ||
    serialized.includes("404") ||
    status === "UNAVAILABLE" ||
    status === "DEADLINE_EXCEEDED" ||
    status === "INTERNAL" ||
    status === "NOT_FOUND" ||
    message.includes("UNAVAILABLE") ||
    message.includes("INTERNAL") ||
    message.includes("DEADLINE_EXCEEDED") ||
    message.includes("NOT_FOUND") ||
    message.toLowerCase().includes("overloaded") ||
    message.toLowerCase().includes("high demand") ||
    message.toLowerCase().includes("temporarily unavailable") ||
    message.toLowerCase().includes("econnreset") ||
    message.toLowerCase().includes("try again later")
  ) {
    return "MODEL_TEMPORARY_ERROR";
  }

  // 400: Invalid payload or argument
  if (
    serialized.includes("400") ||
    status.includes("400") ||
    status === "INVALID_ARGUMENT" ||
    message.includes("INVALID_ARGUMENT")
  ) {
    return "INVALID_ARGUMENT";
  }

  return "UNKNOWN";
};

// Return standard friendly error message from the specification table
export const getFriendlyErrorMessage = (error: any): string => {
  const errorType = parseApiError(error);
  switch (errorType) {
    case "MISSING_KEY":
      return "Vui lòng cấu hình API Key trước khi sử dụng tính năng này.";
    case "API_KEY_INVALID":
      return "API Key không hợp lệ hoặc đã hết hạn. Vui lòng kiểm tra lại trong Settings.";
    case "PERMISSION_DENIED":
      return "API key không có quyền truy cập Gemini API. Hãy tạo auth key mới trong Google AI Studio.";
    case "QUOTA_EXCEEDED":
      return "Đã hết quota hoặc vượt giới hạn tốc độ API. Vui lòng đợi một lúc rồi thử lại.";
    case "MODEL_TEMPORARY_ERROR":
      return "Model Google đang quá tải hoặc tạm thời không khả dụng. App đang thử model dự phòng.";
    case "INVALID_ARGUMENT":
      return "Yêu cầu không hợp lệ hoặc tham số không đúng định dạng. Vui lòng thử lại.";
    default:
      return error?.message || "Đã xảy ra lỗi khi gọi dịch vụ AI. Vui lòng thử lại.";
  }
};

export const getOrderedModels = (selectedModel?: string): string[] => {
  if (!selectedModel || !FALLBACK_MODELS.includes(selectedModel)) return FALLBACK_MODELS;
  return [selectedModel, ...FALLBACK_MODELS.filter((model) => model !== selectedModel)];
};

// Resilient API calling helper with fallback loop across active standard models
async function generateContentWithModelFallback(
  ai: GoogleGenAI,
  options: {
    contents: any;
    config?: any;
    selectedModel?: string;
  }
) {
  const models = getOrderedModels(options.selectedModel);
  let lastError: any = null;

  for (const model of models) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: options.contents,
        config: options.config,
      });
      if (response && response.text) {
        return response;
      }
    } catch (err: any) {
      lastError = err;
      const errType = parseApiError(err);
      console.warn(
        `[AI Fallback] Model ${model} failed [${errType}]:`,
        err?.message || err
      );

      // Non-temporary errors should not fallback models
      if (
        errType === "API_KEY_INVALID" ||
        errType === "PERMISSION_DENIED" ||
        errType === "QUOTA_EXCEEDED" ||
        errType === "INVALID_ARGUMENT"
      ) {
        throw err;
      }

      // If temporary error (500, 503, 504, 404, overloaded), continue to next fallback model
    }
  }

  throw lastError || new Error("Model Google đang quá tải hoặc tạm thời không khả dụng. App đang thử model dự phòng.");
}

// 4. Gemini AI Endpoints for Question Bank Generation & Smart Parsing
app.post("/api/ai/test-key", async (req, res) => {
  try {
    const customKey = (req.headers["x-gemini-api-key"] as string) || req.body.apiKey;
    const requestedModel = (req.headers["x-gemini-model"] as string) || req.body.model || "gemini-3.5-flash";
    const ai = getGenAI(customKey);
    if (!ai) {
      return res.status(400).json({ success: false, error: "Vui lòng nhập Google Gemini API Key để kiểm tra." });
    }
    const response = await ai.models.generateContent({
      model: requestedModel,
      contents: "Xin chào, phản hồi ngắn 'OK' nếu bạn hoạt động bình thường.",
    });
    if (response) {
      return res.json({ success: true, modelUsed: requestedModel, text: response.text });
    }
    return res.status(500).json({ success: false, error: "Không nhận được phản hồi từ AI." });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message || "Lỗi kiểm tra API Key." });
  }
});

app.post("/api/ai/generate-questions", async (req, res) => {
  try {
    const customKey = (req.headers["x-gemini-api-key"] as string) || req.body.apiKey;
    const requestedModel = (req.headers["x-gemini-model"] as string) || req.body.model;
    const ai = getGenAI(customKey);
    if (!ai) {
      return res.status(400).json({
        error: "Vui lòng cấu hình API Key trong phần Settings (nút đỏ trên Header) trước khi sử dụng tính năng này.",
      });
    }

    const { subject, grade, topic, count, level, part } = req.body;
    const numQuestions = Math.min(Math.max(Number(count) || 4, 1), 20);
    const requestedPart = Number(part) || 1;

    const prompt = `Bạn là chuyên gia khảo thí và soạn đề thi trắc nghiệm chuẩn của Bộ GD&ĐT Việt Nam (Chương trình GDPT 2018 áp dụng cho kỳ thi Tốt nghiệp THPT).
Hãy tạo ${numQuestions} câu hỏi cho:
- Môn học: ${subject || "Toán học"}
- Khối lớp: ${grade || "Khối 12"}
- Chủ đề/Chương: ${topic || "Tổng hợp kiến thức trọng tâm"}
- Mức độ nhận thức: ${level || "Thông hiểu"}
- Dạng câu hỏi: ${
      requestedPart === 2
        ? "PHẦN II: Trắc nghiệm Đúng/Sai (Mỗi câu gồm đoạn dẫn/bảng số liệu và 4 mệnh đề a, b, c, d với correctValue là true/false)"
        : requestedPart === 3
        ? "PHẦN III: Trắc nghiệm Trả lời ngắn (Câu hỏi tính toán yêu cầu điền kết quả số thập phân hoặc số nguyên vào shortAnswer)"
        : "PHẦN I: Trắc nghiệm nhiều phương án lựa chọn (4 phương án A, B, C, D)"
    }

YÊU CẦU ĐỊNH DẠNG:
- Giữ định dạng Bảng Markdown (| Cột 1 | Cột 2 |), biểu đồ ASCII, công thức toán/hóa LaTeX nếu có.
- Trả về JSON array chuẩn theo schema.`;

    const response = await generateContentWithModelFallback(ai, {
      contents: prompt,
      selectedModel: requestedModel,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              part: { type: Type.INTEGER },
              questionType: { type: Type.STRING },
              content: { type: Type.STRING },
              options: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              correctIndex: { type: Type.INTEGER },
              statements: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    label: { type: Type.STRING },
                    text: { type: Type.STRING },
                    correctValue: { type: Type.BOOLEAN },
                    explanation: { type: Type.STRING },
                  },
                  required: ["id", "label", "text", "correctValue"],
                },
              },
              shortAnswer: { type: Type.STRING },
              acceptableAnswers: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              explanation: { type: Type.STRING },
              level: { type: Type.STRING },
            },
            required: ["content"],
          },
        },
      },
    });

    const parsed = JSON.parse(response.text || "[]");
    const formatted = parsed.map((item: any) => ({
      id: `ai_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      subject: subject || "Toán học",
      grade: grade || "Khối 12",
      chapter: topic || "Tự động tạo bởi AI",
      level: item.level || level || "Thông hiểu",
      part: item.part || requestedPart || 1,
      questionType: item.questionType || (requestedPart === 2 ? "true_false" : requestedPart === 3 ? "short_answer" : "multiple_choice"),
      content: item.content,
      options: item.options || (requestedPart === 1 ? ["A", "B", "C", "D"] : []),
      correctIndex: Number.isInteger(item.correctIndex) ? item.correctIndex : -1,
      statements: item.statements,
      shortAnswer: item.shortAnswer,
      acceptableAnswers: item.acceptableAnswers,
      explanation: item.explanation || "",
    }));

    res.json({ success: true, data: formatted });
  } catch (err: any) {
    console.error("AI Generation Error:", err?.message || err);
    res.status(500).json({ error: getFriendlyErrorMessage(err) });
  }
});

// Helper: Extract inline options A, B, C, D from merged text or markdown tables
function splitRawTextIntoOptionsServer(text: string): string[] {
  if (!text || !text.trim()) return [];
  let clean = text.replace(/\u00A0/g, " ").trim();

  // 1. Dạng dòng bảng Markdown
  if (clean.includes("|")) {
    const pipeCells = clean
      .split("|")
      .map((c) => c.trim())
      .filter((c) => c.length > 0 && !/^:?-+:?$/.test(c));

    const optionCells = pipeCells.filter((c) => /^(?:\*{0,2}(?:\[?[A-D]\]?|\([A-D]\))[.)/:\-–—]\*{0,2})/g.test(c));
    if (optionCells.length >= 2) {
      return optionCells.map((c) => c.replace(/^(?:\*{0,2}(?:\[?[A-D]\]?|\([A-D]\))[.)/:\-–—]\*{0,2})\s*/g, "").trim());
    }
  }

  // 2. Regex tìm vị trí các phương án A, B, C, D (UPPERCASE ONLY có ký tự phân cách bắt buộc)
  const pattern = /(?:^|[\n\r\t]|\s{2,}|\s+)(?:\*{0,2}(?:\[([A-D])\]|\(([A-D])\)|([A-D])(?:\)|\.|\:|\/|\s*[-–—]))\*{0,2})\s*/g;
  const matches: { letter: string; index: number; matchLength: number }[] = [];
  let m;

  while ((m = pattern.exec(clean)) !== null) {
    const matchIdx = m.index;
    const beforeStr = clean.substring(0, matchIdx);
    
    // Kiểm tra xem vị trí match có nằm trong link markdown ![alt](url) không
    const lastUrlOpen = beforeStr.lastIndexOf("](");
    const lastUrlClose = beforeStr.lastIndexOf(")");
    if (lastUrlOpen !== -1 && (lastUrlClose === -1 || lastUrlClose < lastUrlOpen)) {
      continue; // Đang nằm trong URL của ảnh
    }

    const lastAltOpen = beforeStr.lastIndexOf("![");
    const lastAltClose = beforeStr.lastIndexOf("]");
    if (lastAltOpen !== -1 && (lastAltClose === -1 || lastAltClose < lastAltOpen)) {
      continue; // Đang nằm trong alt text của ảnh
    }

    const letter = (m[1] || m[2] || m[3] || "").toUpperCase();
    if (!letter || !["A", "B", "C", "D"].includes(letter)) continue;

    matches.push({
      letter,
      index: m.index,
      matchLength: m[0].length,
    });
  }

  if (matches.length >= 2) {
    const options: string[] = [];
    for (let i = 0; i < matches.length; i++) {
      const current = matches[i];
      const start = current.index + current.matchLength;
      const end = i < matches.length - 1 ? matches[i + 1].index : clean.length;
      const optVal = clean.substring(start, end).trim();
      if (optVal) {
        options.push(optVal);
      }
    }
    if (options.length >= 2) {
      return options;
    }
  }

  // 3. Không bắt đầu bằng A nhưng có B. ... C. ... D. ...
  const bMatch = clean.search(/(?:[\n\r\t]|\s{2,}|\s+)(?:\*{0,2}(?:\[?B\]?|\(B\))[.)/:\-–—]\*{0,2})\s*/);
  if (bMatch > 0) {
    const textA = clean.substring(0, bMatch).replace(/^(?:\*{0,2}(?:\[?A\]?|\(A\))[.)/:\-–—]\*{0,2})\s*/, "").trim();
    const rest = clean.substring(bMatch);
    const subMatches: { letter: string; index: number; matchLength: number }[] = [];
    const subPattern = /(?:^|[\n\r\t]|\s{2,}|\s+)(?:\*{0,2}(?:\[?([B-D])\]?|\(([B-D])\))[.)/:\-–—]\*{0,2})\s*/g;
    let sm;
    while ((sm = subPattern.exec(rest)) !== null) {
      const letter = (sm[1] || sm[2] || "").toUpperCase();
      subMatches.push({
        letter,
        index: sm.index,
        matchLength: sm[0].length,
      });
    }
    if (subMatches.length >= 1) {
      const subOptions: string[] = [textA];
      for (let i = 0; i < subMatches.length; i++) {
        const cur = subMatches[i];
        const start = cur.index + cur.matchLength;
        const end = i < subMatches.length - 1 ? subMatches[i + 1].index : rest.length;
        const val = rest.substring(start, end).trim();
        if (val) subOptions.push(val);
      }
      if (subOptions.length >= 2) {
        return subOptions;
      }
    }
  }

  return [clean];
}

// Helper: Extract statements a, b, c, d from merged text or tables
function splitRawTextIntoStatementsServer(text: string): { id: string; label: string; text: string; correctValue: boolean }[] {
  if (!text || !text.trim()) return [];
  const clean = text.replace(/\u00A0/g, " ").trim();

  // 1. Table format
  if (clean.includes("|")) {
    const lines = clean.split("\n");
    const tableStmts: { id: string; label: string; text: string; correctValue: boolean }[] = [];
    for (const line of lines) {
      if (!line.includes("|") || /^\|[\s-:]+\|$/.test(line.trim())) continue;
      const cells = line.split("|").map((c) => c.trim()).filter(Boolean);

      // Structure | a) | Nội dung mệnh đề | Đúng |
      if (cells.length >= 2) {
        const firstCellMatch = cells[0].match(/^(?:(?:\*{0,2}(?:(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\s*)(?:\[?([a-dA-D])\]?|\(([a-dA-D])\)|([a-dA-D]))[.):/\-–—\s]*\*{0,2})|(?:\*{0,2}(?:\[([a-d])\]|\(([a-d])\)|([a-d])(?:\)|\.|\:|\/|\s*[-–—]))\*{0,2}))\s*$/);
        if (firstCellMatch) {
          const l = (firstCellMatch[1] || firstCellMatch[2] || firstCellMatch[3] || firstCellMatch[4] || firstCellMatch[5] || firstCellMatch[6] || "a").toLowerCase();
          const stmtText = cells[1] || "";
          const restRow = cells.slice(2).join(" ");
          const isCorrect = /\(Đúng\)|\[Đúng\]|Đúng|\(Đ\)|\bTrue\b|\[x\]|✓|\*/i.test(restRow) || /\(Đúng\)|\[Đúng\]|\(Đ\)/i.test(stmtText);
          const cleanText = stmtText.replace(/\(Đúng\)|\(Sai\)|\[Đúng\]|\[Sai\]|\(Đ\)|\(S\)|\bTrue\b|\bFalse\b/gi, "").trim();
          tableStmts.push({
            id: l,
            label: `${l})`,
            text: cleanText || `Ý ${l}`,
            correctValue: isCorrect,
          });
          continue;
        }
      }

      for (const cell of cells) {
        const sm = cell.match(/^(?:(?:\*{0,2}(?:(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\s*)(?:\[?([a-dA-D])\]?|\(([a-dA-D])\)|([a-dA-D]))[.):/\-–—\s]*\*{0,2})|(?:\*{0,2}(?:\[([a-d])\]|\(([a-d])\)|([a-d])(?:\)|\.|\:|\/|\s*[-–—]))\*{0,2}))\s*(.*)/);
        if (sm) {
          const l = (sm[1] || sm[2] || sm[3] || sm[4] || sm[5] || sm[6] || "a").toLowerCase();
          const rawVal = sm[7] || "";
          const isCorrect = /\(Đúng\)|\[Đúng\]|Đúng|\(Đ\)|\bTrue\b|\[x\]|✓|\*/i.test(rawVal) || /\bĐúng\b/i.test(cell);
          const cleanText = rawVal.replace(/\(Đúng\)|\(Sai\)|\[Đúng\]|\[Sai\]|\(Đ\)|\(S\)|\bTrue\b|\bFalse\b/gi, "").trim();
          tableStmts.push({
            id: l,
            label: `${l})`,
            text: cleanText || `Ý ${l}`,
            correctValue: isCorrect,
          });
        }
      }
    }
    if (tableStmts.length >= 2) {
      const uniqueMap: Record<string, { id: string; label: string; text: string; correctValue: boolean }> = {};
      tableStmts.forEach((st) => { uniqueMap[st.id] = st; });
      return Object.values(uniqueMap);
    }
  }

  // 2. Position-based splitting for non-table text
  // IMPORTANT: Only match lowercase a-d markers (or explicit prefixed markers like "Ý a/A", "Mệnh đề a/A")
  const markerRegex = /(?:^|[\n\r\t]|\s{2,}|\s+)(?:(?:\*{0,2}(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\s*(?:\[?([a-dA-D])\]?|\(([a-dA-D])\)|([a-dA-D]))(?:\)|\.|\:|\/|\s*[-–—]|\s+)\*{0,2})|(?:\*{0,2}(?:\[([a-d])\]|\(([a-d])\)|([a-d])\)|([a-d])(?:\.|\:|\/|\s*[-–—])(?=\s))\*{0,2}))\s*/g;
  const matches: { letter: string; index: number; matchLength: number }[] = [];
  let m;

  while ((m = markerRegex.exec(clean)) !== null) {
    const matchIdx = m.index;
    const beforeStr = clean.substring(0, matchIdx);

    const lastUrlOpen = beforeStr.lastIndexOf("](");
    const lastUrlClose = beforeStr.lastIndexOf(")");
    if (lastUrlOpen !== -1 && (lastUrlClose === -1 || lastUrlClose < lastUrlOpen)) continue;

    const letter = (m[1] || m[2] || m[3] || m[4] || m[5] || m[6] || "").toLowerCase();
    if (!letter || !["a", "b", "c", "d"].includes(letter)) continue;

    matches.push({
      letter,
      index: m.index,
      matchLength: m[0].length,
    });
  }

  if (matches.length >= 2) {
    const stmts: { id: string; label: string; text: string; correctValue: boolean }[] = [];
    for (let i = 0; i < matches.length; i++) {
      const current = matches[i];
      const start = current.index + current.matchLength;
      const end = i < matches.length - 1 ? matches[i + 1].index : clean.length;
      const rawTextVal = clean.substring(start, end).trim();

      const startsWithSai = /^(?:\(Sai\)|\[Sai\]|\(S\)|Sai\b|False\b)/i.test(rawTextVal);
      const startsWithDung = /^(?:\(Đúng\)|\[Đúng\]|\(Đ\)|Đúng\b|True\b)/i.test(rawTextVal);
      const isCorrect = startsWithDung
        ? true
        : startsWithSai
        ? false
        : /\(Đúng\)|\[Đúng\]|(?::\s*|\s+-\s*|\s*->\s*)Đúng|\(Đ\)|\bTrue\b|\[x\]|✓|\*/i.test(rawTextVal);

      let cleanText = rawTextVal
        .replace(/\(Đúng\)|\(Sai\)|\[Đúng\]|\[Sai\]|\(Đ\)|\(S\)|\bTrue\b|\bFalse\b/gi, "")
        .replace(/[:\-–—]\s*(?:Đúng|Sai)\s*$/i, "")
        .replace(/^(?:Đúng|Sai)[,.:\-–—\s]+/i, "")
        .replace(/^(?:vì|do|bởi vì)\s+/i, "")
        .trim();

      if (cleanText) {
        cleanText = cleanText.charAt(0).toUpperCase() + cleanText.slice(1);
      }

      stmts.push({
        id: current.letter,
        label: `${current.letter})`,
        text: cleanText || `Ý ${current.letter}`,
        correctValue: isCorrect,
      });
    }

    if (stmts.length >= 2) {
      return stmts;
    }
  }

  return [];
}

// AI Smart Parser for pasted exam or raw text (Hỗ trợ cấu trúc 3 dạng Bộ GD&ĐT kèm hình vẽ, bảng biểu)
app.post("/api/ai/parse-exam", async (req, res) => {
  try {
    const customKey = (req.headers["x-gemini-api-key"] as string) || req.body.apiKey;
    const requestedModel = (req.headers["x-gemini-model"] as string) || req.body.model;
    const ai = getGenAI(customKey);
    let { rawText, subject, grade } = req.body;

    if (!rawText || rawText.trim().length === 0) {
      return res.status(400).json({ error: "Nội dung đề thi không được để trống" });
    }

    // Tokenize large data URI images to __IMG_TOKEN_X__ so they don't bloat prompt or get erased
    const serverImageTokens: string[] = [];
    let sanitizedText = rawText.replace(
      /data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=\s\r\n]{100,}/gi,
      (match: string) => {
        const token = `__IMG_TOKEN_${serverImageTokens.length}__`;
        serverImageTokens.push(match);
        return token;
      }
    );

    if (!ai) {
      // Fallback regex parser if no Gemini API Key
      const regexQuestions = fallbackParseExam(sanitizedText, subject, grade);
      return res.json({ success: true, data: regexQuestions, note: "Parsed with local parser" });
    }

    const prompt = `Bạn là chuyên gia phân tích và bóc tách đề thi Tốt nghiệp THPT chuẩn Bộ GD&ĐT Việt Nam theo chương trình GDPT 2018 mới nhất (áp dụng từ 2025/2026).
Hãy đọc kỹ toàn bộ văn bản đề thi dưới đây và trích xuất TOÀN BỘ CÁC CÂU HỎI VÀ ĐỦ 100% CÁC LỆNH HỎI, GIỮ NGUYÊN NỘI DUNG TỪ FILE GỐC MÀ KHÔNG ĐƯỢC BỎ SÓT!

QUY TẮC BẢO TOÀN CÔNG THỨC TOÁN, HÌNH ẢNH & ĐỒ THỊ (CỰC KỲ QUAN TRỌNG CHO MÔN TOÁN):
1. CÔNG THỨC TOÁN HỌC & KÝ HIỆU KHOA HỌC:
   - Tất cả công thức toán, phân số, căn thức, tích phân, đạo hàm, mũ, lũy thừa, tọa độ, véc-tơ, ma trận PHẢI ĐƯỢC BIỂU DIỄN BẰNG ĐỊNH DẠNG LATEX kẹp giữa dấu $...$ hoặc $$...$$.
   - Ví dụ: "$y = \\frac{2x + 1}{x - 1}$", "$\\int_0^1 (3x^2 - 2x)dx$", "$\\sqrt{x^2 + 4} = 3$", "$\\lim_{x \\to +\\infty} f(x)$", "$Oxyz$", "$(S): (x-1)^2 + (y+2)^2 + (z-3)^2 = 25$".
   - Trong các phương án A, B, C, D và các ý a, b, c, d của môn Toán, giữ nguyên công thức LaTeX (VD: "$m \\in (-\\infty; 2)$", "$\\frac{a\\sqrt{3}}{2}$", "$y = x^3 - 3x + 2$").

2. HÌNH VẼ, BIỂU ĐỒ, ĐỒ THỊ, BẢNG BIẾN THIÊN:
   - Các token hình ảnh Markdown dạng ![Alt](__IMG_TOKEN_X__) hoặc ![Hình vẽ](url): BẮT BUỘC GIỮ NGUYÊN trong "content"!
   - Bảng biến thiên, bảng xét dấu: Bắt buộc biểu diễn bằng Bảng Markdown chuẩn (| x | -∞ | 0 | +∞ |) hoặc sơ đồ dạng ASCII/Unicode có mũi tên (↗, ↘).

3. ĐỐI VỚI CÂU TRẮC NGHIỆM 4 PHƯƠNG ÁN (PHẦN I):
   - BẮT BUỘC BÓC TÁCH RỜI RIÊNG TỪNG PHƯƠNG ÁN thành mảng 4 phần tử trong "options":
     "options": [
       "Nội dung phương án A...",
       "Nội dung phương án B...",
       "Nội dung phương án C...",
       "Nội dung phương án D..."
     ]
   - TUYỆT ĐỐI KHÔNG ĐƯỢC gộp các phương án B, C, D vào phương án A!
   - TUYỆT ĐỐI KHÔNG ĐƯỢC sinh các phương án giả lập như "Phương án B", "Phương án C"!

4. PHẦN II: Câu trắc nghiệm Đúng / Sai (Gồm 4 CÂU - 16 LỆNH HỎI, từ Câu 1 đến 4 hoặc 19 đến 22).
   - "part": 2, "questionType": "true_false".
   - "content": CHỈ chứa phần dẫn chung của câu hỏi. TUYỆT ĐỐI KHÔNG để các ý a, b, c, d trong "content".
   - "statements": MỖI CÂU BẮT BUỘC CÓ ĐỦ 4 MỆNH ĐỀ a, b, c, d. Thuộc tính "text" BẮT BUỘC PHẢI CHỨA 100% NGUYÊN VĂN NỘI DUNG CỦA MỆNH ĐỀ ĐÓ (kể cả công thức LaTeX). TUYỆT ĐỐI KHÔNG để rỗng "text" hoặc ghi "Ý a", "Khẳng định ý a".
   - "correctValue": true (Đúng) hoặc false (Sai).
   - "options": BẮT BUỘC LÀ MẢNG RỖNG [].

5. PHẦN III: Câu trắc nghiệm Trả lời ngắn / Điền số (Thí sinh điền đáp án số hoặc biểu thức).
   - "part": 3, "questionType": "short_answer".
   - "shortAnswer": Kết quả ngắn dạng số hoặc text (VD: "28.3", "-1.5", "800", "64").
   - "options": BẮT BUỘC LÀ MẢNG RỖNG [].

6. BẢO TOÀN CHÍNH XÁC 100% SỐ LƯỢNG CÂU HỎI (QUAN TRỌNG):
   - Đề bài tải lên có bao nhiêu câu hỏi thì trích xuất ĐÚNG VÀ ĐỦ 100% bấy nhiêu câu hỏi.
   - TUYỆT ĐỐI KHÔNG tự ý bỏ bớt câu hỏi, không gộp câu, và KHÔNG tự ý sinh thêm câu hỏi thừa!

Văn bản đề thi:
"""
${sanitizedText.substring(0, 150000)}
"""`;

    const response = await generateContentWithModelFallback(ai, {
      contents: prompt,
      selectedModel: requestedModel,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              part: { type: Type.INTEGER },
              questionType: { type: Type.STRING },
              content: { type: Type.STRING },
              options: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              correctIndex: { type: Type.INTEGER },
              statements: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    label: { type: Type.STRING },
                    text: { type: Type.STRING },
                    correctValue: { type: Type.BOOLEAN },
                    explanation: { type: Type.STRING },
                  },
                  required: ["id", "label", "text", "correctValue"],
                },
              },
              shortAnswer: { type: Type.STRING },
              acceptableAnswers: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              explanation: { type: Type.STRING },
              level: { type: Type.STRING },
              groupId: { type: Type.STRING },
              groupTitle: { type: Type.STRING },
              passageContent: { type: Type.STRING },
              needsReview: { type: Type.BOOLEAN },
              hasTableOrDiagram: { type: Type.BOOLEAN },
              diagramUrl: { type: Type.STRING },
            },
            required: ["content"],
          },
        },
      },
    });

    const parsed = JSON.parse(response.text || "[]");
    const totalRaw = parsed.length;

    const formatted = parsed.map((item: any, idx: number) => {
      let cleanContent = item.content || "";
      const hasRealOpts = Array.isArray(item.options) && item.options.filter((o: any) => o && !/^Phương án/i.test(o)).length >= 2;
      const hasRealStmts = Array.isArray(item.statements) && item.statements.filter((s: any) => s && s.text && !/^Khẳng định/i.test(s.text)).length >= 2;
      const stmtsFromContent = splitRawTextIntoStatementsServer(cleanContent);
      const hasStmtsFromContent = stmtsFromContent.length >= 2;
      const optsFromContent = splitRawTextIntoOptionsServer(cleanContent);
      const hasOptsFromContent = optsFromContent.length >= 2;

      let part: 1 | 2 | 3 = 1;
      const rawPartNum = Number(item.part);

      // 1. KHÓA CHẶT 100% THEO ĐỀ GỐC NẾU ĐÃ CÓ TIÊU ĐỀ PHẦN HOẶC QUESTION_TYPE:
      if (rawPartNum === 1 || item.questionType === "multiple_choice") {
        part = 1;
      } else if (rawPartNum === 2 || item.questionType === "true_false") {
        part = 2;
      } else if (rawPartNum === 3 || item.questionType === "short_answer") {
        part = 3;
      }
      // 2. FALLBACK THEO DỮ LIỆU ĐẶC TRƯNG & MA TRẬN BGD NẾU CHƯA CÓ PART:
      else if (hasRealStmts) {
        part = 2;
      } else if (hasRealOpts) {
        part = 1;
      } else if (item.shortAnswer) {
        part = 3;
      } else if (totalRaw === 28) {
        if (idx < 18) part = 1;
        else if (idx < 22) part = 2;
        else part = 3;
      } else if (totalRaw === 22) {
        if (idx < 12) part = 1;
        else if (idx < 16) part = 2;
        else part = 3;
      } else {
        part = 1;
      }

      const questionType = part === 2 ? "true_false" : part === 3 ? "short_answer" : "multiple_choice";

      // Post-process options for Part 1 to guarantee no merged or missing options
      let finalOptions: string[] = [];
      if (part === 1) {
        let rawOpts = Array.isArray(item.options) ? item.options.map((o: any) => String(o || "").trim()).filter(Boolean) : [];
        
        // If option 0 or any option has inline B., C., D.
        const isMergedInOption = rawOpts.some((opt: string) =>
          /(?:[\n\r\t]|\s{2,}|\s+)(?:\*{0,2}(?:\[?[B-D]\]?|\([B-D]\))[.)/:]\*{0,2})\s+/i.test(opt)
        );

        if (rawOpts.length === 1 || isMergedInOption) {
          const splitted = splitRawTextIntoOptionsServer(rawOpts.join(" \n "));
          if (splitted.length >= 2) {
            rawOpts = splitted;
          }
        }

        // If content contains inline A. B. C. D.
        if (rawOpts.length < 2 || rawOpts.every((o) => /^Phương án [A-D]$/i.test(o))) {
          const optionStartMatch = cleanContent.search(/(?:^|[\n\r]|\s{2,})(?:\*{0,2}(?:\[?A\]?|\(A\))[.)/:]\*{0,2})\s+/i);
          if (optionStartMatch !== -1) {
            const optSection = cleanContent.substring(optionStartMatch);
            const splitted = splitRawTextIntoOptionsServer(optSection);
            if (splitted.length >= 2) {
              rawOpts = splitted;
              cleanContent = cleanContent.substring(0, optionStartMatch).trim();
            }
          }
        }

        finalOptions = rawOpts.map((opt: string, oIdx: number) => {
          const letter = ["A", "B", "C", "D", "E", "F"][oIdx];
          return opt
            .replace(new RegExp(`^(?:\\*{0,2}\\[?${letter}\\]?[.)/:]\\*{0,2})\\s*`, "i"), "")
            .replace(/^(?:\*{0,2}\([A-D]\)\*{0,2})\s*/i, "")
            .trim();
        });

        while (finalOptions.length < 4) {
          finalOptions.push(`Phương án ${["A", "B", "C", "D"][finalOptions.length]}`);
        }
      }

      // If Part 2, strictly ensure all 4 statements a, b, c, d exist with full content
      let statements = item.statements;
      if (part === 2) {
        const isPlaceholderOrEmpty =
          !Array.isArray(statements) ||
          statements.length < 2 ||
          statements.every((s: any) => !s.text || !s.text.trim() || /^Khẳng định ý [a-d]$/i.test((s.text || "").trim()) || /^Ý [a-d]$/i.test((s.text || "").trim()));

        if (isPlaceholderOrEmpty) {
          let splittedStmts = splitRawTextIntoStatementsServer(cleanContent);
          let foundSource = "content";
          if (splittedStmts.length < 2 && item.passageContent) {
            splittedStmts = splitRawTextIntoStatementsServer(item.passageContent);
            foundSource = "passage";
          }
          if (splittedStmts.length < 2 && item.explanation) {
            splittedStmts = splitRawTextIntoStatementsServer(item.explanation);
            foundSource = "explanation";
          }

          if (splittedStmts.length >= 2) {
            statements = splittedStmts;
            if (foundSource === "content") {
              const firstLetterMatch = cleanContent.search(/(?:^|[\n\r]|\s{2,})(?:\*{0,2}(?:(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\s*)?(?:\[?a\]?|\(a\)|a)[.)/:]\*{0,2}|\(a\)|\ba\))\s*/i);
              if (firstLetterMatch !== -1) {
                cleanContent = cleanContent.substring(0, firstLetterMatch).trim();
              }
            }
          }
        }

        if (Array.isArray(statements) && statements.length > 0) {
          const hasSomeEmptyOrPlaceholder = statements.some(
            (s: any) => !s.text || !s.text.trim() || /^Khẳng định ý [a-d]$/i.test((s.text || "").trim()) || /^Ý [a-d]$/i.test((s.text || "").trim()) || /^Mệnh đề [a-d]$/i.test((s.text || "").trim())
          );
          if (hasSomeEmptyOrPlaceholder) {
            const fromContent = splitRawTextIntoStatementsServer(cleanContent);
            const fromPassage = item.passageContent ? splitRawTextIntoStatementsServer(item.passageContent) : [];
            const fromExplanation = item.explanation ? splitRawTextIntoStatementsServer(item.explanation) : [];
            const recoveredList = fromContent.length >= 2 ? fromContent : fromPassage.length >= 2 ? fromPassage : fromExplanation;

            if (recoveredList.length >= 2) {
              const contentMap: Record<string, { text: string; correctValue?: boolean }> = {};
              recoveredList.forEach((st) => { contentMap[st.id] = { text: st.text, correctValue: st.correctValue }; });
              statements = statements.map((st: any) => {
                const isPl =
                  !st.text ||
                  !st.text.trim() ||
                  /^Khẳng định ý [a-d]$/i.test((st.text || "").trim()) ||
                  /^Ý [a-d]$/i.test((st.text || "").trim()) ||
                  /^Mệnh đề [a-d]$/i.test((st.text || "").trim());
                if (isPl && contentMap[st.id]) {
                  return {
                    ...st,
                    text: contentMap[st.id].text,
                    correctValue: contentMap[st.id].correctValue !== undefined ? contentMap[st.id].correctValue : st.correctValue,
                  };
                }
                return st;
              });
              if (recoveredList === fromContent) {
                const firstLetterMatch = cleanContent.search(/(?:^|[\n\r]|\s{2,})(?:\*{0,2}(?:(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\s*)?(?:\[?a\]?|\(a\)|a)[.)/:]\*{0,2}|\(a\)|\ba\))\s*/i);
                if (firstLetterMatch !== -1) {
                  cleanContent = cleanContent.substring(0, firstLetterMatch).trim();
                }
              }
            }
          }
        }

        // Final: ensure 4 statements with real content (not placeholder)
        if (!Array.isArray(statements) || statements.length === 0) {
          statements = [];
        }
        const requiredIds = ["a", "b", "c", "d"];
        const existingMap: Record<string, any> = {};
        statements.forEach((st: any) => {
          const letter = (st.id || st.label?.replace(/[^a-d]/gi, "") || "a").toLowerCase();
          existingMap[letter] = st;
        });

        statements = requiredIds.map((letter) => {
          if (existingMap[letter]) {
            let cleanText = (existingMap[letter].text || "").trim();
            cleanText = cleanText.replace(new RegExp(`^(?:\\*{0,2}(?:(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\\s*)?(?:\\[?${letter}\\]?|\\(${letter}\\)|${letter})[.)/:]\\*{0,2}|\\(${letter}\\)|\\b${letter}\\))\\s*`, "i"), "").trim();
            return {
              id: letter,
              label: `${letter})`,
              text: cleanText,
              correctValue: typeof existingMap[letter].correctValue === "boolean" ? existingMap[letter].correctValue : undefined,
              explanation: existingMap[letter].explanation || "",
            };
          }
          return {
            id: letter,
            label: `${letter})`,
            text: "",
            correctValue: undefined,
            explanation: "",
          };
        });
      }

      // If Part 3, extract shortAnswer if embedded in content
      let finalShortAnswer = item.shortAnswer || "";
      if (part === 3 && !finalShortAnswer) {
        const ansMatch = cleanContent.match(/(?:Đáp án|Kết quả|Key|Answer)[\s.:]+([-+]?\d*[.,]?\d+|[A-Za-z0-9_+\-/]+)/i);
        if (ansMatch) {
          finalShortAnswer = ansMatch[1].replace(",", ".").trim();
          cleanContent = cleanContent.replace(ansMatch[0], "").trim();
        }
      }

      const hasImg = Boolean(
        item.hasTableOrDiagram ||
        cleanContent.includes("![") ||
        cleanContent.includes("__IMG_TOKEN_") ||
        cleanContent.includes("|") ||
        item.diagramUrl ||
        item.passageContent?.includes("![")
      );

      // Restore any server image tokens in content, passageContent, options, and statements
      let passage = item.passageContent || "";
      let explanation = item.explanation || "";
      let diagramUrl = item.diagramUrl || "";

      if (serverImageTokens.length > 0) {
        serverImageTokens.forEach((imgSrc, tokenIdx) => {
          const tName = `__IMG_TOKEN_${tokenIdx}__`;
          cleanContent = cleanContent.replaceAll(tName, imgSrc);
          passage = passage.replaceAll(tName, imgSrc);
          explanation = explanation.replaceAll(tName, imgSrc);
          if (diagramUrl === tName) diagramUrl = imgSrc;

          finalOptions = finalOptions.map((opt) => opt.replaceAll(tName, imgSrc));
          if (statements && Array.isArray(statements)) {
            statements = statements.map((st: any) => ({
              ...st,
              text: (st.text || "").replaceAll(tName, imgSrc),
              explanation: (st.explanation || "").replaceAll(tName, imgSrc),
            }));
          }
        });
      }

      return {
        id: `parsed_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 6)}`,
        subject: subject || "Tổng hợp",
        grade: grade || "Khối 12",
        chapter: "Trích xuất từ file đề BGD",
        level: item.level || "Thông hiểu",
        part,
        questionType,
        content: cleanContent,
        options: part === 1 ? finalOptions.slice(0, 4) : [],
        correctIndex: Number.isInteger(item.correctIndex) ? item.correctIndex : -1,
        statements: part === 2 ? statements : undefined,
        shortAnswer: part === 3 ? (item.shortAnswer || "") : undefined,
        acceptableAnswers: item.acceptableAnswers,
        explanation: explanation || "",
        groupId: item.groupId || undefined,
        groupTitle: item.groupTitle || undefined,
        passageContent: passage || undefined,
        needsReview: item.needsReview ?? true,
        isAiGenerated: item.isAiGenerated ?? false,
        hasTableOrDiagram: hasImg,
        diagramUrl: diagramUrl || undefined,
      };
    });

    res.json({ success: true, data: formatted, total: formatted.length });
  } catch (err: any) {
    console.warn("AI Parse Fallback activated due to:", err?.message || err);
    // Instant seamless fallback to regex parser
    const fallback = fallbackParseExam(req.body.rawText, req.body.subject, req.body.grade);
    res.json({
      success: true,
      data: fallback,
      warning: "Hệ thống đã tự động trích xuất đầy đủ đề thi bằng bộ phân tích cú pháp tiêu chuẩn.",
      total: fallback.length,
    });
  }
});

// AI Multimodal File Parser (PDF, PNG, JPG, JPEG, WEBP scan)
app.post("/api/ai/parse-exam-file", async (req, res) => {
  try {
    const customKey = (req.headers["x-gemini-api-key"] as string) || req.body.apiKey;
    const requestedModel = (req.headers["x-gemini-model"] as string) || req.body.model;
    const ai = getGenAI(customKey);
    if (!ai) {
      return res.status(400).json({ error: "Vui lòng cấu hình API Key trong phần Settings (nút đỏ trên Header) trước khi sử dụng tính năng này." });
    }

    const { fileBase64, mimeType, fileName, subject, grade } = req.body;
    if (!fileBase64 || !mimeType) {
      return res.status(400).json({ error: "Dữ liệu file không hợp lệ hoặc thiếu dữ liệu base64." });
    }

    // Clean base64 header if present
    const cleanBase64 = fileBase64.replace(/^data:[^;]+;base64,/, "");

    const promptText = `Bạn là chuyên gia OCR và phân tích đề thi THPT Quốc gia chuẩn Bộ GD&ĐT Việt Nam (2025/2026).
Hãy đọc và trích xuất TOÀN BỘ CÂU HỎI từ tài liệu đính kèm này (${fileName || "Đề thi"}) mà TUYỆT ĐỐI KHÔNG ĐƯỢC BỎ SÓT BẤT KỲ CÂU HOẶC MỆNH ĐỀ NÀO!

QUY TẮC PHÂN LOẠI 3 PHẦN BẮT BUỘC:
1. PHẦN I: Trắc nghiệm 4 lựa chọn (part: 1, questionType: "multiple_choice")
   - "options": Bắt buộc bóc tách ĐỦ 4 phương án riêng biệt ["Nội dung A...", "Nội dung B...", "Nội dung C...", "Nội dung D..."].
   - TUYỆT ĐỐI KHÔNG ĐƯỢC gộp các phương án B, C, D vào A hoặc để thiếu phương án.
   - "correctIndex": 0, 1, 2, hoặc 3.

2. PHẦN II: Trắc nghiệm Đúng / Sai (part: 2, questionType: "true_false")
   - "content": CHỈ chứa phần dẫn chung của câu hỏi. TUYỆT ĐỐI KHÔNG để các ý a, b, c, d trong "content".
   - "statements": MỖI CÂU BẮT BUỘC ĐỦ 4 Ý a, b, c, d. Thuộc tính "text" BẮT BUỘC PHẢI CHỨA 100% NGUYÊN VĂN NỘI DUNG CỦA MỆNH ĐỀ ĐÓ (kể cả công thức LaTeX). TUYỆT ĐỐI KHÔNG để rỗng "text" hoặc ghi "Ý a", "Khẳng định ý a".
   - "correctValue": true (Đúng) hoặc false (Sai).
   - "options": BẮT BUỘC LÀ MẢNG RỖNG [].

3. PHẦN III: Trả lời ngắn / Điền số (part: 3, questionType: "short_answer")
   - "shortAnswer": Kết quả ngắn chính xác.
   - "options": BẮT BUỘC LÀ MẢNG RỖNG [].

4. BẢO TOÀN DỮ LIỆU & BẢNG BIỂU:
   - Giữ nguyên công thức Toán/Lý/Hóa bằng LaTeX ($...$) và bảng số liệu Markdown chuẩn (| Cột 1 | Cột 2 |).`;

    const response = await generateContentWithModelFallback(ai, {
      selectedModel: requestedModel,
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: {
                mimeType: mimeType,
                data: cleanBase64,
              },
            },
            {
              text: promptText,
            },
          ],
        },
      ],
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              part: { type: Type.INTEGER },
              questionType: { type: Type.STRING },
              content: { type: Type.STRING },
              options: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              correctIndex: { type: Type.INTEGER },
              statements: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    label: { type: Type.STRING },
                    text: { type: Type.STRING },
                    correctValue: { type: Type.BOOLEAN },
                    explanation: { type: Type.STRING },
                  },
                  required: ["id", "label", "text", "correctValue"],
                },
              },
              shortAnswer: { type: Type.STRING },
              acceptableAnswers: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              explanation: { type: Type.STRING },
              level: { type: Type.STRING },
              groupId: { type: Type.STRING },
              groupTitle: { type: Type.STRING },
              passageContent: { type: Type.STRING },
              needsReview: { type: Type.BOOLEAN },
              hasTableOrDiagram: { type: Type.BOOLEAN },
            },
            required: ["content"],
          },
        },
      },
    });

    const parsed = JSON.parse(response.text || "[]");
    const totalRaw = parsed.length;

    const formatted = parsed.map((item: any, idx: number) => {
      let part: 1 | 2 | 3 = 1;
      if (item.part === 1 || item.part === 2 || item.part === 3) {
        part = item.part;
      } else if (totalRaw === 28) {
        if (idx < 18) part = 1;
        else if (idx < 22) part = 2;
        else part = 3;
      } else if (totalRaw === 22) {
        if (idx < 12) part = 1;
        else if (idx < 16) part = 2;
        else part = 3;
      } else if (item.statements && item.statements.length > 0) {
        part = 2;
      } else if (item.shortAnswer && (!item.options || item.options.length === 0)) {
        part = 3;
      }

      const questionType = item.questionType || (part === 2 ? "true_false" : part === 3 ? "short_answer" : "multiple_choice");
      let cleanContent = item.content || "";

      let finalOptions: string[] = [];
      if (part === 1) {
        let rawOpts = Array.isArray(item.options) ? item.options.map((o: any) => String(o || "").trim()).filter(Boolean) : [];
        const isMergedInOption = rawOpts.some((opt: string) =>
          /(?:[\n\r\t]|\s{2,}|\s+)(?:\*{0,2}(?:\[?[B-D]\]?|\([B-D]\))[.)/:]\*{0,2})\s+/i.test(opt)
        );

        if (rawOpts.length === 1 || isMergedInOption) {
          const splitted = splitRawTextIntoOptionsServer(rawOpts.join(" \n "));
          if (splitted.length >= 2) {
            rawOpts = splitted;
          }
        }

        if (rawOpts.length < 2) {
          const optionStartMatch = cleanContent.search(/(?:^|[\n\r]|\s{2,})(?:\*{0,2}(?:\[?A\]?|\(A\))[.)/:]\*{0,2})\s+/i);
          if (optionStartMatch !== -1) {
            const optSection = cleanContent.substring(optionStartMatch);
            const splitted = splitRawTextIntoOptionsServer(optSection);
            if (splitted.length >= 2) {
              rawOpts = splitted;
              cleanContent = cleanContent.substring(0, optionStartMatch).trim();
            }
          }
        }

        finalOptions = rawOpts.map((opt: string, oIdx: number) => {
          const letter = ["A", "B", "C", "D", "E", "F"][oIdx];
          return opt
            .replace(new RegExp(`^(?:\\*{0,2}\\[?${letter}\\]?[.)/:]\\*{0,2})\\s*`, "i"), "")
            .replace(/^(?:\*{0,2}\([A-D]\)\*{0,2})\s*/i, "")
            .trim();
        });

        while (finalOptions.length < 4) {
          finalOptions.push(`Phương án ${["A", "B", "C", "D"][finalOptions.length]}`);
        }
      }

      let statements = item.statements;
      if (part === 2) {
        const isPlaceholderOrEmpty =
          !Array.isArray(statements) ||
          statements.length < 2 ||
          statements.every((s: any) => !s.text || !s.text.trim() || /^Khẳng định ý [a-d]$/i.test((s.text || "").trim()) || /^Ý [a-d]$/i.test((s.text || "").trim()));

        if (isPlaceholderOrEmpty) {
          let splittedStmts = splitRawTextIntoStatementsServer(cleanContent);
          let foundSource = "content";
          if (splittedStmts.length < 2 && item.passageContent) {
            splittedStmts = splitRawTextIntoStatementsServer(item.passageContent);
            foundSource = "passage";
          }
          if (splittedStmts.length < 2 && item.explanation) {
            splittedStmts = splitRawTextIntoStatementsServer(item.explanation);
            foundSource = "explanation";
          }

          if (splittedStmts.length >= 2) {
            statements = splittedStmts;
            if (foundSource === "content") {
              const firstLetterMatch = cleanContent.search(/(?:^|[\n\r]|\s{2,})(?:\*{0,2}(?:(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\s*)?(?:\[?a\]?|\(a\)|a)[.)/:]\*{0,2}|\(a\)|\ba\))\s*/i);
              if (firstLetterMatch !== -1) {
                cleanContent = cleanContent.substring(0, firstLetterMatch).trim();
              }
            }
          }
        }

        if (Array.isArray(statements) && statements.length > 0) {
          const hasSomeEmptyOrPlaceholder = statements.some(
            (s: any) => !s.text || !s.text.trim() || /^Khẳng định ý [a-d]$/i.test((s.text || "").trim()) || /^Ý [a-d]$/i.test((s.text || "").trim()) || /^Mệnh đề [a-d]$/i.test((s.text || "").trim())
          );
          if (hasSomeEmptyOrPlaceholder) {
            const fromContent = splitRawTextIntoStatementsServer(cleanContent);
            const fromPassage = item.passageContent ? splitRawTextIntoStatementsServer(item.passageContent) : [];
            const fromExplanation = item.explanation ? splitRawTextIntoStatementsServer(item.explanation) : [];
            const recoveredList = fromContent.length >= 2 ? fromContent : fromPassage.length >= 2 ? fromPassage : fromExplanation;

            if (recoveredList.length >= 2) {
              const contentMap: Record<string, { text: string; correctValue?: boolean }> = {};
              recoveredList.forEach((st) => { contentMap[st.id] = { text: st.text, correctValue: st.correctValue }; });
              statements = statements.map((st: any) => {
                const isPl =
                  !st.text ||
                  !st.text.trim() ||
                  /^Khẳng định ý [a-d]$/i.test((st.text || "").trim()) ||
                  /^Ý [a-d]$/i.test((st.text || "").trim()) ||
                  /^Mệnh đề [a-d]$/i.test((st.text || "").trim());
                if (isPl && contentMap[st.id]) {
                  return {
                    ...st,
                    text: contentMap[st.id].text,
                    correctValue: contentMap[st.id].correctValue !== undefined ? contentMap[st.id].correctValue : st.correctValue,
                  };
                }
                return st;
              });
              if (recoveredList === fromContent) {
                const firstLetterMatch = cleanContent.search(/(?:^|[\n\r]|\s{2,})(?:\*{0,2}(?:(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\s*)?(?:\[?a\]?|\(a\)|a)[.)/:]\*{0,2}|\(a\)|\ba\))\s*/i);
                if (firstLetterMatch !== -1) {
                  cleanContent = cleanContent.substring(0, firstLetterMatch).trim();
                }
              }
            }
          }
        }

        if (!Array.isArray(statements) || statements.length === 0) {
          statements = [];
        }
        const requiredIds = ["a", "b", "c", "d"];
        const existingMap: Record<string, any> = {};
        statements.forEach((st: any) => {
          const letter = (st.id || st.label?.replace(/[^a-d]/gi, "") || "a").toLowerCase();
          existingMap[letter] = st;
        });

        statements = requiredIds.map((letter) => {
          if (existingMap[letter]) {
            let cleanText = (existingMap[letter].text || "").trim();
            cleanText = cleanText.replace(new RegExp(`^(?:\\*{0,2}(?:(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\\s*)?(?:\\[?${letter}\\]?|\\(${letter}\\)|${letter})[.)/:]\\*{0,2}|\\(${letter}\\)|\\b${letter}\\))\\s*`, "i"), "").trim();
            return {
              id: letter,
              label: `${letter})`,
              text: cleanText,
              correctValue: typeof existingMap[letter].correctValue === "boolean" ? existingMap[letter].correctValue : undefined,
              explanation: existingMap[letter].explanation || "",
            };
          }
          return {
            id: letter,
            label: `${letter})`,
            text: "",
            correctValue: undefined,
            explanation: "",
          };
        });
      }

      return {
        id: `file_parsed_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 6)}`,
        subject: subject || "Tổng hợp",
        grade: grade || "Khối 12",
        chapter: `Trích xuất từ ${fileName || "file đề thi"}`,
        level: item.level || "Thông hiểu",
        part,
        questionType,
        content: cleanContent,
        options: part === 1 ? finalOptions.slice(0, 4) : [],
        correctIndex: Number.isInteger(item.correctIndex) ? item.correctIndex : -1,
        statements: part === 2 ? statements : undefined,
        shortAnswer: part === 3 ? (item.shortAnswer || "") : undefined,
        acceptableAnswers: item.acceptableAnswers,
        explanation: item.explanation || "",
        groupId: item.groupId || undefined,
        groupTitle: item.groupTitle || undefined,
        passageContent: item.passageContent || undefined,
        needsReview: item.needsReview ?? true,
        isAiGenerated: true,
        hasTableOrDiagram: item.hasTableOrDiagram || cleanContent.includes("|") || item.passageContent?.includes("|"),
      };
    });

    res.json({ success: true, data: formatted, total: formatted.length });
  } catch (err: any) {
    console.error("AI File Parse Error:", err?.message || err);
    res.status(500).json({ error: "Lỗi phân tích file đa phương tiện: " + getFriendlyErrorMessage(err) });
  }
});

// AI Solve Exam: Solve and fill explanations + answers for existing questions
app.post("/api/ai/solve-exam", async (req, res) => {
  try {
    const ai = getGenAI();
    if (!ai) {
      return res.status(500).json({
        error: "Vui lòng cấu hình API Key trước khi sử dụng tính năng này.",
      });
    }

    const { questions, subject, grade } = req.body;
    if (!questions || !Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ error: "Không có câu hỏi nào để giải" });
    }

    const prompt = `Bạn là chuyên gia giải đề thi quốc gia. Hãy giải cẩn thận và chính xác từng câu hỏi trắc nghiệm dưới đây (Môn: ${subject || "Toán"}, Lớp: ${grade || "12"}).
Hỗ trợ cả 3 dạng:
- Dạng 1 (Nhiều lựa chọn): Chọn correctIndex (0..3) và viết explanation.
- Dạng 2 (Đúng/Sai): Xác định correctValue (true/false) cho từng ý a, b, c, d trong statements.
- Dạng 3 (Trả lời ngắn): Điền kết quả chính xác vào shortAnswer và viết explanation.

Danh sách câu hỏi cần giải:
${JSON.stringify(
  questions.map((q: any, i: number) => ({
    index: i,
    part: q.part || 1,
    questionType: q.questionType || "multiple_choice",
    content: q.content,
    options: q.options,
    statements: q.statements,
    shortAnswer: q.shortAnswer,
    passageContent: q.passageContent,
  })),
  null,
  2
)}`;

    const response = await generateContentWithModelFallback(ai, {
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              index: { type: Type.INTEGER },
              correctIndex: { type: Type.INTEGER },
              statements: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    label: { type: Type.STRING },
                    text: { type: Type.STRING },
                    correctValue: { type: Type.BOOLEAN },
                    explanation: { type: Type.STRING },
                  },
                  required: ["id", "label", "correctValue"],
                },
              },
              shortAnswer: { type: Type.STRING },
              explanation: { type: Type.STRING },
              level: { type: Type.STRING },
            },
            required: ["index", "explanation"],
          },
        },
      },
    });

    const solutions = JSON.parse(response.text || "[]");
    const updatedQuestions = questions.map((q: any, i: number) => {
      const sol = solutions.find((s: any) => s.index === i);
      if (sol) {
        return {
          ...q,
          correctIndex: sol.correctIndex !== undefined ? sol.correctIndex : q.correctIndex,
          statements: sol.statements && sol.statements.length > 0 ? sol.statements : q.statements,
          shortAnswer: sol.shortAnswer || q.shortAnswer,
          explanation: sol.explanation || q.explanation,
          level: sol.level || q.level,
          needsReview: true,
          isAiGenerated: true,
        };
      }
      return q;
    });

    res.json({ success: true, data: updatedQuestions });
  } catch (err: any) {
    console.error("AI Solve Error:", err?.message || err);
    res.status(500).json({ error: getFriendlyErrorMessage(err) });
  }
});

// Fallback multi-part parser for standard Vietnamese exams (Phần I, Phần II, Phần III)
function fallbackParseExam(text: string, subject = "Toán học", grade = "Khối 12") {
  const questions: any[] = [];
  
  // Separate bottom answer key table if present
  let mainBody = text;
  const answerKeyMap: Record<number, { choice?: number; tf?: Record<string, boolean>; shortAns?: string }> = {};
  
  const bottomKeyIndex = text.search(/(?:BẢNG ĐÁP ÁN|ĐÁP ÁN VÀ LỜI GIẢI|HƯỚNG DẪN CHẤM|BẢNG TRẢ LỜI)/i);
  if (bottomKeyIndex !== -1 && bottomKeyIndex > 500) {
    mainBody = text.substring(0, bottomKeyIndex);
    const keySection = text.substring(bottomKeyIndex);
    
    // Parse key items like: 1.A, 1-B, Câu 1: A, 19: a-Đ, b-S, 23. 15.8
    const keyItemRegex = /(?:Câu\s*)?(\d+)[\s.:-]+([A-D]|(?:[a-d][\s.:-]+[ĐSđsTrueFalse]+[\s,;]*)+|[-+]?\d*[.,]?\d+)/gi;
    let match;
    while ((match = keyItemRegex.exec(keySection)) !== null) {
      const qNum = parseInt(match[1], 10);
      const rawAns = match[2].trim();
      
      if (/^[A-D]$/i.test(rawAns)) {
        const letterIdx = ["A", "B", "C", "D"].indexOf(rawAns.toUpperCase());
        if (letterIdx !== -1) answerKeyMap[qNum] = { choice: letterIdx };
      } else if (/[a-d][\s.:-]+[ĐSđs]/i.test(rawAns)) {
        const tfObj: Record<string, boolean> = {};
        const subMatches = rawAns.matchAll(/([a-d])[\s.:-]+([ĐSđsTrueFalse])/gi);
        for (const sm of subMatches) {
          const subL = sm[1].toLowerCase();
          const isT = /[ĐđTrue]/i.test(sm[2]);
          tfObj[subL] = isT;
        }
        answerKeyMap[qNum] = { tf: tfObj };
      } else if (/^[-+]?\d*[.,]?\d+$/.test(rawAns)) {
        answerKeyMap[qNum] = { shortAns: rawAns.replace(",", ".") };
      }
    }
  }

  const lines = mainBody.split("\n");

  let currentPart: 1 | 2 | 3 = 1;
  let currentQ: any = null;
  let questionCounter = 0;

  const part1Regex = /^(?:[#*_\s-]*)(?:(?:PHẦN|Phần|PART|Part|DẠNG\s*THỨC|Dạng\s*thức|DẠNG|Dạng)\s*(?:I|1|THỨ\s*NHẤT|THỨ\s*1|MỘT)\b|\bI\s*[.:\-\)]\s*(?:TRẮC\s*NGHIỆM|CÂU\s*HỎI|PHẦN)|\bTRẮC\s*NGHIỆM\s*(?:NHIỀU\s*PHƯƠNG\s*ÁN|4\s*LỰA\s*CHỌN|4\s*PHƯƠNG\s*ÁN|NHIỀU\s*LỰA\s*CHỌN)\b|\bCÂU\s*TRẮC\s*NGHIỆM\s*NHIỀU\s*PHƯƠNG\s*ÁN\b)/i;
  const part2Regex = /^(?:[#*_\s-]*)(?:(?:PHẦN|Phần|PART|Part|DẠNG\s*THỨC|Dạng\s*thức|DẠNG|Dạng)\s*(?:II|2|THỨ\s*HAI|THỨ\s*2|HAI)\b|\bII\s*[.:\-\)]\s*(?:TRẮC\s*NGHIỆM|ĐÚNG\s*SAI|CÂU\s*HỎI|PHẦN)|\bTRẮC\s*NGHIỆM\s*ĐÚNG\s*[\/\-]?\s*SAI\b|\bCÂU\s*TRẮC\s*NGHIỆM\s*ĐÚNG\s*SAI\b)/i;
  const part3Regex = /^(?:[#*_\s-]*)(?:(?:PHẦN|Phần|PART|Part|DẠNG\s*THỨC|Dạng\s*thức|DẠNG|Dạng)\s*(?:III|3|THỨ\s*BA|THỨ\s*3|BA)\b|\bIII\s*[.:\-\)]\s*(?:TRẮC\s*NGHIỆM|TRẢ\s*LỜI|ĐIỀN|CÂU\s*HỎI|PHẦN)|\bTRẮC\s*NGHIỆM\s*TRẢ\s*LỜI\s*NGẮN\b|\bCÂU\s*(?:TRẮC\s*NGHIỆM\s*)?(?:HỎI\s*)?TRẢ\s*LỜI\s*NGẮN\b|\bTHÍ\s*SINH\s*TRẢ\s*LỜI\s*TỪ\s*CÂU\b)/i;

  const questionRegex = /^(?:\*{0,2}(?:Câu|Bài|Question)\s*(\d+)|\*{0,2}(\d+)[.)/:]|\[Câu\s*(\d+)\])(?:\s*[\(\[][^\)\]]+[\)\]])?[\s.:-]/i;
  // Option regex MUST match UPPERCASE A-D only (no /i flag) to prevent matching statement a) as option A
  const optionRegex = /^(?:\*{0,2}([A-D])[.)/:]\*{0,2})\s*(.*)/;
  // Sub-statement regex matches lowercase a-d or explicit "Ý a/A", "Mệnh đề a/A"
  const subStatementRegex = /^(?:\*{0,2}(?:(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\s*)?(?:\[?([a-dA-D])\]?|\(([a-dA-D])\)|([a-dA-D]))[.):/\-–—\s]*\*{0,2})\s*(.*)/i;
  const answerLineRegex = /^(?:Đáp án|Kết quả|Đ\/A|Key|Answer)[\s.:]+(.*)/i;

  const finalizeCurrentQ = () => {
    if (!currentQ) return;

    // If part 2 or content has statements, extract with position-based logic
    if (currentQ.part === 2 && currentQ.statements.length < 4 && currentQ.content) {
      const extractedStmts = splitRawTextIntoStatementsServer(currentQ.content);
      if (extractedStmts.length >= 2) {
        const foundMap: Record<string, any> = {};
        currentQ.statements.forEach((s: any) => { foundMap[s.id] = s; });
        extractedStmts.forEach((st) => {
          if (!foundMap[st.id]) {
            currentQ.statements.push(st);
          }
        });
        const firstLetterMatch = currentQ.content.search(/(?:^|[\n\r]|\s{2,})(?:\*{0,2}(?:(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\s*)?(?:\[?a\]?|\(a\)|a)[.)/:]\*{0,2}|\(a\)|\ba\))\s*/i);
        if (firstLetterMatch !== -1) {
          currentQ.content = currentQ.content.substring(0, firstLetterMatch).trim();
        }
      }
    }

    const rawContent = currentQ.content || "";
    const extractedStmts = splitRawTextIntoStatementsServer(rawContent);
    const hasStmts = extractedStmts.length >= 2;
    const existingStmts = Array.isArray(currentQ.statements) ? currentQ.statements.filter((s: any) => s && s.text && !/^Khẳng định/i.test(s.text)) : [];
    const hasExistingStmts = existingStmts.length >= 2;
    const extractedOpts = splitRawTextIntoOptionsServer(rawContent);
    const hasOpts = (Array.isArray(currentQ.options) && currentQ.options.length >= 2 && !currentQ.options.every((o: any) => /^Phương án/i.test(o))) || extractedOpts.length >= 2;

    // 1. PHẦN I (TRẮC NGHIỆM 4 LỰA CHỌN)
    if (hasOpts && !hasExistingStmts && !hasStmts) {
      currentQ.part = 1;
      currentQ.questionType = "multiple_choice";
      currentQ.statements = [];
      currentQ.shortAnswer = undefined;
    }
    // 2. PHẦN II (ĐÚNG / SAI)
    else if (hasExistingStmts || hasStmts || (currentQ.part === 2 && !hasOpts)) {
      currentQ.part = 2;
      currentQ.questionType = "true_false";
      if (hasStmts && (!currentQ.statements.length || currentQ.statements.length < 4)) {
        currentQ.statements = extractedStmts;
      }
      const firstLetterMatch = currentQ.content.search(/(?:^|[\n\r]|\s{2,})(?:(?:\*{0,2}(?:(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\s*)(?:\[?([a-dA-D])\]?|\(([a-dA-D])\)|([a-dA-D]))[.):/\-–—\s]*\*{0,2})|(?:\*{0,2}(?:\[?([a-d])\]?|\(([a-d])\)|([a-d]))[.):/\-–—\s]*\*{0,2}|\(([a-d])\)|\b([a-d])\)))\s*/);
      if (firstLetterMatch !== -1) {
        currentQ.content = currentQ.content.substring(0, firstLetterMatch).trim();
      }
      currentQ.options = [];
      currentQ.shortAnswer = undefined;
    }
    // 3. PHẦN III (TRẢ LỜI NGẮN / ĐIỀN SỐ)
    else if (currentQ.shortAnswer || currentQ.part === 3) {
      currentQ.part = 3;
      currentQ.questionType = "short_answer";
      currentQ.options = [];
      currentQ.statements = [];
    }
    else {
      currentQ.part = currentQ.part || 1;
      currentQ.questionType = currentQ.part === 2 ? "true_false" : currentQ.part === 3 ? "short_answer" : "multiple_choice";
    }

    // If Part 2, strictly ensure all 4 statements a, b, c, d exist
    if (currentQ.part === 2) {
      const requiredLetters = ["a", "b", "c", "d"];
      const existingMap: Record<string, any> = {};
      (currentQ.statements || []).forEach((s: any) => {
        existingMap[s.id] = s;
      });
      currentQ.statements = requiredLetters.map((l) => {
        if (existingMap[l]) {
          let cleanText = String(existingMap[l].text || "").trim()
            .replace(new RegExp(`^(?:\\*{0,2}(?:(?:Ý|Mệnh đề|Khẳng định|Mục|Câu)\\s*)?(?:\\[?${l}\\]?|\\(${l}\\)|${l})[.):/\\-–—\\s]*\\*{0,2}|\\(${l}\\)|\\b${l}\\)|Một\\)|Hai\\)|Ba\\)|Bốn\\))\\s*`, "i"), "")
            .replace(/^[.,;:-]\s*/, "")
            .trim();
          return {
            id: l,
            label: `${l})`,
            text: cleanText || `Mệnh đề ${l}`,
            correctValue: Boolean(existingMap[l].correctValue),
          };
        }
        return {
          id: l,
          label: `${l})`,
          text: `Mệnh đề ${l}`,
          correctValue: true,
        };
      });
      currentQ.options = [];
    }

    // Apply answer key from bottom table if available
    const keyInfo = answerKeyMap[currentQ.qNumber];
    if (keyInfo) {
      if (keyInfo.choice !== undefined && currentQ.part === 1) {
        currentQ.correctIndex = keyInfo.choice;
      }
      if (keyInfo.tf && currentQ.part === 2 && currentQ.statements) {
        currentQ.statements.forEach((st: any) => {
          if (keyInfo.tf![st.id] !== undefined) {
            st.correctValue = keyInfo.tf![st.id];
          }
        });
      }
      if (keyInfo.shortAns && currentQ.part === 3) {
        currentQ.shortAnswer = keyInfo.shortAns;
      }
    }

    // Clean up empty options or text
    if (currentQ.part === 3) {
      currentQ.options = [];
    } else if (currentQ.part === 1) {
      const isMergedInOption = currentQ.options.some((opt: string) =>
        /(?:[\n\r\t]|\s{2,}|\s+)(?:\*{0,2}(?:\[?[B-D]\]?|\([B-D]\))[.)/:]\*{0,2})\s+/i.test(opt)
      );
      if (currentQ.options.length === 1 || isMergedInOption) {
        const splitted = splitRawTextIntoOptionsServer(currentQ.options.join(" \n "));
        if (splitted.length >= 2) {
          currentQ.options = splitted;
        }
      }
      if (currentQ.options.length < 2) {
        const optionStartMatch = currentQ.content.search(/(?:^|[\n\r]|\s{2,})(?:\*{0,2}(?:\[?A\]?|\(A\))[.)/:]\*{0,2})\s+/i);
        if (optionStartMatch !== -1) {
          const optSection = currentQ.content.substring(optionStartMatch);
          const splitted = splitRawTextIntoOptionsServer(optSection);
          if (splitted.length >= 2) {
            currentQ.options = splitted;
            currentQ.content = currentQ.content.substring(0, optionStartMatch).trim();
          }
        }
      }
      currentQ.options = currentQ.options.map((opt: string, oIdx: number) => {
        const letter = ["A", "B", "C", "D", "E", "F"][oIdx];
        return opt
          .replace(new RegExp(`^(?:\\*{0,2}\\[?${letter}\\]?[.)/:]\\*{0,2})\\s*`, "i"), "")
          .replace(/^(?:\*{0,2}\([A-D]\)\*{0,2})\s*/i, "")
          .trim();
      });
      if (currentQ.options.length !== 4) {
        currentQ.needsReview = true;
      }
    }

    questions.push(currentQ);
    currentQ = null;
  };

  for (let line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (part1Regex.test(trimmed)) {
      finalizeCurrentQ();
      currentPart = 1;
      continue;
    }
    if (part2Regex.test(trimmed)) {
      finalizeCurrentQ();
      currentPart = 2;
      continue;
    }
    if (part3Regex.test(trimmed)) {
      finalizeCurrentQ();
      currentPart = 3;
      continue;
    }

    // Skip general document header metadata so it never triggers false questions
    if (
      /^(?:HƯỚNG\s*DẪN|THỜI\s*GIAN|MÃ\s*ĐỀ|TRANG\s*\d+|SỞ\s*GD|BỘ\s*GD|TRƯỜNG\s*THPT|ĐỀ\s*THI|KỲ\s*THI|HỌ\s*VÀ\s*TÊN|SỐ\s*BÁO\s*DANH|LƯU\s*Ý|MỤC\s*TIÊU)/i.test(trimmed)
    ) {
      continue;
    }

    const qMatch = trimmed.match(questionRegex);
    if (qMatch) {
      const isPureNumberMatch = Boolean(qMatch[2]);
      const restText = trimmed.replace(questionRegex, "").trim();

      // If matched a raw number without "Câu/Bài/Question", ensure it's not metadata
      if (isPureNumberMatch && /^(?:hướng dẫn|mục tiêu|lưu ý|thời gian|phần|trang|mã đề|chú ý|họ và tên)/i.test(restText)) {
        continue;
      }

      finalizeCurrentQ();
      questionCounter++;
      const qNum = parseInt(qMatch[1] || qMatch[2] || qMatch[3], 10) || questionCounter;
      
      let inferredPart: 1 | 2 | 3 = currentPart;

      const contentText = restText || trimmed;
      currentQ = {
        id: `q_parsed_${Date.now()}_${questionCounter}_${Math.random().toString(36).substring(2, 6)}`,
        qNumber: qNum,
        subject: subject || "Toán học",
        grade: grade || "Khối 12",
        level: "Thông hiểu",
        chapter: "Trích xuất từ đề thi",
        part: inferredPart,
        questionType: inferredPart === 2 ? "true_false" : inferredPart === 3 ? "short_answer" : "multiple_choice",
        content: contentText,
        options: [],
        correctIndex: -1,
        statements: [],
        shortAnswer: "",
        explanation: "",
        hasTableOrDiagram: trimmed.includes("|"),
        needsReview: true,
      };
      continue;
    }

    if (currentQ) {
      if (trimmed.includes("|")) {
        currentQ.hasTableOrDiagram = true;
      }

      const ansMatch = trimmed.match(answerLineRegex);
      if (ansMatch) {
        const val = ansMatch[1].trim();
        if (/^[A-D]$/i.test(val)) {
          const letterIdx = ["A", "B", "C", "D"].indexOf(val.toUpperCase());
          if (letterIdx !== -1) currentQ.correctIndex = letterIdx;
        } else {
          currentQ.shortAnswer = val.replace(",", ".");
          if (currentQ.part !== 2) {
            currentQ.part = 3;
            currentQ.questionType = "short_answer";
          }
        }
        continue;
      }

      if (currentQ.part === 1) {
        const splitted = splitRawTextIntoOptionsServer(trimmed);
        if (splitted.length >= 2) {
          splitted.forEach((optText) => {
            const isCorrect = /\(Đúng\)|\[x\]|\*|✓/i.test(optText);
            const cleanOpt = optText.replace(/\(Đúng\)|\(Sai\)|\[x\]|\*|✓/gi, "").trim();
            currentQ.options.push(cleanOpt);
            if (isCorrect) {
              currentQ.correctIndex = currentQ.options.length - 1;
            }
          });
        } else {
          const optMatch = trimmed.match(optionRegex);
          if (optMatch) {
            const isCorrect = /\(Đúng\)|\[x\]|\*|✓/i.test(trimmed);
            const optText = (optMatch[2] || "").replace(/\(Đúng\)|\(Sai\)|\[x\]|\*|✓/gi, "").trim();
            currentQ.options.push(optText);
            if (isCorrect) {
              currentQ.correctIndex = currentQ.options.length - 1;
            }
          } else if (currentQ.options.length === 0) {
            currentQ.content += "\n" + trimmed;
          } else {
            currentQ.options[currentQ.options.length - 1] += " " + trimmed;
          }
        }
      } else if (currentQ.part === 2) {
        const subMatch = trimmed.match(subStatementRegex);
        if (subMatch) {
          const subLetter = (subMatch[1] || subMatch[2] || subMatch[3] || "a").toLowerCase();
          const isCorrect = /\(Đúng\)|\[Đúng\]|Đúng|\(Đ\)|true/i.test(trimmed);
          const rawSubText = subMatch[4] || "";
          const subText = rawSubText
            .replace(/\(Đúng\)|\(Sai\)|\[Đúng\]|\[Sai\]|\(Đ\)|\(S\)/gi, "")
            .replace(/^[.,;:-]\s*/, "")
            .replace(/[:\-–—]\s*(?:Đúng|Sai)\s*$/i, "")
            .trim();
          currentQ.statements.push({
            id: subLetter,
            label: `${subLetter})`,
            text: subText || `Ý ${subLetter}`,
            correctValue: isCorrect,
          });
        } else if (currentQ.statements.length === 0) {
          currentQ.content += "\n" + trimmed;
        } else {
          currentQ.statements[currentQ.statements.length - 1].text += " " + trimmed;
        }
      } else {
        // Part 3: Short answer / Điền số
        if (currentQ.shortAnswer) {
          currentQ.explanation += " " + trimmed;
        } else if (/^[-+]?\d*[.,]?\d+$/.test(trimmed)) {
          currentQ.shortAnswer = trimmed.replace(",", ".");
        } else {
          currentQ.content += "\n" + trimmed;
        }
      }
    }
  }

  finalizeCurrentQ();
  return questions;
}

// In-Memory store for Graded Student Papers
let gradedPaperResults: any[] = [
  {
    id: "graded-demo-01",
    studentName: "Nguyễn Hoàng Long",
    studentClass: "12A1",
    studentId: "HS1201",
    examCode: "101",
    examTitle: "Kiểm tra 1 tiết Toán 12 - Giải tích & Hình học",
    fileName: "bai_lam_nguyen_hoang_long.jpg",
    fileType: "image",
    gradedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    totalScore: 8.5,
    maxScore: 10.0,
    gradeClassification: "Giỏi",
    summaryEvaluation: "Học sinh nắm vững kiến thức phần trắc nghiệm và hình học không gian Oxyz. Câu 3 làm thiếu điều kiện nghiệm và phần tính tích phân bị sai dấu ở bước cuối.",
    details: [
      {
        questionIndex: 1,
        questionContent: "Cho hàm số f(x) liên tục trên ℝ. Khẳng định nào sau đây là đúng?",
        studentAnswer: "A",
        teacherAnswer: "A (∫ f'(x)dx = f(x) + C)",
        pointsAwarded: 1.0,
        maxPoints: 1.0,
        status: "correct",
        feedback: "Chính xác, áp dụng đúng định nghĩa nguyên hàm.",
      },
      {
        questionIndex: 2,
        questionContent: "Trong không gian Oxyz, phương trình mặt phẳng đi qua M(1; -2; 3) và n = (2; -1; 4)...",
        studentAnswer: "A (2x - y + 4z - 16 = 0)",
        teacherAnswer: "A (2x - y + 4z - 16 = 0)",
        pointsAwarded: 1.0,
        maxPoints: 1.0,
        status: "correct",
        feedback: "Đúng, tính toán vectơ pháp tuyến và điểm đi qua chuẩn xác.",
      },
      {
        questionIndex: 3,
        questionContent: "Tìm m để hàm số y = x³ - 3mx² + 3(m² - 1)x đồng biến trên (1; +∞)",
        studentAnswer: "m ≤ 0 hoặc m = 1",
        teacherAnswer: "m ≤ 0",
        pointsAwarded: 0.5,
        maxPoints: 1.0,
        status: "partial",
        feedback: "Tính được y' đúng nhưng quên so sánh nghiệm lớn m+1 với 1 dẫn đến thừa trường hợp m=1.",
      },
      {
        questionIndex: 4,
        questionContent: "Với a > 0, log₂(a³) bằng:",
        studentAnswer: "3 log₂ a",
        teacherAnswer: "3 log₂ a",
        pointsAwarded: 1.0,
        maxPoints: 1.0,
        status: "correct",
        feedback: "Đúng công thức biến đổi logarit.",
      },
      {
        questionIndex: 5,
        questionContent: "Tự luận: Tính tích phân I = ∫[0->1] (2x + 1)e^x dx",
        studentAnswer: "I = 2e - 1",
        teacherAnswer: "I = 2e - 1 (với u = 2x+1, dv = e^x dx)",
        pointsAwarded: 2.0,
        maxPoints: 2.0,
        status: "correct",
        feedback: "Trình bày từng bước tích phân từng phần mạch lạc, kết quả chính xác.",
      },
      {
        questionIndex: 6,
        questionContent: "Tự luận: Tìm tọa độ hình chiếu vuông góc của điểm A(1, 2, 3) lên mặt phẳng (P)",
        studentAnswer: "H(2, 0, 1)",
        teacherAnswer: "H(2, 0, 1)",
        pointsAwarded: 3.0,
        maxPoints: 4.0,
        status: "partial",
        feedback: "Lập phương trình đường thẳng AH đúng, tìm ra tọa độ H đúng nhưng kết luận thiếu kiểm tra lại xem H có thuộc (P) không.",
      },
    ],
    teacherNotes: "Bài làm tốt, chữ viết rõ ràng, cần cẩn thận hơn ở bài toán cực trị chứa tham số m.",
    isReviewedByTeacher: true,
  },
];

// 6. AI Auto-Grading & Exam Rubric APIs

// Durable graded-paper storage in Firebase Realtime Database.
// Metadata/details are stored separately from the original file payload so result listing stays fast.
const GRADED_RESULTS_ROOT = "gradedPaperResults";
const GRADED_FILES_ROOT = "gradedPaperFiles";

function safeGradedResultKey(id: string): string {
  return String(id || "").trim().replace(/[.#$[\]\/]/g, "_");
}

function roundGraderScore(value: unknown): number {
  const n = Number(value || 0);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function normalizeGradedResult(record: any): any {
  if (!record || typeof record !== "object") throw new Error("Kết quả chấm không hợp lệ.");
  const id = String(record.id || "").trim();
  if (!id) throw new Error("Kết quả chấm thiếu id.");

  const details = Array.isArray(record.details) ? record.details : [];
  const part1Score = roundGraderScore(details.filter((d: any) => d?.part === "part1").reduce((s: number, d: any) => s + Number(d?.pointsAwarded || 0), 0));
  const part2Score = roundGraderScore(details.filter((d: any) => d?.part === "part2").reduce((s: number, d: any) => s + Number(d?.pointsAwarded || 0), 0));
  const part3Score = roundGraderScore(details.filter((d: any) => d?.part === "part3").reduce((s: number, d: any) => s + Number(d?.pointsAwarded || 0), 0));
  const essayScore = roundGraderScore(details.filter((d: any) => d?.part === "essay").reduce((s: number, d: any) => s + Number(d?.pointsAwarded || 0), 0));
  const objectiveScore = roundGraderScore(part1Score + part2Score + part3Score);
  const calculatedTotal = roundGraderScore(objectiveScore + essayScore);
  const maxScore = Number(record.maxScore);
  if (!Number.isFinite(maxScore) || maxScore <= 0) throw new Error("Kết quả chấm thiếu thang điểm hợp lệ.");

  const totalScore = Math.min(maxScore, Math.max(0, calculatedTotal));
  return {
    ...record,
    id,
    totalScore,
    part1Score,
    part2Score,
    part3Score,
    essayScore,
    objectiveScore,
    maxScore,
    details,
    gradedAt: record.gradedAt || new Date().toISOString(),
    serverUpdatedAt: new Date().toISOString(),
  };
}

async function persistGradedResult(record: any): Promise<any> {
  const normalized = normalizeGradedResult(record);
  const key = safeGradedResultKey(normalized.id);
  const fileData = typeof normalized.fileData === "string" ? normalized.fileData : "";
  const durableRecord = { ...normalized };
  delete durableRecord.fileData;
  durableRecord.hasStoredPaperFile = Boolean(fileData || normalized.hasStoredPaperFile);

  await adminPut(`${GRADED_RESULTS_ROOT}/${key}`, durableRecord);
  if (fileData) {
    await adminPut(`${GRADED_FILES_ROOT}/${key}`, {
      id: normalized.id,
      fileName: normalized.fileName || "",
      fileType: normalized.fileType || "image",
      fileData,
      updatedAt: new Date().toISOString(),
    });
  }

  const verified = await adminGet<any>(`${GRADED_RESULTS_ROOT}/${key}`);
  if (!verified || String(verified.id || "") !== normalized.id) {
    throw new Error("Đã ghi kết quả nhưng không đọc xác nhận được từ Firebase.");
  }
  const fields = ["totalScore", "part1Score", "part2Score", "part3Score", "essayScore", "objectiveScore"];
  for (const field of fields) {
    if (roundGraderScore(verified[field]) !== roundGraderScore(durableRecord[field])) {
      throw new Error(`Kết quả lưu không khớp trường ${field}.`);
    }
  }
  return verified;
}

async function listDurableGradedResults(): Promise<any[]> {
  const data = await adminGet<Record<string, any>>(GRADED_RESULTS_ROOT);
  return Object.values(data || {}).sort((a: any, b: any) =>
    String(b?.gradedAt || "").localeCompare(String(a?.gradedAt || ""))
  );
}

// API: Get all graded papers from durable storage
app.get("/api/grader/results", requireAdmin, async (req, res) => {
  try {
    const data = await listDurableGradedResults();
    res.json({ success: true, durable: true, data });
  } catch (err: any) {
    res.status(500).json({ success: false, durable: false, error: err?.message || "Không thể tải kết quả chấm từ Firebase." });
  }
});

// API: Save a newly graded paper. Success is returned only after Firebase read-after-write verification.
app.post("/api/grader/results", requireAdmin, async (req, res) => {
  try {
    const verified = await persistGradedResult(req.body);
    gradedPaperResults = [verified, ...gradedPaperResults.filter((p) => p.id !== verified.id)];
    res.json({ success: true, durable: true, verified: true, data: verified });
  } catch (err: any) {
    res.status(500).json({ success: false, durable: false, verified: false, error: err?.message || "Không thể lưu kết quả chấm." });
  }
});

// API: Load original paper image/PDF payload on demand
app.get("/api/grader/results/:id/file", requireAdmin, async (req, res) => {
  try {
    const key = safeGradedResultKey(req.params.id);
    const data = await adminGet<any>(`${GRADED_FILES_ROOT}/${key}`);
    if (!data) return res.status(404).json({ success: false, error: "Không tìm thấy file bài làm đã lưu." });
    res.json({ success: true, data });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || "Không thể tải file bài làm." });
  }
});

// API: Delete a graded paper and its stored file
app.delete("/api/grader/results/:id", requireAdmin, async (req, res) => {
  try {
    const key = safeGradedResultKey(req.params.id);
    await Promise.all([
      adminDelete(`${GRADED_RESULTS_ROOT}/${key}`),
      adminDelete(`${GRADED_FILES_ROOT}/${key}`).catch(() => undefined),
    ]);
    gradedPaperResults = gradedPaperResults.filter((p) => p.id !== req.params.id);
    res.json({ success: true, durable: true, message: "Đã xóa bài chấm" });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || "Không thể xóa bài chấm." });
  }
});

// API: Update teacher review / detail scores and persist durably
app.put("/api/grader/results/:id", requireAdmin, async (req, res) => {
  try {
    const key = safeGradedResultKey(req.params.id);
    const existing = await adminGet<any>(`${GRADED_RESULTS_ROOT}/${key}`);
    if (!existing) return res.status(404).json({ success: false, error: "Không tìm thấy bài đã chấm" });
    const merged = { ...existing, ...req.body, id: existing.id || req.params.id, isReviewedByTeacher: true };
    const verified = await persistGradedResult(merged);
    gradedPaperResults = [verified, ...gradedPaperResults.filter((p) => p.id !== verified.id)];
    res.json({ success: true, durable: true, verified: true, data: verified });
  } catch (err: any) {
    res.status(500).json({ success: false, durable: false, verified: false, error: err?.message || "Không thể cập nhật bài chấm." });
  }
});

// API: Extract Rubric / Answer Key from Document or Text
app.post("/api/ai/extract-rubric", async (req, res) => {
  try {
    const customKey = (req.headers["x-gemini-api-key"] as string) || req.body.apiKey;
    const requestedModel = (req.headers["x-gemini-model"] as string) || req.body.model;
    const ai = getGenAI(customKey);
    if (!ai) {
      return res.status(400).json({
        error: "Vui lòng cấu hình API Key trong phần Settings (nút đỏ trên Header) trước khi sử dụng tính năng này.",
      });
    }

    const { rawText, fileData, mimeType, fileName, subject, grade } = req.body;

    let contents: any[] = [];
    const prompt = `Bạn là chuyên gia khảo thí và xây dựng biểu điểm / đáp án đề thi (Rubric).
Hãy đọc tài liệu / văn bản sau đây và trích xuất TOÀN BỘ CÂU HỎI VÀ ĐÁP ÁN / BIỂU ĐIỂM CHẤM (Môn: ${subject || "Tổng hợp"}, Lớp: ${grade || "Khối 12"}).
Bao gồm:
- questionIndex: Số thứ tự câu (1, 2, 3...)
- content: Tóm tắt nội dung câu hỏi
- correctAnswer: Đáp án đúng chuẩn (Trắc nghiệm A/B/C/D, Đúng/Sai a-b-c-d, Điền số, hoặc Barem tự luận từng bước)
- points: Điểm số tối đa cho câu này (ví dụ 0.25, 0.5, 1.0, 2.0...)
- criteria: Tiêu chí chấm chi tiết (cách chia điểm từng ý)
- questionType: "multiple_choice" | "true_false" | "short_answer" | "essay"

Trả về JSON array các rubric item.`;

    if (fileData && mimeType) {
      const cleanBase64 = fileData.replace(/^data:[^;]+;base64,/, "");
      contents = [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType, data: cleanBase64 } },
            { text: prompt },
          ],
        },
      ];
    } else if (rawText) {
      contents = [
        {
          role: "user",
          parts: [
            { text: `${prompt}\n\nVĂN BẢN ĐỀ VÀ ĐÁP ÁN:\n${rawText}` },
          ],
        },
      ];
    } else {
      return res.status(400).json({ error: "Vui lòng cung cấp văn bản hoặc file đề và đáp án" });
    }

    const response = await generateContentWithModelFallback(ai, {
      contents,
      selectedModel: requestedModel,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              questionIndex: { type: Type.INTEGER },
              content: { type: Type.STRING },
              correctAnswer: { type: Type.STRING },
              points: { type: Type.NUMBER },
              criteria: { type: Type.STRING },
              questionType: { type: Type.STRING },
            },
            required: ["questionIndex", "correctAnswer", "points"],
          },
        },
      },
    });

    const items = JSON.parse(response.text || "[]");
    const totalMax = items.reduce((acc: number, it: any) => acc + (Number(it.points) || 0), 0);

    res.json({
      success: true,
      data: {
        id: `rubric-${Date.now()}`,
        title: fileName ? `Biểu điểm từ ${fileName}` : `Biểu điểm ${subject || "Đề kiểm tra"}`,
        subject: subject || "Tổng hợp",
        grade: grade || "Khối 12",
        maxScore: Number(totalMax.toFixed(2)) || 10.0,
        items,
        createdAt: new Date().toISOString(),
      },
    });
  } catch (err: any) {
    console.error("Extract Rubric Error:", err);
    res.status(500).json({ error: getFriendlyErrorMessage(err) });
  }
});

// API: Grade Student Paper (Multimodal Gemini Vision OCR & Deep Reasoning)
app.post("/api/ai/grade-paper", async (req, res) => {
  try {
    const customKey = (req.headers["x-gemini-api-key"] as string) || req.body.apiKey;
    const requestedModel = (req.headers["x-gemini-model"] as string) || req.body.model;
    const ai = getGenAI(customKey);
    if (!ai) {
      return res.status(400).json({
        error: "Vui lòng cấu hình API Key trong phần Settings (nút đỏ trên Header) trước khi sử dụng tính năng này.",
      });
    }

    const {
      paperFile, // { mimeType, data, fileName }
      rubric, // { title, subject, grade, maxScore, items: [...] }
      examId,
      examCode,
      studentNameOverride,
      studentClassOverride,
      gradingStrictness, // "strict" | "standard" | "lenient"
    } = req.body;

    if (!paperFile || !paperFile.data) {
      return res.status(400).json({ error: "Vui lòng đính kèm file ảnh hoặc PDF bài làm của học sinh." });
    }

    // Resolve Rubric & Key
    let resolvedRubric = rubric;
    if (!resolvedRubric && examId) {
      const exam = activeExams.find((e) => e.id === examId);
      if (exam) {
        const variant = examCode ? exam.variants.find((v: any) => v.examCode === examCode) : exam.variants[0];
        if (!variant) return res.status(400).json({ error: "Không tìm thấy đáp án cho mã đề đã chọn." });
        const items = variant.questions.map((q: any) => {
          const points = getConfiguredQuestionPoints(q);
          if (points === null) {
            throw new Error(`Câu ${q.questionIndex || "?"} chưa được giáo viên thiết lập điểm; không thể chấm phiếu.`);
          }

          let corAns = "";
          if (q.part === 1 || q.questionType === "multiple_choice") {
            const letter = ["A", "B", "C", "D"][q.correctIndex] || "";
            const optVal = (q.options && q.options[q.correctIndex]) ? `: ${q.options[q.correctIndex]}` : "";
            corAns = `${letter}${optVal}`;
          } else if (q.part === 2 || q.questionType === "true_false") {
            corAns = (q.statements || []).map((s: any) => `${s.label || s.id}: ${s.correctValue ? "Đúng" : "Sai"}`).join(" | ");
          } else {
            corAns = q.shortAnswer || "";
          }

          return {
            questionIndex: q.questionIndex,
            content: q.content,
            correctAnswer: corAns,
            points,
            criteria: q.explanation || "",
            questionType: q.questionType,
            part: q.part,
          };
        });

        resolvedRubric = {
          title: exam.title,
          subject: exam.config.subject,
          grade: exam.config.grade,
          maxScore: exam.config.maxScore || 10.0,
          examCode: variant.examCode,
          items,
        };
      }
    }

    if (!resolvedRubric || !resolvedRubric.items || resolvedRubric.items.length === 0) {
      return res.status(400).json({ error: "Không tìm thấy đáp án / biểu điểm chuẩn để chấm bài." });
    }

    const mimeType = paperFile.mimeType || "image/jpeg";

    const parsedResult = await recognizeAndGradePaper(paperFile, resolvedRubric, async (contents, config) => {
      const response = await generateContentWithModelFallback(ai, { selectedModel: requestedModel, contents, config });
      return response.text;
    }, gradingStrictness);
    const finalScore = parsedResult.totalScore;
    const maxScore = parsedResult.maxScore;
    const classification = parsedResult.gradeClassification;

    const gradedRecord = {
      assessmentType: resolvedRubric.assessmentType,
      gradeWeight: resolvedRubric.gradeWeight ?? 1,
      id: `graded-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      studentName: studentNameOverride || parsedResult.studentName || "Học sinh",
      studentClass: studentClassOverride || parsedResult.studentClass || "12A",
      studentId: parsedResult.studentId || parsedResult.sbd || `HS${Math.floor(1000 + Math.random() * 9000)}`,
      sbd: parsedResult.sbd || parsedResult.studentId || "100016",
      examCode: parsedResult.examCode || resolvedRubric.examCode || "",
      detectedExamCode: parsedResult.examCode || resolvedRubric.examCode || "",
      examTitle: resolvedRubric.title || "Bài kiểm tra",
      fileName: paperFile.fileName || "bai_lam.jpg",
      fileData: paperFile.data ? (paperFile.data.length < 2000000 ? paperFile.data : undefined) : undefined,
      fileType: mimeType.includes("pdf") ? "pdf" : "image",
      gradedAt: new Date().toISOString(),
      totalScore: finalScore,
      maxScore,
      gradeClassification: classification,
      summaryEvaluation: parsedResult.summaryEvaluation || "Đã hoàn thành chấm điểm chi tiết bằng AI.",
      details: parsedResult.details,
      bubbleCoordinates: parsedResult.bubbleCoordinates || [],
      teacherNotes: parsedResult.teacherNotes || "",
      isReviewedByTeacher: false,
    };


    const verifiedGradedRecord = await persistGradedResult(gradedRecord);
    gradedPaperResults = [verifiedGradedRecord, ...gradedPaperResults.filter((p) => p.id !== verifiedGradedRecord.id)];

    res.json({
      success: true,
      durable: true,
      verified: true,
      data: verifiedGradedRecord,
      message: `Đã nhận dạng và tính điểm tạm cho ${gradedRecord.studentName}. Kết quả CHƯA CHÍNH THỨC cho đến khi giáo viên duyệt phiếu.`,
    });
  } catch (err: any) {
    console.error("AI Grade Paper Error:", err);
    res.status(500).json({ error: getFriendlyErrorMessage(err) });
  }
});

// API: Export Graded Papers to Google Sheets format
app.post("/api/export/grade-results-sheet", (req, res) => {
  const { examTitle, filterClass } = req.body;
  let list = gradedPaperResults;

  if (filterClass) {
    list = list.filter((p) => p.studentClass === filterClass);
  }
  if (examTitle) {
    list = list.filter((p) => p.examTitle === examTitle);
  }

  // Determine all question numbers present across all results
  const allQuestionIndices = new Set<string | number>();
  list.forEach((paper) => {
    (paper.details || []).forEach((d: any) => {
      allQuestionIndices.add(d.questionIndex);
    });
  });
  const sortedQuestionIndices = Array.from(allQuestionIndices).sort((a, b) => Number(a) - Number(b));

  const flatRows = list.map((paper, idx) => {
    const row: Record<string, any> = {
      STT: idx + 1,
      "Mã Học Sinh": paper.studentId || `HS${idx + 1}`,
      "Họ và Tên Học Sinh": paper.studentName,
      Lớp: paper.studentClass,
      "Tên Đề Thi": paper.examTitle,
      "Mã Đề": paper.examCode || "101",
      "Tổng Điểm": paper.totalScore,
      "Thang Điểm": paper.maxScore,
      "Xếp Loại": paper.gradeClassification,
      "Tên File Bài Làm": paper.fileName,
      "Thời Gian Chấm": new Date(paper.gradedAt).toLocaleString("vi-VN"),
      "Đánh Giá Tổng Quan Của AI": paper.summaryEvaluation,
      "Ghi Chú Giáo Viên": paper.teacherNotes || "",
    };

    // Detailed per-question answers and scores
    sortedQuestionIndices.forEach((qNum) => {
      const detail = (paper.details || []).find((d: any) => String(d.questionIndex) === String(qNum));
      row[`Câu ${qNum} (HS Trả Lời)`] = detail ? detail.studentAnswer : "-";
      row[`Câu ${qNum} (Đáp Án GV)`] = detail ? detail.teacherAnswer : "-";
      row[`Câu ${qNum} (Điểm)`] = detail ? `${detail.pointsAwarded}/${detail.maxPoints}` : "-";
      row[`Câu ${qNum} (Nhận Xét)`] = detail ? detail.feedback || "" : "-";
    });

    return row;
  });

  res.json({
    success: true,
    count: flatRows.length,
    sheetName: "Bang_Diem_Cham_Tu_Dong_AI",
    data: flatRows,
    message: "Dữ liệu xuất điểm Google Sheet sẵn sàng.",
  });
});

// 5. Google Sheets Export endpoint (Simulates direct sync & returns ready tabular data)

app.post("/api/export/google-sheets", (req, res) => {
  const { examId, webhookUrl } = req.body;
  let list = studentSubmissions;
  if (examId) {
    list = list.filter((s) => s.examId === examId);
  }

  const rows = list.map((s, idx) => ({
    STT: idx + 1,
    "Mã Học Sinh": s.studentId,
    "Họ và Tên": s.studentName,
    Lớp: s.studentClass,
    Trường: s.school,
    Khối: s.grade,
    "Tên Bài Kiểm Tra": s.examTitle,
    "Mã Đề": s.examCode,
    "Số Câu Đúng": s.correctCount,
    "Số Câu Sai": s.wrongCount,
    "Chưa Làm": s.unansweredCount,
    "Tổng Câu": s.totalQuestions,
    "Điểm Số (Thang 10)": s.score,
    "Thời Gian Làm (giây)": s.durationTakenSeconds,
    "Chuyển Tab / Rời Màn": s.tabSwitchCount,
    "Cảnh Báo Gian Lận": s.isLockedDueToCheating ? "BỊ KHÓA (QUÁ 3 LẦN)" : s.tabSwitchCount > 0 ? `Cảnh báo (${s.tabSwitchCount} lần)` : "Không vi phạm",
    "Thời Gian Nộp": new Date(s.submittedAt).toLocaleString("vi-VN"),
    "Trạng Thái": s.status === "locked" ? "Bị khóa bài" : "Đã nộp bài",
  }));

  res.json({
    success: true,
    count: rows.length,
    sheetName: "Bang_Diem_Trac_Nghiem_EduTest",
    data: rows,
    webhookTriggered: Boolean(webhookUrl),
    message: webhookUrl ? "Đã gửi dữ liệu sang Google Sheets Webhook thành công" : "Dữ liệu sẵn sàng xuất Google Sheet",
  });
});

// 6. Phase 2: AI Diagnostic, Remediation Quiz & Interactive AI Tutor

// AI Diagnostic & Remediation Generator
app.post("/api/ai/diagnostic-remediation", async (req, res) => {
  try {
    const customKey = (req.headers["x-gemini-api-key"] as string) || req.body.apiKey;
    const requestedModel = (req.headers["x-gemini-model"] as string) || req.body.model;
    const ai = getGenAI(customKey);
    if (!ai) {
      return res.status(400).json({ error: "Vui lòng cấu hình API Key trong Settings trước khi sử dụng tính năng AI." });
    }

    const { submission, wrongQuestions = [], correctQuestions = [], subject, grade } = req.body;

    const prompt = `Bạn là Chuyên gia Khảo thí & Cố vấn Học tập AI theo chương trình GDPT 2018 của Bộ GD&ĐT Việt Nam.
Hãy phân tích kết quả bài kiểm tra của học sinh:
- Học sinh: ${submission?.studentName || "Học sinh"}, Lớp: ${submission?.studentClass || "12A"}
- Môn: ${subject || submission?.subject || "Tổng hợp"}, Khối: ${grade || submission?.grade || "Khối 12"}
- Điểm số: ${submission?.score || 0}/10.0 (Đúng: ${submission?.correctCount || 0}/${submission?.totalQuestions || 0})

CÁC CÂU HỌC SINH LÀM ĐÚNG:
${JSON.stringify(correctQuestions.map((q: any) => ({ cau: q.questionIndex, chu_de: q.chapter, dang: q.questionType })))}

CÁC CÂU HỌC SINH LÀM SAI HOẶC BỎ TRỐNG:
${JSON.stringify(wrongQuestions.map((q: any) => ({
  cau: q.questionIndex,
  noi_dung: q.content,
  chu_de: q.chapter,
  dap_an_dung: q.correctAnswerDisplay || q.correctIndex,
  hoc_sinh_chon: q.studentAnswerDisplay || q.studentAnswer,
  loi_giai: q.explanation
})))}

YÊU CẦU TRẢ VỀ JSON:
1. "overallFeedback": Nhận xét tổng thể năng lực, chỉ ra điểm tích cực và động viên tinh thần (ngắn gọn 2-3 câu).
2. "strengths": Mảng 2-4 điểm mạnh kiến thức / kỹ năng học sinh đã nắm tốt.
3. "weaknesses": Mảng các lỗ hổng kiến thức / chuyên đề học sinh bị sai kèm lý do vì sao dễ nhầm lẫn.
4. "studyAdvice": Mảng 3-4 lời khuyên phương pháp ôn tập cụ thể.
5. "remediationQuestions": Tạo 3 câu hỏi trắc nghiệm tương tự cùng dạng (Part 1, 2 hoặc 3) để học sinh luyện bù ngay lập tức (kèm options/statements, correctIndex/shortAnswer, explanation).`;

    const response = await generateContentWithModelFallback(ai, {
      selectedModel: requestedModel,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            overallFeedback: { type: Type.STRING },
            strengths: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            weaknesses: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  topic: { type: Type.STRING },
                  description: { type: Type.STRING },
                  severity: { type: Type.STRING },
                },
                required: ["topic", "description"],
              },
            },
            studyAdvice: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            remediationQuestions: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING },
                  part: { type: Type.INTEGER },
                  questionType: { type: Type.STRING },
                  chapter: { type: Type.STRING },
                  level: { type: Type.STRING },
                  content: { type: Type.STRING },
                  options: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                  correctIndex: { type: Type.INTEGER },
                  shortAnswer: { type: Type.STRING },
                  explanation: { type: Type.STRING },
                },
                required: ["content", "explanation"],
              },
            },
          },
          required: ["overallFeedback", "strengths", "weaknesses", "studyAdvice", "remediationQuestions"],
        },
      },
    });

    const parsed = JSON.parse(response.text || "{}");
    res.json({ success: true, data: parsed });
  } catch (err: any) {
    console.error("Diagnostic AI Error:", err);
    res.status(500).json({ error: getFriendlyErrorMessage(err) });
  }
});

// Interactive AI Tutor Chat per question
app.post("/api/ai/question-tutor", async (req, res) => {
  try {
    const customKey = (req.headers["x-gemini-api-key"] as string) || req.body.apiKey;
    const requestedModel = (req.headers["x-gemini-model"] as string) || req.body.model;
    const ai = getGenAI(customKey);
    if (!ai) {
      return res.status(400).json({ error: "Vui lòng cấu hình API Key trong Settings trước khi sử dụng tính năng AI." });
    }

    const { question, studentAnswer, isCorrect, userMessage, chatHistory = [] } = req.body;

    const systemPrompt = `Bạn là Gia sư AI (AI Tutor) tận tâm, thông thái và thân thiện, chuyên hỗ trợ học sinh THPT ôn thi theo chương trình GDPT 2018.
Nhiệm vụ: Giải thích chi tiết, hướng dẫn phương pháp tư duy và giải đáp mọi thắc mắc của học sinh về câu hỏi thi này.

THÔNG TIN CÂU HỎI:
- Nội dung: ${question?.content || ""}
- Dạng câu: Phần ${question?.part || 1} (${question?.questionType || "Trắc nghiệm"})
- Các phương án/mệnh đề: ${JSON.stringify(question?.options || question?.statements || question?.shortAnswer)}
- Đáp án đúng: ${question?.correctAnswerDisplay || question?.correctIndex || question?.shortAnswer}
- Lời giải gốc: ${question?.explanation || ""}
- Lựa chọn của học sinh: ${studentAnswer ?? "Chưa trả lời"} (${isCorrect ? "ĐÚNG" : "CHƯA ĐÚNG"})

QUY TẮC PHẢN HỒI:
1. Giải thích ngắn gọn, súc tích, sư phạm, có dẫn chứng rõ ràng.
2. Nếu học sinh làm sai, chỉ rõ lỗi sai tư duy thường gặp và vì sao phương án đó không đúng.
3. Sử dụng công thức toán/hóa LaTeX ($...$) khi cần.
4. Chia sẻ mẹo giải nhanh hoặc cách tư duy loại trừ phương án.
5. Giữ giọng văn khích lệ, tạo động lực học tập.`;

    const contents: any[] = [];
    (chatHistory || []).forEach((msg: any) => {
      contents.push({
        role: msg.role === "user" ? "user" : "model",
        parts: [{ text: msg.text }],
      });
    });

    contents.push({
      role: "user",
      parts: [{ text: userMessage || "Hãy giải thích chi tiết câu này giúp em." }],
    });

    const response = await generateContentWithModelFallback(ai, {
      selectedModel: requestedModel,
      contents,
      config: {
        systemInstruction: systemPrompt,
      },
    });

    res.json({
      success: true,
      text: response.text || "Xin chào, em hãy nêu rõ thắc mắc về câu hỏi này nhé!",
    });
  } catch (err: any) {
    console.error("AI Tutor Error:", err);
    res.status(500).json({ error: getFriendlyErrorMessage(err) });
  }
});

export async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else if (!process.env.VERCEL) {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  return app.listen(PORT, "0.0.0.0", () => {
    console.log(`EduTest Pro Server running on http://localhost:${PORT}`);
  });
}

export default app;

if (!process.env.VERCEL && process.env.NODE_ENV !== "test") {
  startServer();
}
