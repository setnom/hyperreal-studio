import { addCredits, IMG_UNIT, VID_UNIT, classifyFailure, tagFailure } from "./_credits.js";
const SB_URL = "https://pygcsyqahhdtmwmqklnl.supabase.co";
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "https://nanobanano.studio";

const ALLOWED_FAL_HOSTS = ["queue.fal.run","fal.run","storage.googleapis.com"];
function isSafeUrl(url) {
  if (!url || typeof url !== "string") return false;
  try {
    const p = new URL(url);
    return p.protocol === "https:" && ALLOWED_FAL_HOSTS.some(h => p.hostname === h || p.hostname.endsWith("."+h));
  } catch { return false; }
}

async function verifyToken(user_token) {
  const anonKey = process.env.SUPABASE_ANON_KEY;
  const res = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: anonKey, Authorization: `Bearer ${user_token}` } });
  const user = await res.json();
  if (!user?.id) throw new Error("Invalid session");
  return user.id;
}

function extractVideoUrl(result) {
  if (!result) return null;
  if (result.video?.url) return result.video.url;
  if (result.videos?.[0]?.url) return result.videos[0].url;
  if (typeof result.url === "string" && result.url.startsWith("http")) return result.url;
  if (result.output?.video?.url) return result.output.video.url;
  return null;
}

function extractImageUrl(result) {
  if (!result) return null;
  if (result.images?.[0]?.url) return result.images[0].url;
  if (result.image?.url) return result.image.url;
  if (typeof result.url === "string" && result.url.startsWith("http")) return result.url;
  return null;
}

// Extract human-readable error from fal.ai error responses
function extractErrorMessage(data) {
  // Common fal.ai error formats
  if (data?.detail) {
    if (typeof data.detail === "string") return data.detail;
    if (Array.isArray(data.detail)) return data.detail.map(d => d.msg || d.message || JSON.stringify(d)).join("; ");
  }
  if (data?.error) return typeof data.error === "string" ? data.error : JSON.stringify(data.error);
  if (data?.message) return data.message;
  if (data?.logs) {
    const errLog = data.logs.find(l => l.level === "ERROR" || l.message?.includes("sensitive") || l.message?.includes("error"));
    if (errLog) return errLog.message;
  }
  return "Generation failed";
}

// Translate technical fal.ai errors to user-friendly messages
function humanizeError(msg) {
  if (!msg) return msg;
  const m = msg.toLowerCase();
  if (m.includes("likenesses") || m.includes("real people") || m.includes("private information"))
    return "La imagen contiene personas reales reconocibles. El modelo no puede procesar este contenido. Usá ilustraciones, personajes animados o imágenes sin personas. Tu crédito fue devuelto.";
  if (m.includes("sensitive content") || m.includes("sensitive"))
    return "Contenido sensible detectado en el output. El modelo bloqueó la generación. Tu crédito fue devuelto.";
  if (m.includes("safety") || m.includes("harmful"))
    return "El contenido generado fue bloqueado por las políticas de seguridad. Intentá con un prompt diferente. Tu crédito fue devuelto.";
  if (m.includes("nsfw"))
    return "Contenido NSFW detectado. Modificá la imagen o el prompt. Tu crédito fue devuelto.";
  return msg;
}


