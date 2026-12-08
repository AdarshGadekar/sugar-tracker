// Module hooks so the Deno Edge Function code can be imported by Node in tests:
// "jsr:" type-only imports become empty modules, and the npm: packages map to local fakes.
const here = new URL("./", import.meta.url);
const MAP = {
  "npm:@supabase/supabase-js@2": new URL("fake-supabase.mjs", here).href,
  "npm:@anthropic-ai/sdk": new URL("fake-anthropic.mjs", here).href,
};

export async function resolve(specifier, context, next) {
  if (specifier.startsWith("jsr:")) return { url: "data:text/javascript,export{}", shortCircuit: true };
  if (MAP[specifier]) return { url: MAP[specifier], shortCircuit: true };
  return next(specifier, context);
}
