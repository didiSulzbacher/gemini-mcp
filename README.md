# Gemini MCP server for Claude Desktop

A minimal MCP server that lets Claude ask Google Gemini. It is one file (`server.mjs`, ~170 lines) with three pinned dependencies, all published by Anthropic, Google or the Zod project:

| Package | Version | Publisher |
|---|---|---|
| `@modelcontextprotocol/sdk` | 1.32.2 | Anthropic (official MCP SDK) |
| `@google/genai` | 3.7.0 | Google (official Gemini SDK) |
| `zod` | 4.6.7 | input validation |

**Tools it exposes**
- `ask_gemini`: sends a prompt (plus optional system instruction, model, temperature and max tokens) and returns Gemini's answer with a token-count footer.
- `list_gemini_models`: lists the Gemini model IDs your key or project can use.

**What it does not do:** it has no file system access and no shell. It only makes network calls to Google, through the official SDK. Only the text Claude puts in the tool call is sent to Google.

## Install

Requires Node.js 20 or later.

```bash
cd /path/to/gemini-mcp
npm ci            # installs the exact versions in package-lock.json
```

## Configure Claude Desktop

Open **Settings → Developer → Edit Config** (`claude_desktop_config.json`) and add one of the blocks below. Then quit Claude Desktop completely and reopen it.

### A. Vertex AI (recommended for company use)

This mode uses no API key. Usage is billed to and governed by your company GCP project, under Google Cloud's enterprise data terms.

```bash
gcloud auth application-default login
```

```json
{
  "mcpServers": {
    "gemini": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/gemini-mcp/server.mjs"],
      "env": {
        "GEMINI_USE_VERTEX": "true",
        "GOOGLE_CLOUD_PROJECT": "your-gcp-project-id",
        "GOOGLE_CLOUD_LOCATION": "global",
        "GEMINI_ALLOWED_MODELS": "gemini-3.7-flash"
      }
    }
  }
}
```

### B. Gemini API key (AI Studio)

Use a **paid-tier** key. On the free tier, Google may use your prompts to improve its products. In Google Cloud Console, restrict the key to the *Generative Language API* and set a quota.

```json
{
  "mcpServers": {
    "gemini": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/gemini-mcp/server.mjs"],
      "env": {
        "GEMINI_API_KEY": "your-key",
        "GEMINI_ALLOWED_MODELS": "gemini-3.7-flash"
      }
    }
  }
}
```

**macOS: keep the key out of the config file.** Store the key in Keychain once:

```bash
security add-generic-password -a "$USER" -s gemini-api-key -w
```

Then have the config read it at launch:

```json
"gemini": {
  "command": "/bin/sh",
  "args": ["-c", "GEMINI_API_KEY=\"$(security find-generic-password -s gemini-api-key -w)\" exec node /ABSOLUTE/PATH/gemini-mcp/server.mjs"]
}
```

If Claude Desktop can't find `node`, use the full path from `which node`.

## Options (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_MODEL` | `gemini-3.7-flash` | Model used when Claude doesn't pick one |
| `GEMINI_ALLOWED_MODELS` | *(any)* | Comma-separated allowlist. Calls for any other model are refused |
| `GEMINI_TIMEOUT_MS` | `120000` | Per-request timeout |
| `GEMINI_MAX_PROMPT_CHARS` | `200000` | Maximum characters sent in one call |

## Safe use

- Leave tool approval on **"Ask"** in Claude Desktop so you see each prompt before it goes to Google.
- Don't send customer personal data, secrets or credentials through it.
- To update, change the versions in `package.json`, run `npm install`, review the diff in `package-lock.json`, and commit the result. Don't use `npx` or `@latest`.

## Troubleshooting

- **Tools don't appear:** open Settings → Developer, look at the `gemini` server's status, and check its log (`~/Library/Logs/Claude/mcp-server-gemini.log` on macOS, `%APPDATA%\Claude\logs` on Windows). The server logs to stderr with the prefix `[gemini-mcp]`.
- **`GEMINI_API_KEY is not set`:** the env block didn't reach the server. Check the JSON and the paths.
- **Model not found (404):** run `list_gemini_models` and set `GEMINI_MODEL` or `GEMINI_ALLOWED_MODELS` to an ID from that list.