// Refund ONLY when fal produced no output (it didn't run / was rejected) — every caller is a no-output path.
async function refundCredits(userId, endpoint, reqId, serviceKey, errMsg = "") {
  try {
    const searchKey = encodeURIComponent(reqId + "|" + endpoint);
    const findRes = await fetch(
      `${SB_URL}/rest/v1/generations?result_url=eq.${searchKey}&user_id=eq.${userId}&select=id,type,credits_cost&limit=1`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    const found = await findRes.json();
    if (!found?.[0]) return;

    const genType = found[0].type;
    const genId = found[0].id;

    // Mark generation as failed — only if still processing (idempotent: fal webhook may have done it already)
    const failRes = await fetch(`${SB_URL}/rest/v1/generations?id=eq.${genId}&status=eq.processing`, {
      method: "PATCH",
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify({ status: "failed", result_url: null }),
    });
    const failedRows = failRes.ok ? await failRes.json() : [];
    if (!Array.isArray(failedRows) || failedRows.length === 0) return; // already handled

    // Refund exactly what this generation cost (credits_cost saved at submit time)
    const refund = found[0].credits_cost ?? (genType === "image" ? IMG_UNIT : VID_UNIT);
    await addCredits(userId, refund, serviceKey);
    await tagFailure(genId, classifyFailure(errMsg), true, serviceKey);

    console.log(`✓ Refunded ${found[0].credits_cost ?? "default"} credits for user ${userId} gen ${genId} type=${genType}`);
  } catch (e) {
    console.error("Refund error:", e.message);
  }
}

export default async function handler(req, res) {
  const origin = req.headers.origin || "";
  const allowed = origin === ALLOWED_ORIGIN || (origin.endsWith(".vercel.app") && origin.includes("hyperreal-studio"));
  res.setHeader("Access-Control-Allow-Origin", allowed ? origin : ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Vary", "Origin");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const FAL_KEY = process.env.FAL_KEY;
  if (!FAL_KEY) return res.status(500).json({ error: "Server misconfiguration" });

  const { request_id, endpoint, type, user_token, status_url, response_url } = req.body || {};

  if (!request_id || typeof request_id !== "string" || request_id.length > 200)
    return res.status(400).json({ error: "Invalid request_id" });
  if (!user_token) return res.status(401).json({ error: "Authentication required" });

  let userId;
  try { userId = await verifyToken(user_token); }
  catch { return res.status(401).json({ error: "Invalid or expired session" }); }

  const SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

  // v39 — no job may stay "processing" forever: past the limit it is failed + refunded (idempotent)
  let jobAgeMs = 0;
  const JOB_LIMIT_MS = request_id === "pending" ? 15 * 60 * 1000 : 3 * 60 * 60 * 1000;
  const pendingReply = async (st, extra = {}) => {
    if (jobAgeMs > JOB_LIMIT_MS) {
      const msg = "La generación no terminó a tiempo. Tus créditos fueron devueltos. / Generation timed out. Credits refunded.";
      if (SERVICE_KEY) await refundCredits(userId, endpoint, request_id, SERVICE_KEY, "timeout");
      return res.status(200).json({ status: "FAILED", error: msg });
    }
    return res.status(200).json({ status: st, ...extra });
  };

  // Ownership check
  if (SERVICE_KEY) {
    try {
      const searchKey = encodeURIComponent(request_id + "|" + endpoint);
      const ownerRes = await fetch(
        `${SB_URL}/rest/v1/generations?result_url=eq.${searchKey}&select=user_id,created_at&limit=1`,
        { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } }
      );
      const ownerRows = await ownerRes.json();
      if (ownerRows?.[0]?.created_at) jobAgeMs = Date.now() - new Date(ownerRows[0].created_at).getTime();
      if (Array.isArray(ownerRows) && ownerRows.length > 0 && ownerRows[0].user_id !== userId) {
        return res.status(403).json({ error: "Access denied" });
      }
    } catch {}
  }

  // ── Wavespeed jobs (NanoJutsu · Seedance 2.5 Motion Control) ──
  if (typeof endpoint === "string" && (endpoint.startsWith("ws:") || endpoint.startsWith("ws-"))) {
    if (!/^[A-Za-z0-9_-]{6,100}$/.test(request_id)) return res.status(400).json({ error: "Invalid request_id" });
    const WS_KEY = process.env.WAVESPEED_API_KEY;
    if (!WS_KEY) return res.status(500).json({ error: "Server misconfiguration" });
    try {
      const pr = await fetch(`https://api.wavespeed.ai/api/v3/predictions/${request_id}/result`, { headers: { Authorization: `Bearer ${WS_KEY}` } });
      if (pr.status === 404) return pendingReply("IN_QUEUE");
      const pd = await pr.json().catch(() => ({}));
      if (!pr.ok) {
        if (pr.status >= 500) return pendingReply("IN_PROGRESS");
        const errMsg = humanizeError(pd?.message || pd?.error || "Generation failed");
        if (SERVICE_KEY) await refundCredits(userId, endpoint, request_id, SERVICE_KEY, errMsg);
        return res.status(200).json({ status: "FAILED", error: errMsg });
      }
      const st = String(pd?.data?.status || "").toLowerCase();
      const url = (pd?.data?.outputs || [])[0] || null;
      if ((st === "completed" || st === "succeeded") && url) {
        if (SERVICE_KEY) {
          try {
            const searchKey = encodeURIComponent(request_id + "|" + endpoint);
            await fetch(`${SB_URL}/rest/v1/generations?result_url=eq.${searchKey}`, {
              method: "PATCH",
              headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json", Prefer: "return=minimal" },
              body: JSON.stringify({ result_url: url, status: "completed" }),
            });
          } catch (e) { console.error("DB update error:", e.message); }
        }
        return res.status(200).json({ status: "COMPLETED", url, type });
      }
      if (st === "failed" || (st === "completed" && !url) || pd?.data?.error) {
        const errMsg = humanizeError(pd?.data?.error || "Generation failed");
        console.error(`Wavespeed FAILED: ${errMsg} endpoint=${endpoint}`);
        if (SERVICE_KEY) await refundCredits(userId, endpoint, request_id, SERVICE_KEY, errMsg);
        return res.status(200).json({ status: "FAILED", error: errMsg });
      }
      return pendingReply(st === "created" || st === "pending" ? "IN_QUEUE" : "IN_PROGRESS");
    } catch (e) {
      console.error("Wavespeed status error:", e.message);
      return pendingReply("IN_PROGRESS");
    }
  }

  // fal queue: status/result live under the app id (owner/alias), e.g. "meta/muse-image-2/edit" → "meta/muse-image-2".
  // Using the full sub-path made every job recovered after a page refresh look "in progress" forever.
  const falApp = typeof endpoint === "string" && /^[\w.-]+\/[\w.-]+(\/[\w.\/-]+)?$/.test(endpoint) ? endpoint.split("/").slice(0, 2).join("/") : null;
  const safeStatusUrl = isSafeUrl(status_url)
    ? status_url
    : (falApp ? `https://queue.fal.run/${falApp}/requests/${request_id}/status` : null);
  const safeResultUrl = isSafeUrl(response_url)
    ? response_url
    : (falApp ? `https://queue.fal.run/${falApp}/requests/${request_id}` : null);

  if (!safeStatusUrl) return res.status(400).json({ error: "Invalid status URL" });

  const headers = { Authorization: `Key ${FAL_KEY}` };

  try {
    const statusRes = await fetch(safeStatusUrl, { method: "GET", headers });
    
    // If status endpoint itself returns error — check if it's a 422 (content error)
    if (!statusRes.ok) {
      if (statusRes.status === 422 || statusRes.status === 400) {
        const errBody = await statusRes.json().catch(() => ({}));
        const errMsg = humanizeError(extractErrorMessage(errBody));
        console.error(`Status check error ${statusRes.status}: ${errMsg}`);
        if (SERVICE_KEY) await refundCredits(userId, endpoint, request_id, SERVICE_KEY, typeof errMsg !== "undefined" ? errMsg : "");
        return res.status(200).json({ status: "FAILED", error: errMsg });
      }
      return pendingReply("IN_PROGRESS");
    }

    const statusData = await statusRes.json();
    const falStatus = (statusData.status || "").toUpperCase();

    if (falStatus === "COMPLETED") {
      if (!safeResultUrl) return res.status(400).json({ error: "Invalid result URL" });

      const resultRes = await fetch(safeResultUrl, { method: "GET", headers });
      
      // If result endpoint returns 422 — content was blocked
      if (!resultRes.ok) {
        if (resultRes.status === 422 || resultRes.status === 400) {
          const errBody = await resultRes.json().catch(() => ({}));
          const errMsg = humanizeError(extractErrorMessage(errBody));
          console.error(`Result fetch error ${resultRes.status}: ${errMsg}`);
          if (SERVICE_KEY) await refundCredits(userId, endpoint, request_id, SERVICE_KEY, typeof errMsg !== "undefined" ? errMsg : "");
          return res.status(200).json({ status: "FAILED", error: errMsg });
        }
        return pendingReply("IN_PROGRESS"); // result not readable yet → retry, never a silent dead end
      }

      const result = await resultRes.json();

      // Check if result itself contains an error (e.g. sensitive content, 422)
      if (result?.detail || result?.error || (result?.status === "FAILED")) {
        const errMsg = humanizeError(extractErrorMessage(result));
        console.error(`Generation error in result: ${errMsg}`);
        if (SERVICE_KEY) await refundCredits(userId, endpoint, request_id, SERVICE_KEY, typeof errMsg !== "undefined" ? errMsg : "");
        return res.status(200).json({ status: "FAILED", error: errMsg });
      }

      const url = type === "image" ? extractImageUrl(result) : extractVideoUrl(result);
      console.log(`Status COMPLETED: endpoint=${endpoint} url=${url} type=${type}`);

      if (!url) {
        // No URL in result — treat as failure
        const errMsg = humanizeError(extractErrorMessage(result)) || "No output URL in result";
        if (SERVICE_KEY) await refundCredits(userId, endpoint, request_id, SERVICE_KEY, typeof errMsg !== "undefined" ? errMsg : "");
        return res.status(200).json({ status: "FAILED", error: errMsg });
      }

      // Update DB with completed URL
      if (SERVICE_KEY) {
        try {
          const searchKey = encodeURIComponent(request_id + "|" + endpoint);
          const findRes = await fetch(
            `${SB_URL}/rest/v1/generations?result_url=eq.${searchKey}&select=id&limit=1`,
            { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } }
          );
          const found = await findRes.json();
          if (found?.[0]?.id) {
            await fetch(`${SB_URL}/rest/v1/generations?id=eq.${found[0].id}`, {
              method: "PATCH",
              headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json", Prefer: "return=representation" },
              body: JSON.stringify({ result_url: url, status: "completed" }),
            });
            // Seedance 2.5 Draft: keep the draft_id so the user can render it in 1080p (separate PATCH — column may not exist yet)
            if (result?.draft_id) {
              await fetch(`${SB_URL}/rest/v1/generations?id=eq.${found[0].id}`, {
                method: "PATCH",
                headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json", Prefer: "return=minimal" },
                body: JSON.stringify({ draft_id: result.draft_id }),
              }).catch(() => {});
            }
          }
        } catch (e) { console.error("DB update error:", e.message); }
      }

      return res.status(200).json({ status: "COMPLETED", url, type, draft_id: result?.draft_id || undefined });
    }

    if (falStatus === "FAILED") {
      const errMsg = humanizeError(extractErrorMessage(statusData));
      console.error(`Generation FAILED: ${errMsg} endpoint=${endpoint}`);
      // Refund credits
      if (SERVICE_KEY) await refundCredits(userId, endpoint, request_id, SERVICE_KEY, typeof errMsg !== "undefined" ? errMsg : "");
      return res.status(200).json({ status: "FAILED", error: errMsg });
    }

    return pendingReply(statusData.status || "IN_PROGRESS", { position: statusData.queue_position });

  } catch (err) {
    console.error("Status error:", err.message);
    return pendingReply("IN_PROGRESS");
  }
}
