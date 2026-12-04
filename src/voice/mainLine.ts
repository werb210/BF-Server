// BF_SERVER_MEETING_DIAL_FIX_v1 (Todd 2026-12-04, lender call with Prateek) - is this number Boreal's own main phone-menu
// line (the 866)? A staff member who dials it from the iPhone dialler or the portal used to be connected through an
// outbound conference: the menu then heard the keypad digits only some of the time (a conference does not pass
// key presses on), so the meeting access code could not be entered. Calls to this line now go straight into the menu.
const ENV_KEYS = ["MAIN_LINE_NUMBER", "TWILIO_CALLER_ID", "TWILIO_FROM_NUMBER", "TWILIO_PHONE_NUMBER", "TWILIO_FROM", "TWILIO_PHONE", "TWILIO_NUMBER"];
const last10 = (v: unknown): string => String(v ?? "").replace(/[^0-9]/g, "").slice(-10);

export function mainLineNumbers(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set(ENV_KEYS.map((k) => last10(env[k])).filter((d) => d.length === 10))];
}

export function isMainLineNumber(n: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  const d = last10(n);
  return d.length === 10 && mainLineNumbers(env).includes(d);
}
