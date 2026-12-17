import type { RateLimitInfo } from "../shared/billing.ts";
import type { ScopedWeeklyWindow } from "../shared/scoped-weekly-limit.ts";

// 対話 TUI には -p の rate_limit_event が無いため、relay が受けた上流のヘッダーから同じ情報を作る。
// 変換の式は Claude Code 2.1.316 がヘッダーから rate_limit_info を作る処理に合わせている
const PREFIX = "anthropic-ratelimit-unified-";
const OVERAGE_SERVING = new Set(["allowed", "allowed_warning"]);

type Headers = Record<string, string | string[] | undefined>;

function header(headers: Headers, name: string): string | undefined {
  const value = headers[PREFIX + name];
  return Array.isArray(value) ? value[0] : value;
}

function epochSeconds(value: string | undefined): number | undefined {
  const seconds = Math.round(Number(value));
  return value && Number.isFinite(seconds) ? seconds : undefined;
}

function definedOnly(record: Record<string, unknown>): RateLimitInfo {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as RateLimitInfo;
}

export function rateLimitFromHeaders(headers: Headers): RateLimitInfo | undefined {
  if (!Object.keys(headers).some((name) => name.toLowerCase().startsWith(PREFIX))) return undefined;
  const status = header(headers, "status") ?? "allowed";
  const overageStatus = header(headers, "overage-status");
  return definedOnly({
    status: status === "allowed_warning" ? "allowed" : status,
    resetsAt: epochSeconds(header(headers, "reset")),
    rateLimitType: header(headers, "representative-claim"),
    overageStatus,
    overageDisabledReason: header(headers, "overage-disabled-reason"),
    // プラン枠を断られたのに応答が返った = 使用量クレジットで払われた
    isUsingOverage: status === "rejected" && OVERAGE_SERVING.has(overageStatus ?? ""),
  });
}

function scopedUsage(value: Headers[string]): number | undefined {
  // 数値に丸める前に 2 以下の十進表記に限る。Claude Code 2.1.337 の表示は 100% が上限。
  if (typeof value !== "string" || !/^(?:[01](?:\.[0-9]+)?|2(?:\.0+)?)$/u.test(value)) return undefined;
  return Math.min(Number(value), 1);
}

function scopedReset(value: Headers[string]): number | undefined {
  if (typeof value !== "string" || !/^[0-9]{1,11}(?:\.[0-9]+)?$/u.test(value)) return undefined;
  const seconds = Number(value.split(".", 1)[0]);
  return seconds > 0 ? seconds : undefined;
}

export function scopedWeeklyFromHeaders(headers: Headers, observedAt: number): ScopedWeeklyWindow | undefined {
  const usedFraction = scopedUsage(headers[PREFIX + "7d_oi-utilization"]);
  const resetsAt = scopedReset(headers[PREFIX + "7d_oi-reset"]);
  if (usedFraction === undefined || resetsAt === undefined || !Number.isSafeInteger(observedAt)) return undefined;
  const untilReset = resetsAt * 1_000 - observedAt;
  if (untilReset <= 0 || untilReset > 8 * 86_400_000) return undefined;
  return { usedFraction, resetsAt, observedAt };
}
