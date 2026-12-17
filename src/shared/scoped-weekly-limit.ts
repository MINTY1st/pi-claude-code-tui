export type ScopedWeeklyWindow = {
  usedFraction: number;
  resetsAt: number;
  observedAt: number;
};

export type ScopedWeeklyLimitDetails = ScopedWeeklyWindow & {
  v: 1;
  window: "7d_oi";
  responseModel: string;
};

const FABLE_RESPONSE_MODEL = /^claude-fable-[a-z0-9.-]+$/u;

export function scopedWeeklyLimitDetails(
  window: ScopedWeeklyWindow | undefined,
  responseModel: unknown,
): ScopedWeeklyLimitDetails | undefined {
  if (typeof responseModel !== "string" || !/^[a-z0-9][a-z0-9.-]{0,63}$/u.test(responseModel)) return undefined;
  if (!window || !FABLE_RESPONSE_MODEL.test(responseModel)) return undefined;
  const { usedFraction, resetsAt, observedAt } = window;
  return { v: 1, window: "7d_oi", usedFraction, resetsAt, observedAt, responseModel };
}

export const SCOPED_WEEKLY_LIMIT_DIAGNOSTIC = "claude-code.scoped-weekly-limit";

export function scopedWeeklyDiagnostic(details: ScopedWeeklyLimitDetails) {
  return { type: SCOPED_WEEKLY_LIMIT_DIAGNOSTIC, timestamp: details.observedAt, details };
}
