import {
  generateResearchReportResponseSchema,
  researchReportHistoryResponseSchema,
  storedResearchReportResponseSchema,
  storedResearchReportSchema,
  type StoredResearchReportDTO,
} from "./api-schema";
import { verifyResearchReportQuality } from "./quality";
import { validateResearchReport } from "./validate";

type Fetcher = typeof fetch;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function responseBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error("The research report service returned invalid JSON.");
  }
}

function apiError(response: Response, body: unknown): Error {
  if (isRecord(body) && isRecord(body.error) && typeof body.error.message === "string") {
    return new Error(body.error.message);
  }
  if (response.status === 404) return new Error("This instrument or report could not be found.");
  return new Error("Research reports could not be loaded. Please try again.");
}

function validateStoredReport(value: unknown): StoredResearchReportDTO {
  const parsed = storedResearchReportSchema.safeParse(value);
  if (!parsed.success) throw new Error("The research report response did not match the expected format.");

  const validation = validateResearchReport(parsed.data.report);
  const expectedQuality = verifyResearchReportQuality(parsed.data.report);
  if (!validation.valid ||
    !expectedQuality.reportValid ||
    stableJson(expectedQuality) !== stableJson(parsed.data.quality)) {
    throw new Error("The research report response failed evidence and quality verification.");
  }
  return parsed.data;
}

export async function fetchResearchReportHistory(
  instrumentId: string,
  fetcher: Fetcher = fetch,
  signal?: AbortSignal,
): Promise<ReturnType<typeof researchReportHistoryResponseSchema.parse>["data"]> {
  const response = await fetcher(`/api/instruments/${encodeURIComponent(instrumentId)}/research-reports`, {
    cache: "no-store",
    signal,
  });
  const body = await responseBody(response);
  if (!response.ok) throw apiError(response, body);
  const parsed = researchReportHistoryResponseSchema.safeParse(body);
  if (!parsed.success) throw new Error("Research report history did not match the expected format.");
  return parsed.data.data;
}

export async function generateResearchReportRequest(
  instrumentId: string,
  idempotencyKey: string,
  fetcher: Fetcher = fetch,
  signal?: AbortSignal,
): Promise<{ report: StoredResearchReportDTO; reused: boolean }> {
  const response = await fetcher(`/api/instruments/${encodeURIComponent(instrumentId)}/research-reports`, {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
    cache: "no-store",
    signal,
  });
  const body = await responseBody(response);
  if (!response.ok) throw apiError(response, body);
  const parsed = generateResearchReportResponseSchema.safeParse(body);
  if (!parsed.success) throw new Error("The generated research report response did not match the expected format.");
  return {
    report: validateStoredReport(parsed.data.data.report),
    reused: parsed.data.data.reused,
  };
}

export async function fetchStoredResearchReport(
  instrumentId: string,
  reportId: string,
  fetcher: Fetcher = fetch,
  signal?: AbortSignal,
): Promise<StoredResearchReportDTO> {
  const response = await fetcher(
    `/api/instruments/${encodeURIComponent(instrumentId)}/research-reports/${encodeURIComponent(reportId)}`,
    { cache: "no-store", signal },
  );
  const body = await responseBody(response);
  if (!response.ok) throw apiError(response, body);
  const parsed = storedResearchReportResponseSchema.safeParse(body);
  if (!parsed.success) throw new Error("The stored research report response did not match the expected format.");
  return validateStoredReport(parsed.data.data);
}
