import {
  EMBEDDING_MODEL,
  KEYWORD_THRESHOLD,
  RERANK_THRESHOLD,
  RERANKER_MODEL,
  RETRIEVAL_K,
} from "../src/lib/retrieval-config";
import type { Match } from "../src/lib/types";
import { SYSTEM } from "./agent";
import type { Env } from "./env";
import { normalizeMatches } from "./skills";

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const CANDIDATE_LIMIT = 3;
const MIN_SIMILARITY = 0.9;
// Vectorize caps metadata at 10 KiB per vector; the rest is headroom for the matches.
const MAX_TEXT_BYTES = 8_000;

const EQUIVALENCE_PROMPT = `Two texts describe a role, course or person. Decide whether both would be mapped to exactly the same professional skills at exactly the same responsibility levels.

Answer NO if they differ in seniority, autonomy, or scope (junior or senior, assist or lead, team or organisation), or if either one adds, drops or changes a duty, a skill or a technology.
Answer YES only if the differences are wording, order, spelling, formatting, or details unrelated to the work.

Text A:
{a}

Text B:
{b}

Reply with ONLY YES or NO.`;

type Entry = { text: string; matches: string; createdAt: number };

export type CacheLookup = {
  matches?: Match[];
  save: (matches: Match[]) => Promise<void>;
};

export async function lookupMatches(env: Env, input: string): Promise<CacheLookup | undefined> {
  const text = input.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  if (new TextEncoder().encode(text).length > MAX_TEXT_BYTES) return undefined;

  const namespace = (await sha256(configFingerprint(env))).slice(0, 16);
  const id = await sha256(`${namespace}:${text}`);
  const save = async (values: number[], matches: Match[]) => {
    const entry: Entry = {
      text,
      matches: JSON.stringify(matches.map(({ code, level }) => ({ code, level }))),
      createdAt: Date.now(),
    };
    await env.MATCH_CACHE.upsert([{ id, namespace, values, metadata: entry }]);
  };

  // Needs no model call, so repeats still work once the spending limit is reached.
  const [exact] = await env.MATCH_CACHE.getByIds([id]);
  if (exact && isFresh(exact.metadata as Entry)) {
    return {
      matches: readMatches(exact.metadata as Entry),
      save: (matches) => save([...exact.values], matches),
    };
  }

  const vector = await embed(env, text);
  const { matches: neighbours } = await env.MATCH_CACHE.query(vector, {
    topK: CANDIDATE_LIMIT,
    namespace,
    returnMetadata: "all",
  });
  const candidates = neighbours
    .filter(({ score }) => score >= MIN_SIMILARITY)
    .map(({ metadata }) => metadata as Entry)
    .filter(isFresh);
  const verdicts = await Promise.all(
    candidates.map((candidate) => isEquivalent(env, candidate.text, text)),
  );
  const hit = candidates.find((_, index) => verdicts[index]);

  return {
    matches: hit && readMatches(hit),
    save: (matches) => save(vector, matches),
  };
}

// Entries from another model, prompt or retrieval setting land in a different namespace.
function configFingerprint(env: Env): string {
  return JSON.stringify([env.MODEL, SYSTEM, RETRIEVAL_K, RERANK_THRESHOLD, KEYWORD_THRESHOLD]);
}

function isFresh(entry: Entry): boolean {
  return Date.now() - entry.createdAt < MAX_AGE_MS;
}

function readMatches(entry: Entry): Match[] {
  return normalizeMatches(JSON.parse(entry.matches) as { code: string; level: number }[]);
}

async function embed(env: Env, text: string): Promise<number[]> {
  const response = await env.AI.run(
    EMBEDDING_MODEL,
    { text: [text] },
    { gateway: { id: env.AI_GATEWAY_ID } },
  );
  return (response as { data: number[][] }).data[0];
}

// Similarity alone scores "lead" vs "assist" above a one-letter typo, so levels need this check.
async function isEquivalent(env: Env, a: string, b: string): Promise<boolean> {
  const prompt = EQUIVALENCE_PROMPT.replace("{a}", () => a).replace("{b}", () => b);
  const response = await env.AI.run(
    RERANKER_MODEL,
    { messages: [{ role: "user", content: prompt }], temperature: 0, max_tokens: 4 },
    { gateway: { id: env.AI_GATEWAY_ID } },
  );
  const answer = String((response as { response?: unknown }).response ?? "");
  return answer.trim().toUpperCase().startsWith("YES");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
