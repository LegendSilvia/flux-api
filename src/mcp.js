/**
 * MCP server at POST /mcp (Streamable HTTP, stateless, JSON answers). Sign-in: oauth.js.
 *
 * claude.ai cuts tool results off at about 150,000 characters and most images are bigger than that. So a big
 * image comes back as a smaller WebP preview, and the full-size file is kept in D1 for a day behind an
 * unguessable link (GET /i/<id>), which is also how an agent saves the file.
 */
import { randomToken, requireToken } from "./oauth.js";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_INLINE_CHARS = 140_000;
const PART_CHARS = 1_000_000; // a multiple of 4, so each part is valid base64 by itself
const IMAGE_TTL = 86400;
const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

const now = () => Math.floor(Date.now() / 1000);

function toolList({ SCENARIOS, STYLES }) {
  return [
    {
      name: "generate_image",
      title: "Generate image",
      description:
        "Make an image with FLUX.2 [klein] 4B. Pick the scenario that fits; it sets framing, size and background. " +
        "Returns the image (a smaller preview when the file is big) and a link to the full-size file that works for 24 hours. " +
        "Each image uses part of a daily budget, about 27 neurons per started 512x512 tile (see get_usage). " +
        "If the budget is used up, stop: retrying doesn't help before 00:00 UTC.",
      inputSchema: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            maxLength: 2048,
            description:
              "The subject only: what it is, colors, materials, mood. Leave out framing and background words, the scenario adds them.",
          },
          scenario: {
            type: "string",
            enum: Object.keys(SCENARIOS),
            description: `Default custom. ${Object.entries(SCENARIOS).map(([k, s]) => `${k}: ${s.description}`).join(" ")}`,
          },
          style: { type: "string", enum: Object.keys(STYLES), description: "Art style. Default none." },
          width: { type: "integer", minimum: 256, maximum: 1536, description: "Snapped to a multiple of 16. Default from the scenario." },
          height: { type: "integer", minimum: 256, maximum: 1536, description: "Snapped to a multiple of 16. Default from the scenario." },
          transparent: { type: "boolean", description: "Remove the background (PNG). Default from the scenario." },
          seed: { type: "integer", minimum: 0, description: "Same seed and inputs give a similar image." },
          ref: {
            type: "string",
            description: 'Reference image as base64 or a data URL, required by the edit scenario. Call it "image 0" in the prompt. Keep it small.',
          },
        },
        required: ["prompt"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    {
      name: "list_options",
      title: "List scenarios and styles",
      description: "The scenarios (what each is for, default size and background, neurons per image) and the art styles.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "get_usage",
      title: "Get remaining budget",
      description: "How much of today's image budget is used and roughly how many images are left.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
  ];
}

const text = (value) => ({ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 1) });

async function storeImage(env, origin, image, mime) {
  const id = randomToken();
  const expires = now() + IMAGE_TTL;
  const insert = env.USAGE.prepare("INSERT INTO mcp_images (id, part, mime, data, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)");
  const statements = [env.USAGE.prepare("DELETE FROM mcp_images WHERE expires_at < ?1").bind(now())];
  for (let i = 0; i * PART_CHARS < image.length; i++) {
    statements.push(insert.bind(id, i, mime, image.slice(i * PART_CHARS, (i + 1) * PART_CHARS), expires));
  }
  await env.USAGE.batch(statements);
  return { url: `${origin}/i/${id}.${EXTENSIONS[mime] || "bin"}`, until: new Date(expires * 1000).toISOString() };
}

/** GET /i/<id>.<ext>: the full-size file. */
export async function serveImage(pathname, env, base64ToBytes) {
  const id = /^\/i\/([\w-]{43})\.\w+$/.exec(pathname)?.[1];
  const { results } = id
    ? await env.USAGE.prepare("SELECT mime, data FROM mcp_images WHERE id = ?1 AND expires_at >= ?2 ORDER BY part").bind(id, now()).all()
    : { results: [] };
  if (!results.length) return new Response("This image link is wrong or has expired.", { status: 404 });
  return new Response(new Blob(results.map((r) => base64ToBytes(r.data))), {
    headers: {
      "content-type": results[0].mime,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex",
    },
  });
}

