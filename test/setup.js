// Lets Node import .html as a string, like the Text rule in wrangler.jsonc. Needs Node 22.15 or newer.
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";

registerHooks({
  load(url, context, next) {
    if (!url.endsWith(".html")) return next(url, context);
    const source = `export default ${JSON.stringify(readFileSync(new URL(url), "utf8"))}`;
    return { format: "module", source, shortCircuit: true };
  },
});
