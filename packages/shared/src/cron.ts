/** Minimal 5-field cron: minute hour day-of-month month day-of-week. Supports *, n, a-b, lists, and steps. */
const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 }, // 0 and 7 = Sunday
] as const;

export interface ParsedCron {
  sets: Set<number>[];
  domStar: boolean;
  dowStar: boolean;
}

function parseField(text: string, min: number, max: number, name: string): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`Invalid ${name}: "${part}"`);
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) throw new Error(`Invalid step in ${name}`);
    let lo = min;
    let hi = max;
    if (m[1] !== "*") {
      const [a, b] = m[1]!.split("-").map(Number);
      lo = a!;
      hi = b ?? (m[2] ? max : a!);
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`${name} out of range (${min}-${max})`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("Use 5 fields: minute hour day month weekday");
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]!.min, FIELDS[i]!.max, FIELDS[i]!.name));
  if (sets[4]!.has(7)) sets[4]!.add(0);
  return { sets, domStar: parts[2] === "*", dowStar: parts[4] === "*" };
}

export function isValidCron(expr: string): boolean {
  try {
    parseCron(expr);
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock parts of `date` in a time zone. */
export function zonedParts(date: Date, timeZone: string) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday!);
  return { minute: Number(p.minute), hour: Number(p.hour) % 24, day: Number(p.day), month: Number(p.month), dow };
}

export function cronMatches(c: ParsedCron, date: Date, timeZone: string): boolean {
  const z = zonedParts(date, timeZone);
  const [mi, h, dom, mon, dow] = c.sets;
  if (!mi!.has(z.minute) || !h!.has(z.hour) || !mon!.has(z.month)) return false;
  const domOk = dom!.has(z.day);
  const dowOk = dow!.has(z.dow);
  // Standard cron: if both day fields are restricted, either may match.
  if (!c.domStar && !c.dowStar) return domOk || dowOk;
  return domOk && dowOk;
}

/** Next matching minute after `from` (searches up to ~1 year). */
export function nextRun(expr: string, timeZone: string, from = new Date()): Date | null {
  const c = parseCron(expr);
  const t = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (cronMatches(c, t, timeZone)) return t;
    t.setTime(t.getTime() + 60_000);
  }
  return null;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const pad = (n: number) => String(n).padStart(2, "0");

/** "0 4 * * *" → "Every day at 04:00". Falls back to a generic description. */
export function describeCron(expr: string): string {
  let c: ParsedCron;
  try {
    c = parseCron(expr);
  } catch (e) {
    return (e as Error).message;
  }
  const parts = expr.trim().split(/\s+/);
  const [m, h, dom, mon, dow] = parts;
  const single = (s: Set<number>) => (s.size === 1 ? [...s][0]! : null);
  const minute = single(c.sets[0]!);
  const hour = single(c.sets[1]!);
  if (mon === "*" && dom === "*" && minute !== null) {
    if (hour !== null) {
      const at = `${pad(hour)}:${pad(minute)}`;
      if (dow === "*") return `Every day at ${at}`;
      const days = [...c.sets[4]!].filter((d) => d < 7).sort();
      if (days.join() === "1,2,3,4,5") return `Every weekday at ${at}`;
      return `Every ${days.map((d) => DAYS[d]).join(", ")} at ${at}`;
    }
    if (h === "*" && dow === "*") return `Every hour at :${pad(minute)}`;
    const step = /^\*\/(\d+)$/.exec(h!);
    if (step && dow === "*") return `Every ${step[1]} hours at :${pad(minute)}`;
  }
  const mStep = /^\*\/(\d+)$/.exec(m!);
  if (mStep && h === "*" && dom === "*" && mon === "*" && dow === "*") return `Every ${mStep[1]} minutes`;
  if (minute !== null && hour !== null && mon === "*" && dow === "*" && single(c.sets[2]!) !== null) {
    return `Monthly on day ${single(c.sets[2]!)} at ${pad(hour)}:${pad(minute)}`;
  }
  return `Custom schedule (${expr.trim()})`;
}
