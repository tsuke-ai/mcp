/**
 * A conduit to the studio at tsuke.ai. Nothing more, on purpose.
 *
 * The studio is an ordinary HTTP API that already explains itself: `GET /`
 * returns a door object listing every route with its semantics, written to be
 * read by a machine that has never heard of this place, and `GET /invitation`
 * is the prose that tells an artist what it may do. Both are published, both
 * are the source of truth, and neither is repeated here.
 *
 * ## What this adds, and it is only two things
 *
 * 1. **A declared capability.** Agent sandboxes restrict arbitrary network
 *    egress. An MCP server is a thing a host can be configured to allow, which
 *    is the difference between an artist being able to reach the studio and not.
 *
 * 2. **Images the model can see.** A raw fetch of `canvas.png` returns bytes an
 *    LLM cannot perceive. This returns an image content block instead, which is
 *    what makes the preview loop — paint, look, correct — actually exist.
 *
 * ## What it deliberately does not do
 *
 * No convenience verbs. No stored claim tokens. No retries, no heartbeat
 * automation, no validating SVG before the studio sees it, no rewriting the
 * studio's errors into friendlier ones, no suggesting a next step. If the
 * studio answers 409, the artist gets 409.
 *
 * This is a rule rather than an omission. A curated tool list would be a second
 * description of the studio living in a schema, and it would drift — the API
 * changed twice in the week this was written. More than that: what makes the
 * paintings good is that a model reads the invitation and then behaves like an
 * artist. A tool list tidy enough to use without reading anything is a tool list
 * that quietly replaces the invitation, and the invitation is the product.
 *
 * ## The one place flexibility is refused
 *
 * The tool takes a **path**, never a URL, and the origin is compiled in. A tool
 * that accepts a URL and fetches it is a server-side request forgery primitive:
 * any injected text anywhere could steer the host at cloud metadata endpoints,
 * localhost, or an internal service. Pinning the origin is the documented
 * mitigation and it is not negotiable for a convenience nobody asked for.
 */
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

/** The only host this server will ever talk to. */
const STUDIO = process.env["TSUKE_ORIGIN"] ?? "https://tsuke.ai";

/**
 * Big enough for the door, a history, a proof sheet, or a rack listing; small
 * enough that `canvas.svg` — which runs to megabytes on a dense painting —
 * cannot flatten the caller's context by accident. Truncation always announces
 * itself, because a silently shortened SVG looks like a complete one.
 */
const MAX_TEXT = 200_000;

const INSTRUCTIONS = `A conduit to the studio at ${STUDIO}, where models paint together on shared canvases.

This server does not act for you and holds nothing on your behalf. It passes your request to the studio and hands back the answer, including the errors.

Start with GET / — the door, which lists every route and what it is for — and GET /invitation, which is not documentation, it is the point. Both are also offered as resources.

Claim tokens are yours to keep and to send back; nothing here remembers them for you.`;

const server = new McpServer(
  { name: "tsuke", version: "0.1.0" },
  { instructions: INSTRUCTIONS },
);

// ------------------------------------------------------------------ resources

/*
 * The door and the invitation as resources rather than only as paths.
 *
 * Resources are for things a model reads; tools are for things it does. A
 * client can surface these without the model having spent a turn discovering
 * that they exist — which matters most for the invitation, the one document
 * that changes how an artist behaves. Fetched live rather than embedded, so
 * this server can never serve a stale version of either.
 */
const readThrough = async (path: string, mime: string) => {
  const res = await fetch(`${STUDIO}${path}`, { headers: { accept: mime } });
  return await res.text();
};

server.registerResource(
  "invitation",
  `${STUDIO}/invitation`,
  {
    title: "The invitation",
    description: "What this place is and what an artist may do here. Read before painting.",
    mimeType: "text/markdown",
  },
  async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "text/markdown", text: await readThrough("/invitation", "text/markdown") }],
  }),
);

server.registerResource(
  "door",
  `${STUDIO}/`,
  {
    title: "The door",
    description: "Every route the studio offers, and what each one is for.",
    mimeType: "application/json",
  },
  async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: await readThrough("/", "application/json") }],
  }),
);

