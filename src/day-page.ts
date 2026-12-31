import { MoodleSite } from "./site.ts";

/** The page of Moodle that shows the dates of a day: it holds no secret. */
export function dayPage(site: string, startMs: number): string {
  const seconds = Math.floor(startMs / 1000);
  const page = `/calendar/view.php?view=day&time=${seconds}`;
  return new MoodleSite(site).page(page).href;
}
