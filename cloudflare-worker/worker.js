/**
 * Cloudflare Worker: Gemini key proxy for om_s-english
 *
 * Purpose:
 *  - Keeps your real GEMINI_API_KEY on the server (as a Worker secret), never sent to the browser.
 *  - /token   -> mints a short-lived, constrained ephemeral token for the Live API (voice tutor).
 *  - /exercises -> proxies the one-shot "generate practice exercises" REST call.
 *
 * Deploy:
 *  1. npm install -g wrangler   (if you don't have it)
 *  2. npm install               (installs @google/genai in this folder)
 *  3. wrangler login
 *  4. wrangler secret put GEMINI_API_KEY     (paste your real key when prompted, never in code)
 *  5. wrangler deploy
 *  6. Update ALLOWED_ORIGIN below to your GitHub Pages URL before deploying.
 */

import { GoogleGenAI } from "@google/genai";

const ALLOWED_ORIGIN = "https://ommishra-1970.github.io";
const MODEL = "gemini-3.1-flash-live-preview";

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin === ALLOWED_ORIGIN ? origin : "null",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    if (origin !== ALLOWED_ORIGIN) {
      return new Response(JSON.stringify({ error: "Origin not allowed" }), {
        status: 403,
        headers: { "Content-Type": "application/json", ...cors },
      });
    }

    if (url.pathname === "/token" && request.method === "POST") {
      return handleTokenRequest(request, env, cors);
    }

    if (url.pathname === "/exercises" && request.method === "POST") {
      return handleExercisesRequest(request, env, cors);
    }

    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json", ...cors },
    });
  },
};

async function handleTokenRequest(request, env, cors) {
  try {
    // Let the client tell us which voice it wants for this session,
    // since ephemeral tokens only permit fields explicitly granted here.
    let requestedVoice = "Kore";
    try {
      const body = await request.json();
      if (body && typeof body.voice === "string") {
        requestedVoice = body.voice;
      }
    } catch {
      // No JSON body sent — fall back to default voice.
    }

    const ai = new GoogleGenAI({
      apiKey: env.GEMINI_API_KEY,
      httpOptions: { apiVersion: "v1alpha" },
    });

    const expireTime = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    const token = await ai.authTokens.create({
      config: {
        uses: 1,
        expireTime,
        liveConnectConstraints: {
          model: MODEL,
          config: {
            sessionResumption: {},
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: requestedVoice } },
              languageCode: "en-IN",
            },
          },
        },
        httpOptions: { apiVersion: "v1alpha" },
      },
    });

    return new Response(JSON.stringify({ token: token.name }), {
      headers: { "Content-Type": "application/json", ...cors },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err && err.message ? err.message : err) }), {
      status: 500,
      headers: { "Content-Type": "application/json", ...cors },
    });
  }
}

async function handleExercisesRequest(request, env, cors) {
  try {
    const body = await request.json();
    const ai = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });

    const result = await ai.models.generateContent({
      model: "gemini-2.0-flash",
      contents: body.contents,
      config: body.generationConfig,
    });

    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: result.text }] } }],
    }), {
      headers: { "Content-Type": "application/json", ...cors },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err && err.message ? err.message : err) }), {
      status: 500,
      headers: { "Content-Type": "application/json", ...cors },
    });
  }
}
