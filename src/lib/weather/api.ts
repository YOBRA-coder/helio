import { createServerFn } from "@tanstack/react-start";
import type { WeatherFile } from "./runner.ts";
import type { WeatherSummary } from "./desk.ts";

export interface WeatherView {
  signedIn: boolean;
  file: WeatherFile | null;
  summary: WeatherSummary | null;
  now: number;
}

export const getWeather = createServerFn({ method: "GET" }).handler(async (): Promise<WeatherView> => {
  const sess = await import("../accounts/session.server.ts");
  const { readWeather } = await import("./runner.ts");
  const { summarizeWeather } = await import("./desk.ts");
  const user = await sess.currentUser();
  if (!user) return { signedIn: false, file: null, summary: null, now: Date.now() };
  const file = await readWeather(sess.accounts().userDir(user.id));
  return { signedIn: true, file, summary: file ? summarizeWeather(file.state) : null, now: Date.now() };
});
