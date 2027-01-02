import { ALLOW_ALL, parseRobots, type RobotsRules } from '../core';
import type { Fetcher } from './types';

/** The text of `<origin>/robots.txt`, or null after any failure (404, network). */
export async function loadRobotsText(fetcher: Fetcher, origin: string): Promise<string | null> {
  try {
    return (await fetcher.fetch(`${origin}/robots.txt`)).body.toString('utf8');
  } catch {
    return null;
  }
}

/** Loads `<origin>/robots.txt`. Any failure (404, network) means everything is allowed. */
export async function loadRobots(fetcher: Fetcher, origin: string, agent: string): Promise<RobotsRules> {
  const text = await loadRobotsText(fetcher, origin);
  return text === null ? ALLOW_ALL : parseRobots(text, agent);
}