async function generateImage(args, env, origin, api) {
  let ref = null;
  try {
    if (args.ref) ref = api.refFromBase64(String(args.ref));
  } catch (err) {
    return { content: [text(`ref: ${err?.message || err}`)], isError: true };
  }
  const { status, data } = await api.createImage({ get: (k) => args[k] ?? null, ref }, env);
  if (status !== 200) return { content: [text(data)], isError: true };

  const { image, mime, ...info } = data;
  try {
    const file = await storeImage(env, origin, image, mime);
    info.full_size_url = file.url;
    info.full_size_mime = mime;
    info.url_works_until = file.until;
  } catch (err) {
    console.error("Storing the image failed", err);
    info.warning = [info.warning, "The full-size file could not be stored, so there is no link."].filter(Boolean).join(" ");
  }

  const content = [];
  if (image.length <= MAX_INLINE_CHARS) {
    content.push({ type: "image", data: image, mimeType: mime });
  } else {
    const preview = await api.previewImage(env, image);
    if (preview && preview.length <= MAX_INLINE_CHARS) {
      content.push({ type: "image", data: preview, mimeType: "image/webp" });
      info.shown = "a smaller preview; the full-size file is at full_size_url";
    } else {
      info.shown = "nothing, the image is too big to show here; open full_size_url";
    }
  }
  content.push(text(info));
  return { content };
}

async function callTool(params, env, origin, api) {
  const args = params?.arguments ?? {};
  switch (params?.name) {
    case "generate_image":
      return generateImage(args, env, origin, api);
    case "list_options": {
      const { scenarios, styles, model } = api.apiDescription();
      return { content: [text({ model: model.label, scenarios, styles })] };
    }
    case "get_usage": {
      const usage = await api.readUsage(env);
      const left = Math.max(0, usage.neuron_daily_limit - usage.neurons_today);
      return {
        content: [
          text({
            ...usage,
            neurons_left_today: left,
            images_left_512x512: Math.floor(left / api.MODEL.cost({ w: 512, h: 512 })),
            images_left_1024x1024: Math.floor(left / api.MODEL.cost({ w: 1024, h: 1024 })),
          }),
        ],
      };
    }
    default:
      return null;
  }
}

export async function handleMcp(request, env, api) {
  if (!env.USAGE) return new Response("The USAGE database is missing.", { status: 503 });
  const refused = await requireToken(request, env);
  if (refused) return refused;
  // No server-sent stream and no sessions, so POST is the only method.
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });

  const reply = (body, status = 200) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", ...body }), { status, headers: { "content-type": "application/json" } });
  const fail = (id, code, message, status = 200) => reply({ id: id ?? null, error: { code, message } }, status);

  const message = await request.json().catch(() => undefined);
  if (message === undefined) return fail(null, -32700, "The body is not JSON.", 400);
  if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0") {
    return fail(null, -32600, "Send one JSON-RPC 2.0 message.", 400);
  }
  const { id, method, params } = message;
  // Notifications, and answers to requests this server never sends.
  if (id === undefined || typeof method !== "string") return new Response(null, { status: 202 });

  const version = request.headers.get("mcp-protocol-version");
  if (version && method !== "initialize" && !VERSIONS.includes(version)) {
    return fail(id, -32600, `Unsupported protocol version. Supported: ${VERSIONS.join(", ")}.`, 400);
  }

  try {
    switch (method) {
      case "initialize":
        return reply({
          id,
          result: {
            protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: "flux-playground", title: "FLUX Playground", version: "1.0.0" },
            instructions:
              "Makes images with FLUX.2. Call generate_image with a short description of the subject and the scenario that fits. " +
              "To save a picture, download full_size_url from the result; the link stops working after 24 hours.",
          },
        });
      case "ping":
        return reply({ id, result: {} });
      case "tools/list":
        return reply({ id, result: { tools: toolList(api) } });
      case "tools/call": {
        const result = await callTool(params, env, new URL(request.url).origin, api);
        return result ? reply({ id, result }) : fail(id, -32602, `Unknown tool "${params?.name}".`);
      }
      default:
        return fail(id, -32601, `Unknown method "${method}".`);
    }
  } catch (err) {
    console.error("MCP call failed", err);
    return fail(id, -32603, "The server hit an error. Try again later.");
  }
}
