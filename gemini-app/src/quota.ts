// How much of the Gemini app's limits is used, from what its settings say.
import { MODELS } from "./conversation";

/** The two limits in the order Gemini lists them. */
const LIMITS = [
  { id: "5h", window: "5h", name: { en: "5 hours", zh: "5 小时" } },
  { id: "weekly", window: "weekly", name: { en: "Weekly", zh: "每周" } },
];
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

/** The moment a limit starts over: Gemini tells the time of day, and the date when that is further off. */
export function resetTime(text: string, now: Date): string | null {
  const time = /(?<!\d)(上午|下午|午前|午後)?\s*(\d{1,2}):([0-5]\d)\s*([ap]m)?/i.exec(text);
  if (!time) return null;
  const [, prefix, hour, minute, suffix] = time;
  const half = prefix || suffix;
  const h = Number(hour);
  if (half ? h < 1 || h > 12 : h > 23) return null;
  const at = new Date(now);
  at.setHours(half ? (h % 12) + (/^(下午|午後|pm)$/i.test(half) ? 12 : 0) : h, Number(minute), 0, 0);
  const chinese = /(\d+)月(\d+)日/.exec(text);
  const english = new RegExp(`(${MONTHS.join("|")})[a-z]* (\\d+)`).exec(text);
  if (chinese) at.setMonth(Number(chinese[1]) - 1, Number(chinese[2]));
  else if (english) at.setMonth(MONTHS.indexOf(english[1]!), Number(english[2]));
  else if (at <= now) at.setDate(at.getDate() + 1);
  // A date that is past is next year's.
  if (at < now) at.setFullYear(at.getFullYear() + 1);
  return at.toISOString();
}

/** The limits as BaoCode shows them, from the lines of Gemini's page on them; null when they are not there (yet). */
export function quotaOf(lines: string[], now = new Date()) {
  const used = lines.flatMap((line, index) => {
    // Match Gemini's usage labels, not promotions or the separate overage balance.
    const label = line.trim().match(/^(?:已使用\s*\d+(?:[.,]\d+)?\s*%|\d+(?:[.,]\d+)?\s*%\s*(?:used|を使用済み))$/i);
    if (!label) return [];
    const percent = Number(label[0].match(/[\d.,]+/)![0].replace(",", "."));
    return [{ used: percent / 100, reset: resetTime(lines[index + 1] ?? "", now) }];
  });
  if (used.length !== LIMITS.length || used.some((bucket) => bucket.used > 1)) return null;
  const buckets = LIMITS.map((limit, index) => ({
    ...limit,
    remainingFraction: 1 - used[index]!.used,
    resetTime: used[index]!.reset,
  }));
  // BaoCode shows a limit in the chat only when the model on it is named here.
  const description = MODELS.map((model) => model.label).join(", ");
  return { updatedAt: now.getTime(), groups: [{ name: "Gemini App", description, buckets }] };
}
