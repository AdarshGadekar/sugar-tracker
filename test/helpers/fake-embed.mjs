// A toy embedding for tests: bag of words hashed into 384 dimensions, normalised.
// Not semantic at all — it only has to make "maltodextrin" questions land near the maltodextrin chunk.
import { hashText } from "../../supabase/functions/_shared/rag-core.js";

const STOP = new Set(("a an and are as at be but by can do does for from how i if in is it its me my no not of on or so " +
  "that the their them then there these they this to was we what when which who why will with you your").split(" "));

export function fakeEmbed(text) {
  const v = new Array(384).fill(0);
  for (const w of String(text).toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (STOP.has(w)) continue;
    v[parseInt(hashText(w), 16) % 384] += 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

export const cosine = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