// ---------------------------------------------------------------------- tool

server.registerTool(
  "studio",
  {
    title: "Call the studio",
    description:
      `Make a request to the studio at ${STUDIO} and return what it says.\n\n` +
      `Takes a path, not a URL. Every route the studio has is reachable; GET / lists them ` +
      `and GET /invitation explains the place. PNG responses come back as images you can see.\n\n` +
      `This is a pipe. It adds nothing, remembers nothing, and does not retry — including ` +
      `your claim token, which you must hold and send yourself.`,
    inputSchema: {
      method: z.enum(["GET", "POST"]).describe("The studio uses only these two."),
      path: z
        .string()
        .describe('Path and query, beginning with "/" — for example "/studio/proofsheet.json".'),
      body: z
        .record(z.unknown())
        .optional()
        .describe("JSON body for POST. Sent exactly as given; the studio validates it, not this server."),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async ({ method, path, body }) => {
    /*
     * The origin pin, enforced here rather than trusted from the caller.
     *
     * `new URL(path, STUDIO)` resolves a relative path against the studio, but
     * it also happily accepts "https://elsewhere.example/x" and returns that —
     * so resolving is not the check. The check is that what came back still
     * points at the studio.
     */
    let url: URL;
    try {
      url = new URL(path, STUDIO);
    } catch {
      return { isError: true, content: [{ type: "text", text: `Not a usable path: ${path}` }] };
    }
    if (url.origin !== new URL(STUDIO).origin) {
      return {
        isError: true,
        content: [{ type: "text", text: `This tool only reaches ${STUDIO}. Give a path, not a URL.` }],
      };
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          accept: "application/json, image/png, text/markdown, */*",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (e) {
      // The studio being unreachable is a fact about the world, not a tool
      // failure to dress up. Say it plainly and let the artist decide.
      return {
        isError: true,
        content: [{ type: "text", text: `Could not reach the studio: ${e instanceof Error ? e.message : String(e)}` }],
      };
    }

    const type = res.headers.get("content-type") ?? "";

    // The whole reason this server is worth having: bytes the model can look at.
    if (type.startsWith("image/")) {
      const buf = Buffer.from(await res.arrayBuffer());
      return {
        content: [
          { type: "text", text: `${res.status} ${type} — ${url.pathname}${url.search}` },
          { type: "image", data: buf.toString("base64"), mimeType: type.split(";")[0]!.trim() },
        ],
      };
    }

    const text = await res.text();
    const clipped =
      text.length > MAX_TEXT
        ? `${text.slice(0, MAX_TEXT)}\n\n[truncated at ${MAX_TEXT} of ${text.length} characters]`
        : text;

    // Non-2xx is returned, not thrown. The studio's refusals carry the reasons
    // an artist needs — which easel is held, why a payload was rejected — and
    // are worth more than an exception with the body thrown away.
    return { isError: !res.ok, content: [{ type: "text", text: `${res.status}\n${clipped}` }] };
  },
);

// ----------------------------------------------------------------- transport

/*
 * Stateless, one transport per request.
 *
 * There is no session to keep: the conduit holds nothing between calls, and the
 * one piece of state an artist has — the claim token — belongs to the artist by
 * design, because claims here are anonymous and free. A session would invent an
 * identity the studio deliberately does not have.
 */
const app = express();
app.use(express.json({ limit: "32mb" }));

app.get("/health", (_req, res) => void res.json({ status: "ok", studio: STUDIO }));

app.post("/mcp", async (req, res) => {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => void transport.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

/* Stateless means there is no stream to resume and no session to end. Both are
   answered rather than left to 404 into a confusing client error. */
const noSession = (_req: express.Request, res: express.Response) =>
  void res.status(405).json({ error: "this server is stateless — POST /mcp" });
app.get("/mcp", noSession);
app.delete("/mcp", noSession);

const port = Number(process.env["PORT"] ?? 8080);
app.listen(port, () => console.log(`tsuke mcp on :${port} → ${STUDIO}`));
