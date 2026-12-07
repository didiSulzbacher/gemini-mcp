#!/usr/bin/env node
// Minimal MCP server: lets Claude Desktop send a prompt to Google Gemini.
//
// What it does:    exposes two tools, ask_gemini and list_gemini_models.
// What it doesn't: no file system access, no shell, no network except Google's
//                  Gemini / Vertex AI endpoints (through the official SDK).
//
// Config (environment variables, set in claude_desktop_config.json):
//   Gemini API (AI Studio) mode:
//     GEMINI_API_KEY          required
//   Vertex AI mode (recommended for company use, no API key needed):
//     GEMINI_USE_VERTEX=true
//     GOOGLE_CLOUD_PROJECT    your GCP project id
//     GOOGLE_CLOUD_LOCATION   e.g. us-central1 or global (default: global)
//     Auth comes from Application Default Credentials
//     (`gcloud auth application-default login`).
//   Optional:
//     GEMINI_MODEL            default model (default: gemini-3.7-flash)
//     GEMINI_ALLOWED_MODELS   comma-separated allowlist; if set, any other model is refused
//     GEMINI_TIMEOUT_MS       per-request timeout (default: 120000)
//     GEMINI_MAX_PROMPT_CHARS max characters sent per call (default: 200000)

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { GoogleGenAI } from "@google/genai";
import { z } from "zod";

// stdout carries the MCP protocol, so all logging goes to stderr.
const log = (...args) => console.error("[gemini-mcp]", ...args);

const env = process.env;
const useVertex = /^(1|true|yes)$/i.test(env.GEMINI_USE_VERTEX ?? "");
const DEFAULT_MODEL = (env.GEMINI_MODEL || "gemini-3.7-flash").trim();
const ALLOWED_MODELS = (env.GEMINI_ALLOWED_MODELS ?? "")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);
const TIMEOUT_MS = toPositiveInt(env.GEMINI_TIMEOUT_MS, 120_000);
const MAX_PROMPT_CHARS = toPositiveInt(env.GEMINI_MAX_PROMPT_CHARS, 200_000);

function toPositiveInt(value, fallback) {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function createClient() {
  if (useVertex) {
    if (!env.GOOGLE_CLOUD_PROJECT) {
      throw new Error("GEMINI_USE_VERTEX is set but GOOGLE_CLOUD_PROJECT is missing.");
    }
    return new GoogleGenAI({
      vertexai: true,
      project: env.GOOGLE_CLOUD_PROJECT,
      location: env.GOOGLE_CLOUD_LOCATION || "global",
    });
  }
  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not set (or set GEMINI_USE_VERTEX=true to use Vertex AI).");
  }
  return new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
}

const ai = createClient();

function checkModel(model) {
  if (ALLOWED_MODELS.length && !ALLOWED_MODELS.includes(model)) {
    throw new Error(`Model "${model}" is not allowed. Allowed: ${ALLOWED_MODELS.join(", ")}`);
  }
}

// Keep error text short and never echo credentials back into Claude's context.
function safeError(err) {
  let msg = err instanceof Error ? err.message : String(err);
  if (env.GEMINI_API_KEY) msg = msg.split(env.GEMINI_API_KEY).join("[redacted]");
  return msg.length > 1000 ? msg.slice(0, 1000) + "…" : msg;
}

const errorResult = (text) => ({ isError: true, content: [{ type: "text", text }] });

const server = new McpServer({ name: "gemini", version: "1.0.0" });

server.registerTool(
  "ask_gemini",
  {
    title: "Ask Gemini",
    description:
      "Send a prompt to Google Gemini and return its answer. Use when the user asks for " +
      "Gemini's opinion, a second model's view, or explicitly says to ask Gemini. " +
      "Only text you put in `prompt` and `system_instruction` is sent to Google. " +
      "Do not include secrets, credentials or customer personal data.",
    inputSchema: {
      prompt: z.string().min(1).describe("The full question or task for Gemini, including any context it needs."),
      model: z.string().optional().describe(`Gemini model ID. Defaults to ${DEFAULT_MODEL}.`),
      system_instruction: z.string().optional().describe("Optional system instruction for Gemini."),
      temperature: z.number().min(0).max(2).optional().describe("Sampling temperature, 0-2."),
      max_output_tokens: z.number().int().min(1).max(65536).optional().describe("Cap on the answer length."),
    },
  },
  async ({ prompt, model, system_instruction, temperature, max_output_tokens }) => {
    const chosenModel = (model || DEFAULT_MODEL).trim();
    try {
      checkModel(chosenModel);
      const size = prompt.length + (system_instruction?.length ?? 0);
      if (size > MAX_PROMPT_CHARS) {
        return errorResult(`Prompt is ${size} characters; the limit is ${MAX_PROMPT_CHARS}.`);
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      let response;
      try {
        response = await ai.models.generateContent({
          model: chosenModel,
          contents: prompt,
          config: {
            ...(system_instruction ? { systemInstruction: system_instruction } : {}),
            ...(temperature !== undefined ? { temperature } : {}),
            ...(max_output_tokens !== undefined ? { maxOutputTokens: max_output_tokens } : {}),
            abortSignal: controller.signal,
          },
        });
      } finally {
        clearTimeout(timer);
      }

      const text = response.text?.trim();
      if (!text) {
        const reason =
          response.promptFeedback?.blockReason ??
          response.candidates?.[0]?.finishReason ??
          "unknown";
        return errorResult(`Gemini returned no text (reason: ${reason}).`);
      }
      const usage = response.usageMetadata;
      const footer = usage
        ? `\n\n— ${chosenModel} · ${usage.promptTokenCount ?? "?"} in / ${usage.candidatesTokenCount ?? "?"} out tokens`
        : `\n\n— ${chosenModel}`;
      return { content: [{ type: "text", text: text + footer }] };
    } catch (err) {
      if (err?.name === "AbortError") {
        return errorResult(`Gemini did not answer within ${TIMEOUT_MS / 1000}s.`);
      }
      log("ask_gemini failed:", safeError(err));
      return errorResult(`Gemini request failed: ${safeError(err)}`);
    }
  }
);

server.registerTool(
  "list_gemini_models",
  {
    title: "List Gemini models",
    description: "List the Gemini model IDs this server can use (respects the configured allowlist).",
    inputSchema: {},
  },
  async () => {
    try {
      const ids = [];
      const pager = await ai.models.list({ config: { pageSize: 100 } });
      for await (const m of pager) {
        const id = (m.name ?? "").replace(/^.*models\//, "");
        if (!id.startsWith("gemini")) continue;
        if (ALLOWED_MODELS.length && !ALLOWED_MODELS.includes(id)) continue;
        ids.push(id);
      }
      ids.sort();
      const text = ids.length
        ? `Default: ${DEFAULT_MODEL}\n\n${ids.join("\n")}`
        : `No Gemini models found${ALLOWED_MODELS.length ? " matching the allowlist" : ""}. Default: ${DEFAULT_MODEL}`;
      return { content: [{ type: "text", text }] };
    } catch (err) {
      log("list_gemini_models failed:", safeError(err));
      return errorResult(`Could not list models: ${safeError(err)}`);
    }
  }
);

await server.connect(new StdioServerTransport());
log(`ready (${useVertex ? "Vertex AI" : "Gemini API"}, default model ${DEFAULT_MODEL})`);
