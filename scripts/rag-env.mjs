// Tiny .env reader for the local RAG scripts (no dependency). Real env vars win over .env.
import { existsSync, readFileSync } from "node:fs";

export function loadEnv(file = new URL("../.env", import.meta.url)) {
  const env = {};
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  }
  return { ...env, ...process.env };
}

export function need(env, ...keys) {
  const missing = keys.filter((k) => !env[k]);
  if (missing.length) {
    console.error(`Missing ${missing.join(", ")} (set them in .env or the environment).`);
    process.exit(1);
  }
}

export const functionUrl = (env, name) => `${env.SUPABASE_URL.replace(/\/+$/, "")}/functions/v1/${name}`;
