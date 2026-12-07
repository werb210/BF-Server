// BF_SERVER_INTEGRATION_ERRORS_v1 - record a failure from an outside service. Never throws: a failure to record is logged.
export type IntegrationService = "sendgrid" | "twilio" | "microsoft" | "signnow";
export type IntegrationErrorInput = {
  service: IntegrationService;
  kind: string;
  message: string;
  target?: string | null;
  context?: Record<string, unknown>;
  silo?: string | null;
};

export async function recordIntegrationError(e: IntegrationErrorInput): Promise<void> {
  if (process.env.NODE_ENV === "test" && process.env.INTEGRATION_ERRORS_IN_TESTS !== "1") return;
  try {
    const { pool } = await import("../db.js");
    await pool.query(
      `INSERT INTO integration_errors (silo, service, kind, message, target, context) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [String(e.silo || "BF").toUpperCase(), e.service, e.kind.slice(0, 80), String(e.message || "").slice(0, 1000), e.target ? String(e.target).slice(0, 300) : null, JSON.stringify(e.context ?? {})],
    );
  } catch (err) {
    console.warn("[integration-errors] record failed", { service: e.service, kind: e.kind, message: err instanceof Error ? err.message : String(err) });
  }
}
