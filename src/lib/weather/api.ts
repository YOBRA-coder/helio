import { createServerFn } from "@tanstack/react-start";
import type { WeatherFile } from "./runner.ts";

export interface WeatherView {
  signedIn: boolean;
  file: WeatherFile | null;
  now: number;
}

export const getWeather = createServerFn({ method: "GET" }).handler(async (): Promise<WeatherView> => {
  const sess = await import("../accounts/session.server.ts");
  const { readWeather } = await import("./runner.ts");
  const user = await sess.currentUser();
  if (!user) return { signedIn: false, file: null, now: Date.now() };
  return { signedIn: true, file: await readWeather(sess.accounts().userDir(user.id)), now: Date.now() };
});
