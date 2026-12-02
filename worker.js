import { handleSlotRoutes } from "./slots.js";

// Hard ceiling on how many chat connections this single shared room will
// ever hold at once, regardless of who they're from. This is the backstop
// against a flood taking the whole room down for every visitor.
const MAX_TOTAL_SESSIONS = 500;

// How many concurrent connections a single IP may hold open at once. This
// is separate from the per-message rate limit below — that only throttles
// how often an already-open connection can *send*, it does nothing to stop
// one IP from opening hundreds of connections and just holding them open.
const MAX_SESSIONS_PER_IP = 20;

export class ChatRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sessions = new Set();
    // Tracks how many open sessions belong to each IP, so we can enforce
    // MAX_SESSIONS_PER_IP without scanning this.sessions on every connect.
    this.sessionCountByIp = new Map();
    // Which IP each open session belongs to, so the broadcast loop can
    // release a dead session's slot even though it isn't the session whose
    // own close/error listener is currently running (see releaseSession).
    this.sessionIp = new Map();
    // In-memory per-IP cooldown for this room. This is separate from the
    // /api/comments throttle because someone can open a websocket connection
    // directly (skipping the REST endpoint and its client entirely) and
    // spam messages straight into this handler, which otherwise rebroadcasts
    // anything it receives with no limit at all.
    this.lastMessageAt = new Map();
  }

  async fetch(request) {
    const upgradeHeader = request.headers.get("Upgrade");

    if (upgradeHeader !== "websocket") {
      // Only the Worker can call this Durable Object stub directly.
      // Browsers can open /api/chat WebSockets but cannot invoke these internal routes.
      const path = new URL(request.url).pathname;
      if (request.method !== "POST" || (path !== "/clear" && path !== "/broadcast")) {
        return new Response("Expected websocket", { status: 400 });
      }

      let message;
      if (path === "/clear") {
        message = JSON.stringify({ type: "clear" });
      } else {
        let comment;
        try {
          comment = await request.json();
        } catch {
          return new Response("Invalid broadcast", { status: 400 });
        }
        if (!comment || typeof comment !== "object" ||
            typeof comment.username !== "string" || typeof comment.message !== "string" ||
            typeof comment.created_at !== "string" || typeof comment.color !== "string" ||
            !/^#[0-9a-fA-F]{6}$/.test(comment.color) ||
            comment.username.length > 20 || comment.message.length > 500 ||
            comment.created_at.length > 80) {
          return new Response("Invalid broadcast", { status: 400 });
        }
        // Do not accept a caller-supplied message type. Only this server can
        // generate control events like "clear".
        message = JSON.stringify({
          type: "message",
          username: comment.username,
          message: comment.message,
          color: comment.color,
          created_at: comment.created_at
        });
      }

      for (const session of this.sessions) {
        try {
          session.send(message);
        } catch {
          try { session.close(1011, "Connection lost"); } catch {}
        }
      }
      return new Response(null, { status: 204 });
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";

    // Reject outright, before ever accepting the socket, if either cap is
    // already at its limit. This is what actually stops a flood: a rejected
    // connection costs almost nothing, an accepted one that has to be torn
    // down later already did its damage.
    if (this.sessions.size >= MAX_TOTAL_SESSIONS) {
      console.log("Rejected connection from", ip, "- room is full");
      return new Response("Chat room is full, try again shortly", {
        status: 503
      });
    }

    const ipCount = this.sessionCountByIp.get(ip) || 0;

    if (ipCount >= MAX_SESSIONS_PER_IP) {
      console.log("Rejected connection from", ip, "- too many open connections from this IP");
      return new Response("Too many open connections from this address", {
        status: 429
      });
    }

    const pair = new WebSocketPair();

    const [client, server] = Object.values(pair);

    server.accept();

    this.sessions.add(server);
    this.sessionCountByIp.set(ip, ipCount + 1);
    this.sessionIp.set(server, ip);

    // "close" and "error" can both fire for the same socket in some cases,
    // and now the broadcast loop can also trigger a release for a socket
    // other than the one currently running this listener — so cleanup is
    // keyed off a "released" flag stored per-session rather than one shared
    // closure variable, and releaseSession takes whichever session it's
    // cleaning up instead of always assuming it's `server`.
    const releasedSessions = new WeakSet();

    const releaseSession = (session) => {
      if (releasedSessions.has(session)) {
        return;
      }
      releasedSessions.add(session);

      this.sessions.delete(session);

      const sessionIp = this.sessionIp.get(session);
      this.sessionIp.delete(session);

      const current = this.sessionCountByIp.get(sessionIp) || 0;
      if (current <= 1) {
        this.sessionCountByIp.delete(sessionIp);
      } else {
        this.sessionCountByIp.set(sessionIp, current - 1);
      }
    };

    server.addEventListener("error", (event) => {
  console.log("WebSocket error:", event);
  releaseSession(server);
});

    server.addEventListener("close", () => {
  releaseSession(server);
});

    // Public sockets are receive-only. All messages must pass the REST API's
    // ban check, rate limit, validation and database insert before broadcast.
    server.addEventListener("message", () => {
      server.close(1008, "Send messages through the chat API");
    });

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }
}










function slugify(title) {

  return String(title || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    || "article";

}

async function generateUniqueSlugInTable(env, table, title, excludeId) {

  const base = slugify(title);

  let slug = base;
  let counter = 2;

  while (true) {

    let query = `SELECT id FROM ${table} WHERE slug = ?`;
    const bindings = [slug];

    if (excludeId) {
      query += " AND id != ?";
      bindings.push(excludeId);
    }

    const existing = await env.DB.prepare(query).bind(...bindings).first();

    if (!existing) {
      break;
    }

    slug = `${base}-${counter}`;
    counter++;

  }

  return slug;

}

async function generateUniqueSlug(env, title, excludeId) {
  return generateUniqueSlugInTable(env, "articles", title, excludeId);
}

async function generateUniqueStreamerSlug(env, name, excludeId) {
  return generateUniqueSlugInTable(env, "streamers", name, excludeId);
}

function escapeHtml(str) {

  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

}

// Comment/chat color gets dropped straight into a style="color:..." attribute
// on the client, so it has to be a real hex color and nothing else — a client
// can send any string here by POSTing to the API directly instead of going
// through the UI's color picker, so this can't just be trusted.
function sanitizeColor(color) {

  return /^#[0-9a-fA-F]{6}$/.test(color) ? color : "#8B5A2B";

}

// Spotify track IDs are always 22 base62 characters. Accepts whatever an
// admin might realistically paste — the bare ID, a full share link (with
// or without the ?si=... tracking param), or a spotify:track:... URI — and
// pulls just the ID out of it. Returns null for anything that doesn't
// contain a real-looking one, so garbage never reaches the database and
// this can't become an injection point later just because someone pastes
// something unexpected here.
function extractSpotifyTrackId(input) {

  const value = String(input || "").trim();

  const urlMatch = value.match(/track[/:]([A-Za-z0-9]{22})/);

  if (urlMatch) {
    return urlMatch[1];
  }

  return /^[A-Za-z0-9]{22}$/.test(value) ? value : null;

}

// Accepts whatever an admin might realistically paste for a reel — the
// normal instagram.com/reel/... link, one with a tracking query string
// still attached, an instagram.com/reels/... link, or a share link missing
// "www." — and, if it's genuinely a real Instagram reel/post permalink,
// returns a clean, canonical https://www.instagram.com/reel/<code>/ URL.
// Returns null for anything else (a random URL, plain text, a javascript:
// URI, etc.), so garbage — or something crafted to break out of the embed
// markup — never reaches the database and this can't become an injection
// point later just because someone pastes something unexpected here.
function extractInstagramReelUrl(input) {

  const value = String(input || "").trim();

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== "instagram.com" && host !== "www.instagram.com") {
    return null;
  }

  const match = parsed.pathname.match(/^\/(?:reel|reels|p)\/([A-Za-z0-9_-]+)\/?$/);
  if (!match) {
    return null;
  }

  return `https://www.instagram.com/reel/${match[1]}/`;

}

// Optional field on Creator of the Week: a link to the creator's own
// Instagram profile, so their name in that box can point somewhere. Same
// reasoning as extractInstagramReelUrl above — only a genuine
// instagram.com/<username>/ profile URL is accepted, reserved path
// segments that aren't usernames (reel/reels/p/explore) are rejected so
// this can't be pointed at something other than an actual profile, and
// anything else (including empty input, since this field is optional)
// returns null rather than storing garbage.
function extractInstagramProfileUrl(input) {

  const value = String(input || "").trim();
  if (!value) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== "instagram.com" && host !== "www.instagram.com") {
    return null;
  }

  const match = parsed.pathname.match(/^\/([A-Za-z0-9_.]{1,30})\/?$/);
  if (!match) {
    return null;
  }

  const reserved = ["reel", "reels", "p", "explore", "stories", "accounts"];
  if (reserved.includes(match[1].toLowerCase())) {
    return null;
  }

  return `https://www.instagram.com/${match[1]}/`;

}

// =====================================================================
// CLOUDFLARE ACCESS VERIFICATION (admin routes)
// =====================================================================
//
// Access already stops anyone without credentials from loading the admin
// panel. This adds the same check at the API layer, so a request that
// never went through Access — a direct curl/fetch to one of these URLs,
// or a future admin route someone forgets to add to the Access policy —
// still can't get through. It works entirely off the sign-in you already
// do: once you're authenticated, Cloudflare stamps every request your
// browser makes to a Access-protected path with a signed token in the
// Cf-Access-Jwt-Assertion header, automatically, with zero change needed
// in admin.js. This just verifies that token is real before letting a
// request reach the database.
//
// Requires two Variables set in the Cloudflare dashboard for this Worker
// (Workers & Pages > cowtube > Settings > Variables and Secrets):
//   ACCESS_TEAM_DOMAIN   e.g. "yourteam.cloudflareaccess.com"
//   ACCESS_AUD           the Application Audience (AUD) tag, found on the
//                         Access application's Overview tab in Zero Trust
//
// Also requires the Access application (in Zero Trust > Access > Applications)
// to actually cover the admin API paths below, not just admin.html — see
// the deploy notes for the exact path list.

function base64UrlDecodeToBytes(str) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function base64UrlDecodeToString(str) {
  return new TextDecoder().decode(base64UrlDecodeToBytes(str));
}

// Cached in memory for the life of this Worker instance so a burst of
// admin requests doesn't refetch Cloudflare's public keys every time —
// refreshed at most once every 10 minutes.
let cachedAccessJwks = null;
let cachedAccessJwksAt = 0;

async function getAccessJwks(teamDomain) {

  if (cachedAccessJwks && Date.now() - cachedAccessJwksAt < 10 * 60 * 1000) {
    return cachedAccessJwks;
  }

  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);

  if (!res.ok) {
    throw new Error(`Failed to fetch Access certs: ${res.status}`);
  }

  cachedAccessJwks = await res.json();
  cachedAccessJwksAt = Date.now();

  return cachedAccessJwks;

}

// Verifies a Cf-Access-Jwt-Assertion token: real signature from your
// Access team, not expired, right issuer, right audience. Throws on any
// failure — callers treat "threw" the same as "not authorized".
async function verifyAccessJwt(token, env) {

  const parts = token.split(".");

  if (parts.length !== 3) {
    throw new Error("Malformed token");
  }

  const [headerB64, payloadB64, signatureB64] = parts;

  const header = JSON.parse(base64UrlDecodeToString(headerB64));
  const payload = JSON.parse(base64UrlDecodeToString(payloadB64));

  const jwks = await getAccessJwks(env.ACCESS_TEAM_DOMAIN);
  const jwk = jwks.keys.find((k) => k.kid === header.kid);

  if (!jwk) {
    throw new Error("No matching Access signing key for this token");
  }

  const cryptoKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );

  const signedData = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = base64UrlDecodeToBytes(signatureB64);

  const validSignature = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    signature,
    signedData
  );

  if (!validSignature) {
    throw new Error("Bad Access token signature");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);

  if (payload.exp && nowSeconds >= payload.exp) {
    throw new Error("Access token expired");
  }

  if (payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) {
    throw new Error("Access token has the wrong issuer");
  }

  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];

  if (!audiences.includes(env.ACCESS_AUD)) {
    throw new Error("Access token has the wrong audience");
  }

  return payload;

}

// Call this at the top of every admin-only route. Returns a Response to
// send straight back (request rejected) or null (request is genuinely
// from an Access-authenticated session, safe to continue).
async function requireAdmin(request, env) {

  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    console.log("ACCESS_TEAM_DOMAIN/ACCESS_AUD not configured — blocking admin request until set up");
    return Response.json({ error: "admin_not_configured" }, { status: 500 });
  }

  let token = request.headers.get("Cf-Access-Jwt-Assertion");

  if (!token) {
    // Fallback: check if the browser sent the Cloudflare Access cookie directly
    const cookieHeader = request.headers.get("Cookie") || "";
    const match = cookieHeader.match(/CF_Authorization=([^;]+)/);
    if (match) {
      token = match[1];
    }
  }

  if (!token) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  try {

    await verifyAccessJwt(token, env);
    return null;

  } catch (err) {

    console.log("Access JWT rejected:", err.message);
    return Response.json({ error: "unauthorized" }, { status: 401 });

  }

}

// Simple per-IP cooldown so one visitor can't flood chat/comments faster
// than a person realistically types. Stores one row per (ip, action) pair
// with the timestamp of their last accepted post; a new post from the same
// IP within the cooldown window gets rejected instead of inserted.
// `action` keeps chat, article comments, etc. on separate cooldowns so
// posting in one doesn't eat into the other's allowance.
async function isRateLimited(env, ip, action, cooldownSeconds) {

  const now = Date.now();

  const existing = await env.DB
    .prepare(
      "SELECT last_posted_at FROM rate_limits WHERE ip_address = ? AND action = ?"
    )
    .bind(ip, action)
    .first();

  if (existing && now - existing.last_posted_at < cooldownSeconds * 1000) {
    return true;
  }

  await env.DB
    .prepare(
      `
      INSERT INTO rate_limits (ip_address, action, last_posted_at)
      VALUES (?, ?, ?)
      ON CONFLICT (ip_address, action) DO UPDATE SET last_posted_at = excluded.last_posted_at
      `
    )
    .bind(ip, action, now)
    .run();

  return false;

}

// Splits an array into chunks of at most `size` — used below because
// videos.list accepts at most 50 comma-separated IDs per call. With 50 or
// fewer YouTube streamers this is just one chunk (one call); past that it's
// still far fewer calls than one-per-channel.
function chunkArray(arr, size) {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

// Stable, balanced round-robin shards. Each invocation makes at most 30
// channel calls plus one batched video lookup or one Kick token request.
// Two shards cover up to 60 channels per platform; larger rosters rotate
// through additional shards rather than exceeding the free-tier budget.
function selectLiveCheckShard(rows, scheduledTime, intervalMinutes) {
  const shardCount = Math.max(2, Math.ceil(rows.length / 30));
  const slot = Math.floor(scheduledTime / (intervalMinutes * 60_000));
  const shardIndex = slot % shardCount;
  return { rows: rows.filter((_, index) => index % shardCount === shardIndex), shardIndex, shardCount };
}

// Finds each channel's most recently uploaded video via the "uploads
// playlist" trick (a channel's uploads playlist ID is always its channel ID
// with the leading "UC" swapped for "UU"), so no extra channels.list call
// is needed to look that playlist ID up. This step costs 1 quota unit PER
// CHANNEL and can't be batched — YouTube's playlistItems.list only accepts
// a single playlist ID per request, unlike videos.list below. Returns a
// Map of channelId -> videoId (or null if the channel has no videos, isn't
// a standard "UC..." ID, or the call failed).
async function fetchLatestVideoIds(channelIds, env) {

  const result = new Map();

  for (const channelId of channelIds) {

    if (!channelId.startsWith("UC")) {
      // Not a standard channel ID — can't derive the uploads playlist ID this way.
      console.log(`YouTube check skipped for ${channelId}: not a UC... channel ID`);
      result.set(channelId, null);
      continue;
    }

    const uploadsPlaylistId = "UU" + channelId.slice(2);

    // Manual redirects are supported by our Worker compatibility date and
    // prevent extra requests; non-2xx responses are handled as failures.

    try {

      const playlistRes = await fetch(
        `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=1&playlistId=${encodeURIComponent(uploadsPlaylistId)}&key=${env.YOUTUBE_API_KEY}`,
        { redirect: "manual" }
      );

      const playlistData = await playlistRes.json();

      if (!playlistRes.ok) {
        console.log(`YouTube playlistItems failed for ${channelId}: status=${playlistRes.status} error=${JSON.stringify(playlistData.error)}`);
        result.set(channelId, null);
        continue;
      }

      result.set(channelId, playlistData.items?.[0]?.snippet?.resourceId?.videoId || null);

    } catch (err) {

      console.log("YouTube playlistItems failed for", channelId, err.message);
      result.set(channelId, null);

    }

  }

  return result;

}

// THE BATCHING: videos.list accepts up to 50 comma-separated video IDs for
// a flat 1 quota unit total — not 1 unit per ID — so every video gathered
// above goes through here in as few calls as possible (just one, for up to
// 50 YouTube streamers) instead of the old one-call-per-channel approach.
// Returns a Map of videoId -> snippet (liveBroadcastContent, publishedAt).
async function fetchVideoSnippets(videoIds, env) {

  const result = new Map();

  for (const chunk of chunkArray(videoIds, 50)) {

    try {

      const videoRes = await fetch(
        `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${chunk.map(encodeURIComponent).join(",")}&key=${env.YOUTUBE_API_KEY}`,
        { redirect: "manual" }
      );

      const videoData = await videoRes.json();

      if (!videoRes.ok) {
        console.log(`YouTube videos.list failed for a batch of ${chunk.length}: status=${videoRes.status} error=${JSON.stringify(videoData.error)}`);
        continue;
      }

      for (const item of videoData.items || []) {
        result.set(item.id, item.snippet);
      }

    } catch (err) {

      console.log(`YouTube videos.list failed for a batch of ${chunk.length}:`, err.message);

    }

  }

  return result;

}

// Rotates over a bounded shard of streamers with a YouTube channel ID and refreshes
// their cached live status AND latest-video info in D1. Called on a
// schedule (see wrangler.toml).
//
// Each run costs at most 30 playlist lookups and one batched videos.list.
// With two shards, every channel is checked every 30 minutes (48 times/day),
// preserving YouTube's daily quota and Cloudflare's per-invocation budget.
async function updateYoutubeLiveStatuses(env, scheduledTime) {

  if (!env.YOUTUBE_API_KEY) {
    console.log("YOUTUBE_API_KEY not set — skipping YouTube check");
    return;
  }

  const { results: allStreamers } = await env.DB
    .prepare(
      `
      SELECT id, embed_channel_id, youtube_live_video_id, latest_video_id, youtube_live_dismissed_video_id
      FROM streamers
      WHERE embed_channel_id IS NOT NULL
      AND TRIM(embed_channel_id) != ''
      ORDER BY id
      `
    )
    .all();

  const { rows: results, shardIndex, shardCount } = selectLiveCheckShard(allStreamers, scheduledTime, 15);
  console.log(`YouTube live-check shard ${shardIndex + 1}/${shardCount}: ${results.length}/${allStreamers.length} channels, at most ${results.length + 1} external requests`);
  if (shardCount > 2) console.warn("YouTube roster exceeds 60 channels; full rotation now exceeds 30 minutes");
  if (results.length === 0) {
    return;
  }

  const latestVideoIdByChannel = await fetchLatestVideoIds(
    results.map((streamer) => streamer.embed_channel_id),
    env
  );

  const videoIdsToCheck = Array.from(new Set(
    Array.from(latestVideoIdByChannel.values()).filter(Boolean)
  ));

  const snippetByVideoId = await fetchVideoSnippets(videoIdsToCheck, env);

  for (const streamer of results) {

    const latestVideoId = latestVideoIdByChannel.get(streamer.embed_channel_id);

    if (!latestVideoId) {
      // API call failed, channel has no videos, or an unusable channel ID —
      // leave whatever's already stored alone rather than clobbering it.
      continue;
    }

    const snippet = snippetByVideoId.get(latestVideoId);

    if (!snippet) {
      // Was in the batch request but didn't come back (e.g. that one video
      // got deleted/privated between the two calls) — same as above, leave
      // the stored value alone rather than guessing.
      continue;
    }

    // liveBroadcastContent is "live", "upcoming", or "none" — straight from
    // YouTube, not inferred.
    const liveBroadcastContent = snippet.liveBroadcastContent;
    let liveVideoId = liveBroadcastContent === "live" ? latestVideoId : null;

    // The admin's "Clear Live Badge" button records which video it dismissed.
    // YouTube can keep reporting an abruptly-ended stream as "live" for hours,
    // so while the latest video is still that exact dismissed one, treat it as
    // not live. A new stream is a new video ID, so it's never suppressed.
    if (liveVideoId && liveVideoId === streamer.youtube_live_dismissed_video_id) {
      liveVideoId = null;
    }

    const publishedAt = snippet.publishedAt || null;

    console.log(`YouTube check for ${streamer.embed_channel_id}: videoId=${latestVideoId} liveBroadcastContent=${liveBroadcastContent}`);

    const liveChanged = (liveVideoId || null) !== (streamer.youtube_live_video_id || null);
    const newVideoChanged = (latestVideoId || null) !== (streamer.latest_video_id || null);

    // Skip the write entirely if nothing changed since last check — this
    // only affects D1 write cost, not API quota, but no reason to write
    // rows that haven't changed either.
    if (!liveChanged && !newVideoChanged) {
      continue;
    }

    const now = new Date().toISOString();

    try {
      await env.DB
        .prepare(
          `
          UPDATE streamers
          SET youtube_live_video_id = ?,
              youtube_checked_at = ?,
              last_live_at = CASE WHEN ? IS NOT NULL THEN ? ELSE last_live_at END,
              latest_video_id = ?,
              latest_video_published_at = ?
          WHERE id = ?
          `
        )
        .bind(
          liveVideoId,
          now,
          liveVideoId, now,
          latestVideoId,
          publishedAt,
          streamer.id
        )
        .run();
    } catch (err) {
      console.log("YouTube status write failed for", streamer.id, err.message);
    }

  }

}

// Gets a short-lived app access token from Kick using the client_credentials
// grant. Only needs the client ID/secret (stored as Cloudflare secrets) — no
// user login involved, since we're only reading public channel data.
async function getKickAppToken(env) {

  try {

    const res = await fetch("https://id.kick.com/oauth/token", {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: env.KICK_CLIENT_ID,
        client_secret: env.KICK_CLIENT_SECRET
      })
    });

    if (!res.ok) {
      console.log("Kick token request failed:", res.status);
      return null;
    }

    const data = await res.json();

    return data.access_token || null;

  } catch (err) {

    console.log("Kick token request error:", err.message);
    return null;

  }

}

// Checks whether a single Kick channel is currently live via Kick's official API.
async function checkKickLive(slug, token) {

  try {

    const res = await fetch(
      `https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(slug)}`,
      {
        redirect: "manual",
        headers: {
          "Authorization": `Bearer ${token}`
        }
      }
    );

    if (!res.ok) {
      console.log("Kick live check failed for", slug, "status", res.status);
      return null;
    }

    const data = await res.json();

    const channel = data.data && data.data[0];

    if (!channel) {
      console.log("Kick live check returned no channel for", slug);
      return null;
    }

    return Boolean(channel.stream && channel.stream.is_live);

  } catch (err) {

    console.log("Kick live check failed for", slug, err.message);
    return null;

  }

}

// Checks a Kick-primary streamer or any streamer with a configured Kick channel.
// The primary platform does not determine whether a secondary channel is checked.
async function updateKickLiveStatuses(env, scheduledTime) {

  const { results: allStreamers } = await env.DB
    .prepare(
      `
      SELECT id, platform, channel, kick_channel, kick_is_live, kick_live_dismissed FROM streamers
      WHERE (kick_channel IS NOT NULL AND TRIM(kick_channel) != '')
         OR platform LIKE '%kick%'
      ORDER BY id
      `
    )
    .all();

  const { rows: results, shardIndex, shardCount } = selectLiveCheckShard(allStreamers, scheduledTime, 7.5);
  console.log(`Kick live-check shard ${shardIndex + 1}/${shardCount}: ${results.length}/${allStreamers.length} channels, at most ${results.length + 1} external requests`);
  if (shardCount > 2) console.warn("Kick roster exceeds 60 channels; full rotation now exceeds 15 minutes");
  if (results.length === 0) {
    return;
  }

  const token = await getKickAppToken(env);

  if (!token) {
    // Couldn't get a token this run — skip rather than wrongly marking
    // everyone offline. We'll try again on the next cron cycle.
    return;
  }

  for (const streamer of results) {

    // A secondary Kick account must be explicitly configured. The primary
    // channel fallback is retained only for Kick-primary streamers.
    const slugRaw = streamer.kick_channel ||
      (String(streamer.platform || "").toLowerCase().includes("kick") ? streamer.channel : "") || "";
    const slug = slugRaw.startsWith("@") ? slugRaw.slice(1) : slugRaw;

    if (!slug) {
      continue;
    }

    const apiLive = await checkKickLive(slug, token);
    if (apiLive === null) continue; // Unknown is not offline; preserve status and dismissal.

    // The admin's "Clear Live Badge" button sets kick_live_dismissed. While
    // Kick's API still says live, keep the badge off; once Kick reports
    // offline, drop the dismissal so the streamer's next stream shows normally.
    const dismissed = Number(streamer.kick_live_dismissed) === 1;
    let isLive = apiLive;
    let clearDismissal = false;

    if (dismissed) {
      if (apiLive) {
        isLive = false;
      } else {
        clearDismissal = true;
      }
    }

    // Same fix as the YouTube check: skip the write entirely when nothing
    // changed since last time, instead of writing a row every 15 minutes
    // for every Kick streamer regardless of whether their status moved.
    const wasLive = Boolean(streamer.kick_is_live);

    if (isLive === wasLive && !clearDismissal) {
      continue;
    }

    const now = new Date().toISOString();

    try {
      await env.DB
        .prepare(
          `
          UPDATE streamers
          SET kick_is_live = ?,
              kick_checked_at = ?,
              last_live_at = CASE WHEN ? THEN ? ELSE last_live_at END,
              kick_live_dismissed = ?
          WHERE id = ?
          `
        )
        .bind(
          isLive ? 1 : 0,
          now,
          isLive ? 1 : 0, now,
          clearDismissal ? 0 : (dismissed ? 1 : 0),
          streamer.id
        )
        .run();
    } catch (err) {
      console.log("Kick status write failed for", streamer.id, err.message);
    }

  }

}

// Instagram's live flag is set by hand, with no automated check to correct
// it — so unlike YouTube/Kick, nothing will ever turn it back off on its
// own. This clears it automatically after 6 hours, which covers every
// realistic Instagram Live length (most run under an hour; anyone doing
// genuinely long broadcasts is already on YouTube or Kick, which are
// checked for real). Prevents a forgotten toggle from showing LIVE for days.
// When it expires, "last live" is set to when the toggle was switched ON
// (not to now): a forgotten toggle shouldn't claim they were live moments
// ago, and most Instagram Lives are well under an hour.
async function expireStaleInstagramLive(env) {

  const cutoff = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();

  await env.DB
    .prepare(
      `
      UPDATE streamers
      SET last_live_at = COALESCE(instagram_live_set_at, last_live_at),
          instagram_is_live = 0
      WHERE instagram_is_live = 1
      AND instagram_live_set_at < ?
      `
    )
    .bind(cutoff)
    .run();

}

const CACHEABLE_GET_SECONDS = new Map([
  ["/api/streamers", 60],
  ["/api/stock-history", 300],
  ["/api/articles", 60],
  ["/api/status-bubbles", 60],
  ["/api/status-bubbles/history", 120],
  ["/api/instagram-feed", 120],
  ["/api/x-feed", 120]
]);

// Instagram strip (the horizontal scroller on the homepage sidebar). Posts
// are pushed in by the admin agent; nothing here talks to Instagram's API.
// Whether to keep our own copy of each image: Instagram's image links are
// signed and expire within days, so hotlinking them breaks. With this on,
// the worker downloads each new image once into R2 and serves that copy.
// Set to false to hotlink the original URLs instead (no copies stored).
const INSTAGRAM_CACHE_IMAGES = true;
// Only image links from these hosts are accepted (and fetched).
const INSTAGRAM_IMAGE_HOST_SUFFIXES = ["cdninstagram.com", "fbcdn.net", "instagram.com"];
const INSTAGRAM_MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const INSTAGRAM_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;  // rows + cached images older than this are deleted
const INSTAGRAM_MAX_ROWS = 300;
const INSTAGRAM_PUBLIC_LIMIT = 60;
const INSTAGRAM_MAX_CAPTION = 500;

function hostMatchesSuffix(hostname, suffixes) {
  return suffixes.some((suffix) => hostname === suffix || hostname.endsWith("." + suffix));
}

// Accepts epoch seconds, epoch milliseconds, or an ISO date string; returns
// epoch milliseconds, or null if it isn't a sensible time.
function parseInstagramPostedAt(value) {

  let ms = null;

  if (typeof value === "number" && Number.isFinite(value)) {
    ms = value < 1e12 ? value * 1000 : value;
  } else if (typeof value === "string" && value.trim() !== "") {
    ms = /^\d+$/.test(value.trim())
      ? (Number(value) < 1e12 ? Number(value) * 1000 : Number(value))
      : Date.parse(value);
  }

  if (ms === null || !Number.isFinite(ms)) return null;
  if (ms > Date.now() + 24 * 60 * 60 * 1000) return null;
  if (ms < Date.UTC(2010, 0, 1)) return null;

  return Math.round(ms);

}

// Downloads one Instagram image into R2 (our own copy). Returns the R2 key,
// or null if anything about it is off (the post is still saved, hotlinking
// its original URL until a later push manages to cache it).
async function cacheInstagramImage(env, postId, imageUrl) {

  try {

    const response = await fetch(imageUrl, {
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; CowTubeBot/1.0)" },
      signal: AbortSignal.timeout(8000)
    });

    if (response.status !== 200) return null;

    const contentType = (response.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    const extension = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[contentType];

    if (!extension) return null;

    const declared = Number(response.headers.get("Content-Length") || 0);
    if (declared > INSTAGRAM_MAX_IMAGE_BYTES) return null;

    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > INSTAGRAM_MAX_IMAGE_BYTES) return null;

    const key = `instagram/${postId}.${extension}`;

    await env.IMAGES.put(key, bytes, { httpMetadata: { contentType } });

    return key;

  } catch (err) {
    console.log("instagram image cache failed:", err.message);
    return null;
  }

}

// Deletes expired rows (and their cached images), and anything beyond the
// newest INSTAGRAM_MAX_ROWS. Runs after each new post, 50 rows at a time.
async function pruneInstagramPosts(env) {

  const { results } = await env.DB
    .prepare(
      `SELECT post_id, image_key FROM instagram_posts
       WHERE posted_at < ?
          OR id NOT IN (SELECT id FROM instagram_posts ORDER BY posted_at DESC LIMIT ?)
       LIMIT 50`
    )
    .bind(Date.now() - INSTAGRAM_RETENTION_MS, INSTAGRAM_MAX_ROWS)
    .all();

  for (const row of results) {

    if (row.image_key) {
      await env.IMAGES.delete(row.image_key);
    }

    await env.DB.prepare("DELETE FROM instagram_posts WHERE post_id = ?").bind(row.post_id).run();

  }

}

// Status bubbles: the little "what's happening on CowTube" feed shown in
// the left gutter. Posted by the admin agent, read by everyone.
const STATUS_BUBBLE_TYPES = ["stock", "streak", "video", "streamer", "milestone", "cow", "info"];
const STATUS_BUBBLE_PUBLIC_LIMIT = 20;                 // most the public GET returns
const STATUS_BUBBLE_KEEP = 200;                        // rows kept in the table
const STATUS_BUBBLE_MAX_AGE_MS = 48 * 60 * 60 * 1000;  // the live feed only shows the last 48h
const STATUS_BUBBLE_HISTORY_MS = 72 * 60 * 60 * 1000;  // the history page keeps 3 days; older rows are deleted
const STATUS_BUBBLE_HISTORY_LIMIT = 200;               // most the history GET returns
const STATUS_BUBBLE_DUPLICATE_WINDOW_MS = 6 * 60 * 60 * 1000;
const STATUS_BUBBLE_MAX_LENGTH = 240;

// X posts banner: recent posts from streamers' X accounts, pushed in by the
// admin agent (nothing here talks to X). Text only — each item links back to
// the original post.
const X_POST_PUBLIC_LIMIT = 40;                          // most the public GET returns
// No age-based expiry: posts stay until you DELETE them. Only this row cap
// applies, so the table can't grow forever (the oldest posts drop off first
// once there are more than this many).
const X_POST_MAX_ROWS = 150;
const X_POST_MAX_TEXT = 500;
const X_POST_HOSTS = ["x.com", "twitter.com"];

export default {

  // Runs on the cron schedule defined in wrangler.toml.
  async scheduled(event, env, ctx) {
    // Distinct cron events are distinct Worker invocations. waitUntil alone
    // does not provide a separate external-subrequest budget.
    switch (event.cron) {
      case "*/15 * * * *":
        ctx.waitUntil(updateYoutubeLiveStatuses(env, event.scheduledTime));
        ctx.waitUntil(expireStaleInstagramLive(env));
        break;
      case "2,9,17,24,32,39,47,54 * * * *":
        ctx.waitUntil(updateKickLiveStatuses(env, event.scheduledTime));
        break;
      default:
        console.warn("Unexpected live-check cron:", event.cron);
    }
  },

  // Public read-only endpoints that every homepage visit hits and that
  // change slowly. Their answers are kept in Cloudflare's edge cache for a
  // short time, so a burst of visitors (or bots) costs ONE D1 query per
  // window instead of one per request. D1's free tier counts every row a
  // query scans, and these queries scan whole tables (stock_history,
  // articles + their comment counts), so this is where the rows were going.
  // Values are seconds. Admin pages append ?fresh=1 to skip the cache.
  // (Edge caching only works on your custom domain, not *.workers.dev.)
  async fetch(request, env, ctx) {

    const url = new URL(request.url);

    const ttl = CACHEABLE_GET_SECONDS.get(url.pathname);

    if (request.method !== "GET" || !ttl || url.searchParams.has("fresh")) {
      return this.handleRequest(request, env);
    }

    const cache = caches.default;
    const cacheKey = new Request(url.origin + url.pathname, { method: "GET" });

    const hit = await cache.match(cacheKey);

    if (hit) {
      // Browsers shouldn't hold their own copy on top of this one.
      const fromCache = new Response(hit.body, hit);
      fromCache.headers.set("Cache-Control", "no-cache");
      return fromCache;
    }

    const response = await this.handleRequest(request, env);

    if (!response.ok) {
      return response;
    }

    const toStore = new Response(response.body, response);
    toStore.headers.set("Cache-Control", `public, max-age=${ttl}`);

    ctx.waitUntil(cache.put(cacheKey, toStore.clone()));

    toStore.headers.set("Cache-Control", "no-cache");
    return toStore;

  },

  async handleRequest(request, env) {

    const url = new URL(request.url);

    // CowTube Slots — everything under /api/slots/ lives in slots.js.
    // Placed first so nothing below can accidentally intercept it.
    if (url.pathname.startsWith("/api/slots/")) {
      const slotResponse = await handleSlotRoutes(request, env, url, { requireAdmin });
      if (slotResponse) return slotResponse;
    }

    if (url.pathname === "/api/chat") {

  const id = env.CHAT_ROOM.idFromName("main");

  const room = env.CHAT_ROOM.get(id);

  return room.fetch(request);

}

    // Admin "Clear Chat" — wipes the persisted history AND tells anyone
    // currently connected to clear their view live, so a spam flood
    // doesn't keep sitting there for late arrivals just because it's
    // already been dealt with for people already in the room.
    if (url.pathname === "/api/comments/clear" && request.method === "POST") {

      const authError = await requireAdmin(request, env);
      if (authError) return authError;

      await env.DB.prepare("DELETE FROM comments").run();

      const id = env.CHAT_ROOM.idFromName("main");
      const room = env.CHAT_ROOM.get(id);

      await room.fetch("https://internal/clear", { method: "POST" });

      return Response.json({ success: true });

    }

    // =====================
    // COMMENTS API
    // =====================

    if (url.pathname === "/api/comments") {

      // GET comments
      if (request.method === "GET") {

        const { results } = await env.DB
          .prepare(
            // Only the most recent 200 — this used to return the ENTIRE chat
            // history on every page load, so it got more expensive forever
            // until someone hit Clear Chat.
            "SELECT * FROM (SELECT * FROM comments ORDER BY id DESC LIMIT 200) ORDER BY id ASC"
          )
          .all();

        return Response.json(results);
      }


      // POST comment (blocked if the IP is banned — same list article
      // comments already check, so a ban actually stops someone site-wide
      // instead of just on articles)
      if (request.method === "POST") {

        const ip = request.headers.get("CF-Connecting-IP") || "unknown";

        const banned = await env.DB
          .prepare(
            "SELECT ip_address FROM banned_ips WHERE ip_address = ?"
          )
          .bind(ip)
          .first();

        if (banned) {

          return Response.json(
            { error: "banned" },
            { status: 403 }
          );

        }

        if (await isRateLimited(env, ip, "comment", 3)) {

          return Response.json(
            { error: "rate_limited" },
            { status: 429 }
          );

        }

        const data = await request.json();

        // The client trims to 500 chars / 20 chars, but that's only
        // enforced in the browser — anyone can POST directly to this
        // endpoint with whatever they want, so the same limits are
        // enforced again here before anything touches the database.
        const username = String(data.username || "").slice(0, 20);
        const message = String(data.message || "").trim().slice(0, 500);
        const color = sanitizeColor(data.color);
        const createdAt = String(data.created_at || "").slice(0, 80);

        if (!message) {
          return Response.json(
            { error: "message is required" },
            { status: 400 }
          );
        }

        await env.DB
          .prepare(
            `
            INSERT INTO comments
            (username, message, color, created_at)
            VALUES (?, ?, ?, ?)
            `
          )
          .bind(
            username,
            message,
            color,
            createdAt
          )
          .run();

        // Broadcast only messages that passed validation and were saved.
        // A temporary WebSocket failure must not turn a successful database
        // write into a failed POST (which could cause duplicate retries).
        try {
          const room = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("main"));
          const sent = await room.fetch("https://internal/broadcast", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username, message, color, created_at: createdAt })
          });
          if (!sent.ok) console.log("Chat broadcast rejected:", sent.status);
        } catch (err) {
          console.log("Chat broadcast failed:", err.message);
        }

        return Response.json({
          success: true
        });
      }
    }
    
    // =====================
    // INSTAGRAM STRIP
    // =====================
    // Public: GET /api/instagram-feed -> stored posts, newest first. The
    // page itself decides how many to show (age, per-streamer cap). Edge-
    // cached for 2 minutes. If we cached an image copy, image_url points at
    // it; otherwise it's the original Instagram link.
    if (url.pathname === "/api/instagram-feed" && request.method === "GET") {

      try {

        const { results } = await env.DB
          .prepare(
            `SELECT post_id, streamer_name, image_url, image_key, caption, permalink, posted_at
             FROM instagram_posts ORDER BY posted_at DESC LIMIT ?`
          )
          .bind(INSTAGRAM_PUBLIC_LIMIT)
          .all();

        return Response.json(results.map((row) => ({
          post_id: row.post_id,
          streamer_name: row.streamer_name,
          image_url: row.image_key ? `/api/images/${encodeURIComponent(row.image_key)}` : row.image_url,
          caption: row.caption,
          permalink: row.permalink,
          posted_at: row.posted_at
        })));

      } catch (err) {

        // Most likely the instagram_posts table hasn't been created yet.
        console.log("instagram-feed read failed:", err.message);
        return Response.json([]);

      }

    }

    // Admin/service-token only. POST {streamer_name, post_id, image_url,
    // caption, permalink, posted_at} adds a post, or — if that post_id is
    // already stored — just makes sure it has an image (no duplicate rows).
    // DELETE ?post_id=... removes one.
    if (url.pathname === "/api/admin/instagram-feed") {

      const authError = await requireAdmin(request, env);
      if (authError) return authError;

      if (request.method === "POST") {

        let data;

        try {
          data = await request.json();
        } catch (err) {
          return Response.json({ error: "invalid_json" }, { status: 400 });
        }

        data = data || {};

        const clean = (value, max) => typeof value === "string"
          ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
          : "";

        const streamerName = clean(data.streamer_name, 80);
        const postId = typeof data.post_id === "string" ? data.post_id.trim() : (typeof data.post_id === "number" ? String(data.post_id) : "");
        const caption = clean(data.caption, INSTAGRAM_MAX_CAPTION);

        if (!streamerName) {
          return Response.json({ error: "invalid_streamer_name" }, { status: 400 });
        }

        if (!/^[A-Za-z0-9_-]{1,64}$/.test(postId)) {
          return Response.json({ error: "invalid_post_id", detail: "Letters, numbers, _ and - only, up to 64 characters." }, { status: 400 });
        }

        let imageUrl = null;
        let permalink = null;

        try {
          const parsedImage = new URL(data.image_url);
          if (parsedImage.protocol === "https:" && hostMatchesSuffix(parsedImage.hostname, INSTAGRAM_IMAGE_HOST_SUFFIXES)) {
            imageUrl = parsedImage.href;
          }
        } catch (err) { /* handled below */ }

        try {
          const parsedLink = new URL(data.permalink);
          if (parsedLink.protocol === "https:" && hostMatchesSuffix(parsedLink.hostname, ["instagram.com"])) {
            permalink = parsedLink.href;
          }
        } catch (err) { /* handled below */ }

        if (!imageUrl) {
          return Response.json({ error: "invalid_image_url", detail: "Must be an https link on an Instagram/Facebook CDN host." }, { status: 400 });
        }

        if (!permalink) {
          return Response.json({ error: "invalid_permalink", detail: "Must be an https instagram.com link." }, { status: 400 });
        }

        const postedAt = parseInstagramPostedAt(data.posted_at);

        if (postedAt === null) {
          return Response.json({ error: "invalid_posted_at" }, { status: 400 });
        }

        const existing = await env.DB
          .prepare("SELECT image_key FROM instagram_posts WHERE post_id = ?")
          .bind(postId)
          .first();

        if (existing) {

          // Already stored. If we never managed to keep an image copy (or
          // caching is off), take this push's fresh link instead.
          let refreshed = false;

          if (!existing.image_key) {

            const key = INSTAGRAM_CACHE_IMAGES ? await cacheInstagramImage(env, postId, imageUrl) : null;

            await env.DB
              .prepare("UPDATE instagram_posts SET image_url = ?, image_key = ? WHERE post_id = ?")
              .bind(imageUrl, key, postId)
              .run();

            refreshed = true;

          }

          return Response.json({ success: true, duplicate: true, refreshed });

        }

        const imageKey = INSTAGRAM_CACHE_IMAGES ? await cacheInstagramImage(env, postId, imageUrl) : null;

        await env.DB
          .prepare(
            `INSERT INTO instagram_posts (post_id, streamer_name, image_url, image_key, caption, permalink, posted_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(postId, streamerName, imageUrl, imageKey, caption, permalink, postedAt, Date.now())
          .run();

        await pruneInstagramPosts(env);

        return Response.json({ success: true, cached_image: Boolean(imageKey) }, { status: 201 });

      }

      if (request.method === "DELETE") {

        const postId = url.searchParams.get("post_id") || "";

        if (!/^[A-Za-z0-9_-]{1,64}$/.test(postId)) {
          return Response.json({ error: "invalid_post_id" }, { status: 400 });
        }

        const row = await env.DB
          .prepare("SELECT image_key FROM instagram_posts WHERE post_id = ?")
          .bind(postId)
          .first();

        if (row && row.image_key) {
          await env.IMAGES.delete(row.image_key);
        }

        await env.DB.prepare("DELETE FROM instagram_posts WHERE post_id = ?").bind(postId).run();

        return Response.json({ success: true });

      }

      return Response.json({ error: "method_not_allowed" }, {
        status: 405,
        headers: { Allow: "POST, DELETE" }
      });

    }

    // =====================
    // X POSTS BANNER
    // =====================
    // Public: GET /api/x-feed -> stored posts, newest first. The page decides
    // how old is too old. Edge-cached 2 minutes. Empty list (not an error) if
    // the x_posts table hasn't been created yet.
    if (url.pathname === "/api/x-feed" && request.method === "GET") {

      try {

        const { results } = await env.DB
          .prepare(
            `SELECT post_id, streamer_name, text, permalink, posted_at
             FROM x_posts ORDER BY posted_at DESC LIMIT ?`
          )
          .bind(X_POST_PUBLIC_LIMIT)
          .all();

        return Response.json(results);

      } catch (err) {

        console.log("x-feed read failed:", err.message);
        return Response.json([]);

      }

    }

    // Admin/service-token only. POST {streamer_name, post_id, text,
    // permalink, posted_at} adds a post (a repeat post_id is ignored, so a
    // retried job can't create duplicates). DELETE ?post_id=... removes one.
    // This exact path needs to be inside the Cloudflare Access app.
    if (url.pathname === "/api/admin/x-posts") {

      const authError = await requireAdmin(request, env);
      if (authError) return authError;

      if (request.method === "POST") {

        let data;

        try {
          data = await request.json();
        } catch (err) {
          return Response.json({ error: "invalid_json" }, { status: 400 });
        }

        data = data || {};

        const clean = (value, max) => typeof value === "string"
          ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
          : "";

        const streamerName = clean(data.streamer_name, 80);
        const text = clean(data.text, X_POST_MAX_TEXT);
        const postId = typeof data.post_id === "string"
          ? data.post_id.trim()
          : (typeof data.post_id === "number" ? String(data.post_id) : "");

        if (!streamerName) {
          return Response.json({ error: "invalid_streamer_name" }, { status: 400 });
        }

        if (!text) {
          return Response.json({ error: "invalid_text" }, { status: 400 });
        }

        if (!/^[0-9]{1,25}$/.test(postId)) {
          return Response.json({ error: "invalid_post_id", detail: "The numeric post ID from the post's URL." }, { status: 400 });
        }

        let permalink = null;

        try {
          const parsedLink = new URL(data.permalink);
          if (parsedLink.protocol === "https:" && hostMatchesSuffix(parsedLink.hostname, X_POST_HOSTS)) {
            permalink = parsedLink.href;
          }
        } catch (err) { /* handled below */ }

        if (!permalink) {
          return Response.json({ error: "invalid_permalink", detail: "Must be an https x.com or twitter.com link." }, { status: 400 });
        }

        const postedAt = parseInstagramPostedAt(data.posted_at);

        if (postedAt === null) {
          return Response.json({ error: "invalid_posted_at" }, { status: 400 });
        }

        const existing = await env.DB
          .prepare("SELECT id FROM x_posts WHERE post_id = ?")
          .bind(postId)
          .first();

        if (existing) {
          return Response.json({ success: true, duplicate: true });
        }

        await env.DB
          .prepare(
            `INSERT INTO x_posts (post_id, streamer_name, text, permalink, posted_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .bind(postId, streamerName, text, permalink, postedAt, Date.now())
          .run();

        // Keep the table bounded: drop anything past the newest N. (No age
        // limit — a post only goes away when it's deleted or pushed out by
        // newer ones beyond the cap.)
        await env.DB
          .prepare(
            `DELETE FROM x_posts
             WHERE id NOT IN (SELECT id FROM x_posts ORDER BY posted_at DESC LIMIT ?)`
          )
          .bind(X_POST_MAX_ROWS)
          .run();

        return Response.json({ success: true }, { status: 201 });

      }

      if (request.method === "DELETE") {

        const postId = url.searchParams.get("post_id") || "";

        if (!/^[0-9]{1,25}$/.test(postId)) {
          return Response.json({ error: "invalid_post_id" }, { status: 400 });
        }

        await env.DB.prepare("DELETE FROM x_posts WHERE post_id = ?").bind(postId).run();

        return Response.json({ success: true });

      }

      return Response.json({ error: "method_not_allowed" }, {
        status: 405,
        headers: { Allow: "POST, DELETE" }
      });

    }

    // =====================
    // STATUS BUBBLES
    // =====================
    // Public: GET /api/status-bubbles -> up to the last 20 bubbles from the
    // past 48 hours, OLDEST FIRST (so the newest is last, chat-style).
    // The table is tiny (pruned to 30 rows on every write) and the response
    // is edge-cached for 60s, so this costs almost nothing in D1 reads.
    if (url.pathname === "/api/status-bubbles" && request.method === "GET") {

      try {

        const { results } = await env.DB
          .prepare(
            `SELECT id, type, message, created_at FROM (
               SELECT id, type, message, created_at FROM status_bubbles
               WHERE created_at >= ? ORDER BY id DESC LIMIT ?
             ) ORDER BY id ASC`
          )
          .bind(Date.now() - STATUS_BUBBLE_MAX_AGE_MS, STATUS_BUBBLE_PUBLIC_LIMIT)
          .all();

        return Response.json(results);

      } catch (err) {

        // Most likely the status_bubbles table hasn't been created yet.
        // Show an empty feed rather than breaking anything.
        console.log("status-bubbles read failed:", err.message);
        return Response.json([]);

      }

    }

    // Public: GET /api/status-bubbles/history -> everything from the past
    // 3 days (up to 200), NEWEST FIRST. Powers updates.html. Edge-cached 2
    // minutes and the table is tiny, so it costs almost nothing.
    if (url.pathname === "/api/status-bubbles/history" && request.method === "GET") {

      try {

        const { results } = await env.DB
          .prepare(
            `SELECT id, type, message, created_at FROM status_bubbles
             WHERE created_at >= ? ORDER BY id DESC LIMIT ?`
          )
          .bind(Date.now() - STATUS_BUBBLE_HISTORY_MS, STATUS_BUBBLE_HISTORY_LIMIT)
          .all();

        return Response.json(results);

      } catch (err) {

        console.log("status-bubbles history read failed:", err.message);
        return Response.json([]);

      }

    }

    // Admin/service-token only: POST {type, message} adds a bubble,
    // DELETE ?id=123 removes one. Same requireAdmin check as every other
    // admin path (this exact path needs to be inside the Access app).
    if (url.pathname === "/api/admin/status-bubbles") {

      const authError = await requireAdmin(request, env);
      if (authError) return authError;

      if (request.method === "POST") {

        let data;

        try {
          data = await request.json();
        } catch (err) {
          return Response.json({ error: "invalid_json" }, { status: 400 });
        }

        const type = data && typeof data.type === "string" ? data.type.trim().toLowerCase() : "";

        if (!STATUS_BUBBLE_TYPES.includes(type)) {
          return Response.json({
            error: "invalid_type",
            allowed: STATUS_BUBBLE_TYPES
          }, { status: 400 });
        }

        // Collapse control characters/newlines so a bubble is always one tidy line.
        const message = data && typeof data.message === "string"
          ? data.message.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
          : "";

        if (message.length === 0 || message.length > STATUS_BUBBLE_MAX_LENGTH) {
          return Response.json({
            error: "invalid_message",
            detail: `Message must be 1-${STATUS_BUBBLE_MAX_LENGTH} characters.`
          }, { status: 400 });
        }

        const now = Date.now();

        // A retried job shouldn't post the same bubble twice.
        const existing = await env.DB
          .prepare("SELECT id FROM status_bubbles WHERE type = ? AND message = ? AND created_at >= ? LIMIT 1")
          .bind(type, message, now - STATUS_BUBBLE_DUPLICATE_WINDOW_MS)
          .first();

        if (existing) {
          return Response.json({ success: true, duplicate: true, id: existing.id });
        }

        const result = await env.DB
          .prepare("INSERT INTO status_bubbles (type, message, created_at) VALUES (?, ?, ?)")
          .bind(type, message, now)
          .run();

        // Keep the table from ever growing: drop rows older than the 3-day
        // history window and anything beyond the newest 200.
        await env.DB
          .prepare(
            `DELETE FROM status_bubbles
             WHERE created_at < ?
                OR id NOT IN (SELECT id FROM status_bubbles ORDER BY id DESC LIMIT ?)`
          )
          .bind(now - STATUS_BUBBLE_HISTORY_MS, STATUS_BUBBLE_KEEP)
          .run();

        return Response.json({ success: true, id: result.meta.last_row_id }, { status: 201 });

      }

      if (request.method === "DELETE") {

        const id = Number(url.searchParams.get("id"));

        if (!Number.isInteger(id) || id <= 0) {
          return Response.json({ error: "invalid_id" }, { status: 400 });
        }

        await env.DB
          .prepare("DELETE FROM status_bubbles WHERE id = ?")
          .bind(id)
          .run();

        return Response.json({ success: true });

      }

      return Response.json({ error: "method_not_allowed" }, {
        status: 405,
        headers: { Allow: "POST, DELETE" }
      });

    }

    // =====================
    // ADMIN WRITE PATHS (alert / featured videos / cow of the week)
    // =====================
    // Why these exist: the public site reads /api/alert,
    // /api/featured-videos and /api/creator-of-the-week with plain
    // unauthenticated GETs, so those three paths can't sit inside the
    // Cloudflare Access app (Access 302s every unauthenticated request to
    // its login page, and the public sections render empty). The
    // beanoh-admin service token needs to WRITE to them, though, so the
    // writes get their own /api/admin/... paths — those are the only ones
    // that go in the Access app, and the public GETs stay out of it.
    //
    // How it works: rather than copy the existing handlers (the cow of the
    // week POST alone is ~70 lines of validation), an /api/admin/ request
    // is authenticated here first, restricted to POST/DELETE (so these
    // paths can never serve a read), then pointed at the existing handler
    // by rewriting url.pathname. The handler that runs is the exact same
    // code as before — same validation, same history-preserving behavior,
    // same requireAdmin check — so the two paths can't drift apart.
    // The original /api/... write routes are left in place and unchanged.
    //
    // DELETE of a single featured video takes its id as ?id=5 (or as a
    // trailing /5). The query-string form means the Access app only needs
    // the exact path /api/admin/featured-videos, no wildcard.
    const ADMIN_WRITE_ALIASES = new Map([
      ["/api/admin/alert", "/api/alert"],
      ["/api/admin/creator-of-the-week", "/api/creator-of-the-week"],
      ["/api/admin/featured-videos", "/api/featured-videos"],
      ["/api/admin/song-of-the-week", "/api/song-of-the-week"]
    ]);

    const isAdminFeaturedVideoById = url.pathname.startsWith("/api/admin/featured-videos/");

    if (ADMIN_WRITE_ALIASES.has(url.pathname) || isAdminFeaturedVideoById) {

      const authError = await requireAdmin(request, env);
      if (authError) return authError;

      if (request.method !== "POST" && request.method !== "DELETE") {
        return Response.json({ error: "method_not_allowed" }, {
          status: 405,
          headers: { Allow: "POST, DELETE" }
        });
      }

      // Beanoh can set a weekly song, but must not delete it. Preserve
      // the admin panel's existing direct POST/DELETE routes unchanged.
      if (url.pathname === "/api/admin/song-of-the-week" && request.method !== "POST") {
        return Response.json({ error: "method_not_allowed" }, {
          status: 405,
          headers: { Allow: "POST" }
        });
      }

      if (isAdminFeaturedVideoById || (url.pathname === "/api/admin/featured-videos" && request.method === "DELETE")) {

        if (request.method !== "DELETE") {
          return Response.json({ error: "method_not_allowed" }, {
            status: 405,
            headers: { Allow: "DELETE" }
          });
        }

        const videoId = isAdminFeaturedVideoById
          ? url.pathname.slice("/api/admin/featured-videos/".length)
          : (url.searchParams.get("id") || "");

        if (!/^\d+$/.test(videoId)) {
          return Response.json({
            error: "Need a numeric featured video id (…/featured-videos?id=5)."
          }, {
            status: 400
          });
        }

        url.pathname = "/api/featured-videos/" + videoId;

      } else {

        url.pathname = ADMIN_WRITE_ALIASES.get(url.pathname);

      }

    }

    // =====================
    // ALERT API
    // =====================

    if (url.pathname === "/api/alert") {

      // GET current alert
      if (request.method === "GET") {

        const { results } = await env.DB
          .prepare(
            "SELECT * FROM alerts ORDER BY id DESC LIMIT 1"
          )
          .all();

        if (results.length === 0) {
          return Response.json(null);
        }

        return Response.json(results[0]);

      }


      // POST new alert
      if (request.method === "POST") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        const data = await request.json();

        await env.DB
          .prepare(
            "INSERT INTO alerts (type, message) VALUES (?, ?)"
          )
          .bind(
            data.type,
            data.message
          )
          .run();


        return Response.json({
          success: true
        });

      }


      // DELETE alert
      if (request.method === "DELETE") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        await env.DB
          .prepare(
            "DELETE FROM alerts"
          )
          .run();


        return Response.json({
          success: true
        });

      }

    }


    // =====================
    // SONG OF THE WEEK API
    // =====================

    if (url.pathname === "/api/song-of-the-week") {

      // GET current pick
      if (request.method === "GET") {

        const { results } = await env.DB
          .prepare(
            "SELECT * FROM song_of_the_week ORDER BY id DESC LIMIT 1"
          )
          .all();

        if (results.length === 0) {
          return Response.json(null);
        }

        return Response.json(results[0]);

      }


      // POST new pick
      if (request.method === "POST") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        const data = await request.json();

        const trackId = extractSpotifyTrackId(data?.track_id ?? data?.trackId);

        if (!trackId) {
          return Response.json({
            error: "Couldn't find a valid Spotify track ID in that — paste the track's share link or just its ID."
          }, {
            status: 400
          });
        }

        const result = await env.DB
          .prepare(
            "INSERT INTO song_of_the_week (track_id) VALUES (?)"
          )
          .bind(trackId)
          .run();

        return Response.json({
          success: true,
          id: result.meta.last_row_id,
          track_id: trackId,
          trackId: trackId
        });

      }


      // DELETE current pick
      if (request.method === "DELETE") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        await env.DB
          .prepare(
            "DELETE FROM song_of_the_week"
          )
          .run();


        return Response.json({
          success: true
        });

      }

    }


    // =========================
    // CREATOR OF THE WEEK API
    // =========================

    // History note: every pick ever set stays in this table forever — POST
    // only ever INSERTs a new row, it never overwrites or removes old ones.
    // is_current marks which single row (if any) is the one currently
    // shown on the homepage; "current" is just a flag, not a separate
    // table, so /history and /leaderboard below can draw on the exact same
    // data as the homepage without needing to be kept in sync with it.

    if (url.pathname === "/api/creator-of-the-week") {

      // GET current pick
      if (request.method === "GET") {

        const { results } = await env.DB
          .prepare(
            "SELECT * FROM creator_of_the_week WHERE is_current = 1 ORDER BY id DESC LIMIT 1"
          )
          .all();

        if (results.length === 0) {
          return Response.json(null);
        }

        return Response.json(results[0]);

      }


      // POST new pick (or swap in a new video for the same creator —
      // this is meant to be updated as often as the admin likes, not
      // locked to once a week). The old current row isn't deleted, just
      // unmarked, so it still shows up in history/leaderboard afterward.
      if (request.method === "POST") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        const data = await request.json();

        const creatorName = String(data.creatorName || "").trim();

        if (!creatorName) {
          return Response.json({
            error: "Enter a creator name."
          }, {
            status: 400
          });
        }

        const reelUrl = extractInstagramReelUrl(data.reelUrl);

        if (!reelUrl) {
          return Response.json({
            error: "Couldn't find a valid Instagram reel link in that — paste the reel's share link (instagram.com/reel/...)."
          }, {
            status: 400
          });
        }

        // Optional — if something was entered but it isn't a real
        // instagram.com/<username>/ profile link, reject rather than
        // silently dropping it, so a typo doesn't just vanish.
        let profileUrl = null;
        if (String(data.profileUrl || "").trim()) {
          profileUrl = extractInstagramProfileUrl(data.profileUrl);
          if (!profileUrl) {
            return Response.json({
              error: "That profile link doesn't look like a real Instagram profile (instagram.com/username/) — leave it blank if you'd rather skip it."
            }, {
              status: 400
            });
          }
        }

        // Batched so this can't ever land on two "current" rows at once
        // (e.g. two admin tabs saving around the same moment) — both
        // statements commit together or not at all.
        await env.DB.batch([

          env.DB.prepare(
            "UPDATE creator_of_the_week SET is_current = 0 WHERE is_current = 1"
          ),

          env.DB.prepare(
            "INSERT INTO creator_of_the_week (creator_name, profile_url, reel_url, featured_at, is_current) VALUES (?, ?, ?, ?, 1)"
          ).bind(
            creatorName,
            profileUrl,
            reelUrl,
            Date.now()
          )

        ]);


        return Response.json({
          success: true,
          creatorName: creatorName,
          profileUrl: profileUrl,
          reelUrl: reelUrl
        });

      }


      // DELETE — clears the CURRENT pick only (so the homepage box goes
      // back to hidden). History is never erased this way; past picks
      // stay exactly as they were, just with nothing currently flagged.
      if (request.method === "DELETE") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        await env.DB
          .prepare(
            "UPDATE creator_of_the_week SET is_current = 0 WHERE is_current = 1"
          )
          .run();


        return Response.json({
          success: true
        });

      }

    }


    // Full chronological history — every pick ever set, most recent
    // first. Public: this is meant for visitors to browse, same as the
    // Streamer Stock history page.
    if (url.pathname === "/api/creator-of-the-week/history" && request.method === "GET") {

      const { results } = await env.DB
        .prepare(
          "SELECT * FROM creator_of_the_week ORDER BY featured_at DESC, id DESC"
        )
        .all();

      return Response.json(results);

    }


    // Leaderboard — how many times each name has been featured, most
    // featured first. Grouped on the exact name text as the admin typed
    // it each time, so using the same spelling/capitalization for a
    // repeat creator matters for this to count them correctly.
    if (url.pathname === "/api/creator-of-the-week/leaderboard" && request.method === "GET") {

      const { results } = await env.DB
        .prepare(`
          SELECT
            creator_name,
            profile_url,
            COUNT(*) as times_featured,
            MAX(featured_at) as last_featured
          FROM creator_of_the_week
          GROUP BY creator_name
          ORDER BY times_featured DESC, last_featured DESC
        `)
        .all();

      return Response.json(results);

    }


    // =====================
    // FEATURED VIDEOS API
    // =====================

    if (url.pathname === "/api/featured-videos") {

      // GET all featured videos
      if (request.method === "GET") {

        const { results } = await env.DB
          .prepare(
            "SELECT * FROM featured_videos ORDER BY id DESC"
          )
          .all();

        return Response.json(results);

      }


      // POST new featured video
      if (request.method === "POST") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        const data = await request.json();

        if (!data.embed_url) {
          return Response.json({
            error: "embed_url is required"
          }, {
            status: 400
          });
        }

        await env.DB
          .prepare(
            "INSERT INTO featured_videos (embed_url, title) VALUES (?, ?)"
          )
          .bind(
            data.embed_url,
            data.title || null
          )
          .run();


        return Response.json({
          success: true
        });

      }

    }


    // DELETE a single featured video by id
    if (url.pathname.startsWith("/api/featured-videos/") && request.method === "DELETE") {

      const authError = await requireAdmin(request, env);
      if (authError) return authError;

      const id = url.pathname.split("/api/featured-videos/")[1];

      await env.DB
        .prepare(
          "DELETE FROM featured_videos WHERE id = ?"
        )
        .bind(id)
        .run();


      return Response.json({
        success: true
      });

    }


    // =====================
    // ADMIN: INSTAGRAM LIVE TOGGLE
    // =====================
    // Same write the Instagram Live buttons used to make through
    // PUT /api/streamers, split onto its own path so that ONE narrow
    // path can be added to the Cloudflare Access application (for the
    // beanoh-admin service token) without putting the public roster
    // GET on /api/streamers behind a login. Deliberately only does this
    // one thing — it can't edit, pin, delete or re-status a streamer —
    // so whatever reaches this path can do no more than flip the badge.
    // The old PUT /api/streamers branch is left in place untouched.
    if (url.pathname === "/api/admin/streamers/live-status") {

      const authError = await requireAdmin(request, env);
      if (authError) return authError;

      if (request.method !== "PUT") {
        return Response.json({ error: "method_not_allowed" }, {
          status: 405,
          headers: { Allow: "PUT" }
        });
      }

      let data;
      try {
        data = await request.json();
      } catch {
        return Response.json({ error: "Invalid JSON body." }, { status: 400 });
      }

      // Clears the automatic (YouTube/Kick) LIVE badge when a stream ended
      // abruptly and the badge is stuck. Lives on this same path so no
      // change is needed to the Cloudflare Access application. The cron
      // honors the dismissal (see updateYoutubeLiveStatuses and
      // updateKickLiveStatuses) so the next check doesn't just turn it back on.
      if (data && data.id && data.clearAutoLive === true) {

        await env.DB
          .prepare(
            `
            UPDATE streamers
            SET youtube_live_dismissed_video_id = CASE
                  WHEN youtube_live_video_id IS NOT NULL THEN youtube_live_video_id
                  ELSE youtube_live_dismissed_video_id
                END,
                youtube_live_video_id = NULL,
                kick_live_dismissed = CASE
                  WHEN kick_is_live = 1 THEN 1
                  ELSE kick_live_dismissed
                END,
                kick_is_live = 0
            WHERE id = ?
            `
          )
          .bind(data.id)
          .run();

        return Response.json({ success: true });

      }

      if (!data || !data.id || typeof data.instagramLive !== "boolean") {
        return Response.json({
          error: "Need a streamer id and instagramLive set to true or false."
        }, {
          status: 400
        });
      }

      // Same stamp the old route writes, so the cron's 6-hour auto-expiry
      // (expireStaleInstagramLive) behaves identically. Switching OFF while
      // it was ON also stamps last_live_at with the current time, so the
      // "Last live ..." line on the directory works for manually-marked
      // streamers the way it does for YouTube/Kick (which keep last_live_at
      // fresh automatically while they're live). Switching off when it was
      // already off changes nothing.
      await env.DB
        .prepare(
          `
          UPDATE streamers
          SET last_live_at = CASE WHEN ? = 0 AND instagram_is_live = 1 THEN ? ELSE last_live_at END,
              instagram_is_live = ?,
              instagram_live_set_at = ?
          WHERE id = ?
          `
        )
        .bind(
          data.instagramLive ? 1 : 0,
          new Date().toISOString(),
          data.instagramLive ? 1 : 0,
          data.instagramLive ? new Date().toISOString() : null,
          data.id
        )
        .run();

      return Response.json({ success: true });

    }

    // =====================
    // ADMIN: FEATURED-STREAMER PIN
    // =====================
    // Same flag the admin panel's "Feature This Streamer" / "Remove Feature
    // Pin" buttons flip, on its own narrow path so it can be added to the
    // Cloudflare Access application for the beanoh-admin service token
    // without exposing the public roster. Only flips featured_pinned —
    // nothing is ever deleted, and the old PUT /api/streamers branch is
    // untouched.
    //   PUT { id, pinned: true }   -> that streamer is the one pin
    //   PUT { id, pinned: false }  -> clears their pin (no-op if not pinned)
    // Replies { success, pinnedId } where pinnedId is whoever holds the pin
    // afterwards (or null), so the caller can verify without another read.
    if (url.pathname === "/api/admin/streamers/featured-pin") {

      const authError = await requireAdmin(request, env);
      if (authError) return authError;

      if (request.method !== "PUT") {
        return Response.json({ error: "method_not_allowed" }, {
          status: 405,
          headers: { Allow: "PUT" }
        });
      }

      let data;
      try {
        data = await request.json();
      } catch {
        return Response.json({ error: "Invalid JSON body." }, { status: 400 });
      }

      const pinId = Number(data && data.id);

      if (!data || !Number.isInteger(pinId) || pinId <= 0 || typeof data.pinned !== "boolean") {
        return Response.json({
          error: "Need a streamer id (a whole number) and pinned set to true or false."
        }, { status: 400 });
      }

      // Validate before touching anything, so a bad id can never clear
      // the current pin.
      const target = await env.DB
        .prepare("SELECT id FROM streamers WHERE id = ?")
        .bind(pinId)
        .first();

      if (!target) {
        return Response.json({
          error: "No streamer with that id.",
          id: pinId
        }, { status: 404 });
      }

      if (data.pinned) {

        // One batch = one transaction: clear everyone else, pin this one.
        await env.DB.batch([
          env.DB.prepare("UPDATE streamers SET featured_pinned = 0 WHERE featured_pinned != 0 AND id != ?").bind(pinId),
          env.DB.prepare("UPDATE streamers SET featured_pinned = 1 WHERE id = ?").bind(pinId)
        ]);

      } else {

        await env.DB
          .prepare("UPDATE streamers SET featured_pinned = 0 WHERE id = ? AND featured_pinned != 0")
          .bind(pinId)
          .run();

      }

      const current = await env.DB
        .prepare("SELECT id FROM streamers WHERE featured_pinned = 1 LIMIT 1")
        .first();

      return Response.json({
        success: true,
        pinnedId: current ? current.id : null
      });

    }

    // =====================
    // STREAMERS API
    // =====================

    if (url.pathname === "/api/streamers") {

      // GET streamers
      if (request.method === "GET") {

        // stock_score is computed fresh every time rather than cached on
        // the streamers row — it's just a running SUM of stock_history, and
        // at this site's scale that's cheap enough to compute on read, so
        // there's no cached total that could ever drift out of sync with
        // the actual history.
        const { results } = await env.DB
          .prepare(
            `
            SELECT
              streamers.*,
              COALESCE((SELECT SUM(points) FROM stock_history WHERE stock_history.streamer_id = streamers.id), 0) AS stock_score
            FROM streamers
            ORDER BY streamers.id ASC
            `
          )
          .all();

        // Backfill slugs for any streamers created before slugs existed
        for (const streamer of results) {
          if (!streamer.slug) {
            const newSlug = await generateUniqueStreamerSlug(env, streamer.name, streamer.id);
            await env.DB
              .prepare("UPDATE streamers SET slug = ? WHERE id = ?")
              .bind(newSlug, streamer.id)
              .run();
            streamer.slug = newSlug;
          }
        }

        return Response.json(results);

      }


      // POST new streamer
      if (request.method === "POST") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        const data = await request.json();

        const slug = await generateUniqueStreamerSlug(env, data.name);

        await env.DB
          .prepare(
            `
            INSERT INTO streamers
            (name, platform, channel, status, slug, embed_channel_id, ticker)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            `
          )
          .bind(
            data.name,
            data.platform,
            data.channel,
            data.status,
            slug,
            data.embedChannelId || null,
            data.ticker || null
          )
          .run();


        return Response.json({
          success: true,
          slug: slug
        });

      }

            // UPDATE streamer status
      if (request.method === "PUT") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        const data = await request.json();

        // Full edit from the admin Edit button — has name/platform/channel present.
        if (data.name !== undefined) {

          await env.DB
            .prepare(
              `
              UPDATE streamers
              SET name = ?, platform = ?, channel = ?, status = ?, embed_channel_id = ?, kick_channel = ?, ticker = ?
              WHERE id = ?
              `
            )
            .bind(
              data.name,
              data.platform,
              data.channel,
              data.status,
              data.embedChannelId || null,
              data.kickChannel || null,
              data.ticker || null,
              data.id
            )
            .run();

          return Response.json({ success: true });

        }

        if (data.embedChannelId !== undefined) {

          await env.DB
            .prepare(
              "UPDATE streamers SET embed_channel_id = ? WHERE id = ?"
            )
            .bind(
              data.embedChannelId || null,
              data.id
            )
            .run();

          return Response.json({ success: true });

        }

        if (data.kickChannel !== undefined) {

          await env.DB
            .prepare(
              "UPDATE streamers SET kick_channel = ? WHERE id = ?"
            )
            .bind(
              data.kickChannel || null,
              data.id
            )
            .run();

          return Response.json({ success: true });

        }

        // Only one streamer can be pinned as featured at a time, so setting
        // one clears any previous pin first rather than requiring the admin
        // to manually unpin the old one.
        if (data.featuredPinned !== undefined) {

          if (data.featuredPinned) {

            await env.DB
              .prepare("UPDATE streamers SET featured_pinned = 0")
              .run();

            await env.DB
              .prepare("UPDATE streamers SET featured_pinned = 1 WHERE id = ?")
              .bind(data.id)
              .run();

          } else {

            await env.DB
              .prepare("UPDATE streamers SET featured_pinned = 0 WHERE id = ?")
              .bind(data.id)
              .run();

          }

          return Response.json({ success: true });

        }

        // Instagram has no public API to verify live status, so this is a
        // manual, self-reported toggle rather than something we check
        // automatically. instagram_live_set_at gets stamped here so the
        // cron can auto-expire it after 6 hours (see expireStaleInstagramLive)
        // instead of it staying stuck "live" forever if it's forgotten.
        if (data.instagramLive !== undefined) {

          await env.DB
            .prepare(
              `
              UPDATE streamers
              SET last_live_at = CASE WHEN ? = 0 AND instagram_is_live = 1 THEN ? ELSE last_live_at END,
                  instagram_is_live = ?,
                  instagram_live_set_at = ?
              WHERE id = ?
              `
            )
            .bind(
              data.instagramLive ? 1 : 0,
              new Date().toISOString(),
              data.instagramLive ? 1 : 0,
              data.instagramLive ? new Date().toISOString() : null,
              data.id
            )
            .run();

          return Response.json({ success: true });

        }

        await env.DB
          .prepare(
            "UPDATE streamers SET status = ? WHERE id = ?"
          )
          .bind(
            data.status,
            data.id
          )
          .run();

        return Response.json({
          success: true
        });

      }

      // DELETE streamer
      if (request.method === "DELETE") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        const data = await request.json();

        await env.DB
          .prepare(
            "DELETE FROM streamers WHERE id = ?"
          )
          .bind(data.id)
          .run();


        return Response.json({
          success: true
        });

      }

    }

    // =====================
    // ARTICLES API
    // =====================

    if (url.pathname === "/api/articles") {

      // GET articles (newest first)
      if (request.method === "GET") {

        const { results } = await env.DB
          .prepare(
            `
            SELECT articles.*, streamers.name AS streamerName, streamers.slug AS streamerSlug,
              (SELECT COUNT(*) FROM article_comments WHERE article_comments.article_id = articles.id) AS commentCount
            FROM articles
            LEFT JOIN streamers ON articles.streamer_id = streamers.id
            ORDER BY articles.id DESC
            `
          )
          .all();

        // Backfill slugs for any articles created before slugs existed
        for (const article of results) {
          if (!article.slug) {
            const newSlug = await generateUniqueSlug(env, article.title, article.id);
            await env.DB
              .prepare("UPDATE articles SET slug = ? WHERE id = ?")
              .bind(newSlug, article.id)
              .run();
            article.slug = newSlug;
          }
        }

        return Response.json(results);

      }


      // POST new article
      if (request.method === "POST") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        const data = await request.json();

        const slug = await generateUniqueSlug(env, data.title);

        await env.DB
          .prepare(
            `
            INSERT INTO articles
            (title, date, contentTop, image, image_width, image_height, youtube, contentBottom, slug, streamer_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `
          )
          .bind(
            data.title,
            data.date,
            data.contentTop,
            data.image,
            data.imageWidth || null,
            data.imageHeight || null,
            data.youtube,
            data.contentBottom,
            slug,
            data.streamerId || null
          )
          .run();


        return Response.json({
          success: true,
          slug: slug
        });

      }


      // UPDATE existing article
      if (request.method === "PUT") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        const data = await request.json();

        // Keep the existing slug stable even if the title changes, so
        // previously shared links keep working. Only generate a fresh
        // one if this article somehow doesn't have one yet.
        const existing = await env.DB
          .prepare("SELECT slug FROM articles WHERE id = ?")
          .bind(data.id)
          .first();

        const slug = (existing && existing.slug)
          ? existing.slug
          : await generateUniqueSlug(env, data.title, data.id);

        await env.DB
          .prepare(
            `
            UPDATE articles
            SET title = ?, date = ?, contentTop = ?, image = ?, image_width = ?, image_height = ?, youtube = ?, contentBottom = ?, slug = ?, streamer_id = ?
            WHERE id = ?
            `
          )
          .bind(
            data.title,
            data.date,
            data.contentTop,
            data.image,
            data.imageWidth || null,
            data.imageHeight || null,
            data.youtube,
            data.contentBottom,
            slug,
            data.streamerId || null,
            data.id
          )
          .run();

        return Response.json({
          success: true,
          slug: slug
        });

      }


      // DELETE article
      if (request.method === "DELETE") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        const data = await request.json();

        await env.DB
          .prepare(
            "DELETE FROM articles WHERE id = ?"
          )
          .bind(data.id)
          .run();


        return Response.json({
          success: true
        });

      }

    }

    // =====================
    // ARTICLE COMMENTS API
    // =====================

    if (url.pathname === "/api/article-comments") {

      // GET comments for one article (public - no IP addresses included)
      if (request.method === "GET") {

        const articleId = url.searchParams.get("article_id");

        const { results } = await env.DB
          .prepare(
            "SELECT id, article_id, username, message, color, created_at, parent_id FROM article_comments WHERE article_id = ? ORDER BY id ASC"
          )
          .bind(articleId)
          .all();

        return Response.json(results);

      }


      // POST new comment (blocked if the IP is banned)
      if (request.method === "POST") {

        const ip = request.headers.get("CF-Connecting-IP") || "unknown";

        const banned = await env.DB
          .prepare(
            "SELECT ip_address FROM banned_ips WHERE ip_address = ?"
          )
          .bind(ip)
          .first();

        if (banned) {

          return Response.json(
            { error: "banned" },
            { status: 403 }
          );

        }

        if (await isRateLimited(env, ip, "article_comment", 8)) {

          return Response.json(
            { error: "rate_limited" },
            { status: 429 }
          );

        }

        // Validate article comments on the server, not just via the
        // textarea's maxlength attribute (which direct API calls bypass).
        // Reject oversized inputs rather than silently truncating them.
        const contentLength = Number(request.headers.get("Content-Length") || 0);
        if (contentLength > 4096) {
          return Response.json({ error: "comment_payload_too_large" }, { status: 413 });
        }

        let data;
        try {
          const raw = await request.text();
          if (raw.length > 4096) {
            return Response.json({ error: "comment_payload_too_large" }, { status: 413 });
          }
          data = JSON.parse(raw);
        } catch {
          return Response.json({ error: "invalid_json" }, { status: 400 });
        }

        if (!data || typeof data !== "object" || Array.isArray(data)) {
          return Response.json({ error: "invalid_comment" }, { status: 400 });
        }

        const articleId = Number(data.article_id);
        const parentId = data.parent_id == null ? null : Number(data.parent_id);
        const username = data.username;
        const message = data.message;
        const createdAt = data.created_at;

        if (!Number.isSafeInteger(articleId) || articleId <= 0 ||
            (parentId !== null && (!Number.isSafeInteger(parentId) || parentId <= 0)) ||
            typeof username !== "string" || username.trim().length === 0 ||
            username.length > 20 ||
            typeof message !== "string" || message.trim().length === 0 ||
            message.length > 500 ||
            typeof createdAt !== "string" || createdAt.length > 80) {
          return Response.json({ error: "invalid_comment_fields" }, { status: 400 });
        }

        // Replies must reference a comment belonging to the same article.
        if (parentId !== null) {
          const parent = await env.DB.prepare(
            "SELECT id FROM article_comments WHERE id = ? AND article_id = ?"
          ).bind(parentId, articleId).first();
          if (!parent) {
            return Response.json({ error: "invalid_parent_comment" }, { status: 400 });
          }
        }

        await env.DB
          .prepare(
            `
            INSERT INTO article_comments
            (article_id, username, message, color, created_at, ip_address, parent_id)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            `
          )
          .bind(
            articleId,
            username,
            message.trim(),
            sanitizeColor(data.color),
            createdAt,
            ip,
            parentId
          )
          .run();

        return Response.json({
          success: true
        });

      }


      // DELETE a comment (admin)
      if (request.method === "DELETE") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        const data = await request.json();

        await env.DB
          .prepare(
            "DELETE FROM article_comments WHERE id = ?"
          )
          .bind(data.id)
          .run();

        return Response.json({
          success: true
        });

      }

    }


    // GET all comments including IP addresses (admin moderation view)
    if (url.pathname === "/api/article-comments/admin") {

      if (request.method === "GET") {

        const authError = await requireAdmin(request, env);
        if (authError) return authError;

        const { results } = await env.DB
          .prepare(
            `
            SELECT article_comments.*, articles.title AS article_title, parent.username AS reply_to_username
            FROM article_comments
            LEFT JOIN articles ON articles.id = article_comments.article_id
            LEFT JOIN article_comments AS parent ON parent.id = article_comments.parent_id
            ORDER BY article_comments.id DESC
            `
          )
          .all();

        return Response.json(results);

      }

    }


    // =====================
    // BANNED IPS API
    // =====================

    if (url.pathname === "/api/banned-ips") {

      const authError = await requireAdmin(request, env);
      if (authError) return authError;

      // GET banned IPs
      if (request.method === "GET") {

        const { results } = await env.DB
          .prepare(
            "SELECT * FROM banned_ips ORDER BY banned_at DESC"
          )
          .all();

        return Response.json(results);

      }


      // POST ban an IP
      if (request.method === "POST") {

        const data = await request.json();

        await env.DB
          .prepare(
            "INSERT OR IGNORE INTO banned_ips (ip_address, banned_at) VALUES (?, ?)"
          )
          .bind(
            data.ip_address,
            new Date().toISOString()
          )
          .run();

        return Response.json({
          success: true
        });

      }


      // DELETE unban an IP
      if (request.method === "DELETE") {

        const data = await request.json();

        await env.DB
          .prepare(
            "DELETE FROM banned_ips WHERE ip_address = ?"
          )
          .bind(data.ip_address)
          .run();

        return Response.json({
          success: true
        });

      }

    }

    // =====================
    // ARTICLE IMAGE UPLOADS (R2)
    // =====================

    if (url.pathname === "/api/upload-image" && request.method === "POST") {

      const authError = await requireAdmin(request, env);
      if (authError) return authError;

      const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
      const declaredLength = request.headers.get("Content-Length");
      if (declaredLength !== null && Number(declaredLength) > MAX_IMAGE_BYTES) {
        return Response.json({ error: "image too large (10MB max)" }, { status: 413 });
      }

      // A filename, extension and Content-Type header are all client-controlled.
      // Read the body with a hard byte ceiling, then detect a real raster format.
      // SVG is intentionally excluded because it may contain active content.
      if (!request.body) {
        return Response.json({ error: "empty image" }, { status: 400 });
      }

      const reader = request.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_IMAGE_BYTES) {
            await reader.cancel();
            return Response.json({ error: "image too large (10MB max)" }, { status: 413 });
          }
          chunks.push(value);
        }
      } catch {
        return Response.json({ error: "invalid image upload" }, { status: 400 });
      }

      if (!total) {
        return Response.json({ error: "empty image" }, { status: 400 });
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const ascii = (start, end) => String.fromCharCode(...bytes.subarray(start, end));
      let format = null;
      if (bytes.length >= 8 &&
          [137,80,78,71,13,10,26,10].every((b, i) => bytes[i] === b)) {
        format = { ext: "png", type: "image/png" };
      } else if (bytes.length >= 3 &&
                 bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        format = { ext: "jpg", type: "image/jpeg" };
      } else if (bytes.length >= 6 &&
                 (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) {
        format = { ext: "gif", type: "image/gif" };
      } else if (bytes.length >= 12 &&
                 ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
        format = { ext: "webp", type: "image/webp" };
      }
      if (!format) {
        return Response.json({
          error: "Only JPEG, PNG, GIF and WebP images are supported"
        }, { status: 400 });
      }

      // No filename from the caller enters the R2 storage key.
      const key = `articles/${crypto.randomUUID()}.${format.ext}`;
      await env.IMAGES.put(key, bytes, {
        httpMetadata: { contentType: format.type }
      });

      return Response.json({
        success: true,
        path: `/api/images/${encodeURIComponent(key)}`
      });

    }

    if (url.pathname.startsWith("/api/images/")) {

      const key = decodeURIComponent(url.pathname.replace("/api/images/", ""));

      const object = await env.IMAGES.get(key);

      if (!object) {
        return new Response("Not found", { status: 404 });
      }

      const headers = new Headers();

      object.writeHttpMetadata(headers);
      headers.set("X-Content-Type-Options", "nosniff");
      // Restrict active content if an older SVG object already exists in R2.
      if ((headers.get("Content-Type") || "").split(";")[0].toLowerCase() === "image/svg+xml") {
        headers.set("Content-Security-Policy", "sandbox");
      }

      headers.set("etag", object.httpEtag);

      // Slot symbol images get a brand-new key every time one is replaced,
      // so a given URL's content never changes — safe to cache for a year.
      if (key.startsWith("slots/") || key.startsWith("instagram/")) {
        headers.set("Cache-Control", "public, max-age=31536000, immutable");
      }

      return new Response(object.body, { headers });

    }

    // GET a single article by slug (used by the single-article page)
    if (url.pathname.startsWith("/api/articles/")) {

      if (request.method === "GET") {

        const slug = decodeURIComponent(url.pathname.replace("/api/articles/", ""));

        const article = await env.DB
          .prepare(
            `
            SELECT articles.*, streamers.name AS streamerName, streamers.slug AS streamerSlug
            FROM articles
            LEFT JOIN streamers ON articles.streamer_id = streamers.id
            WHERE articles.slug = ?
            `
          )
          .bind(slug)
          .first();

        if (!article) {
          return new Response("Not found", { status: 404 });
        }

        return Response.json(article);

      }

    }

    // =====================
    // STREAMER ARTICLES API (used by streamer pages)
    // =====================

    if (url.pathname.startsWith("/api/streamers/") && url.pathname.endsWith("/articles") && request.method === "GET") {

      const streamerSlug = decodeURIComponent(
        url.pathname.replace("/api/streamers/", "").replace("/articles", "")
      );

      const streamer = await env.DB
        .prepare("SELECT * FROM streamers WHERE slug = ?")
        .bind(streamerSlug)
        .first();

      if (!streamer) {
        return new Response("Not found", { status: 404 });
      }

      const { results: articles } = await env.DB
        .prepare(
          `
          SELECT articles.*, streamers.name AS streamerName, streamers.slug AS streamerSlug,
            (SELECT COUNT(*) FROM article_comments WHERE article_comments.article_id = articles.id) AS commentCount
          FROM articles
          LEFT JOIN streamers ON articles.streamer_id = streamers.id
          WHERE streamers.slug = ?
          ORDER BY articles.id DESC
          `
        )
        .bind(streamerSlug)
        .all();

      return Response.json({ streamer, articles });

    }

    // =====================
    // STOCK HISTORY API
    // =====================

    // Admin-only: logs one point adjustment for a streamer — either a
    // routine ±0.02 nudge (the Stock Up/Down buttons) or a one-off custom
    // amount for something bigger (a very good or very bad stretch, getting
    // banned from a platform, etc). Nothing is ever overwritten or capped —
    // this is a running total that just keeps accumulating forever, same
    // idea as a real stock price. Multiple adjustments logged on the same
    // day both count (they're separate rows), rather than the later one
    // replacing the earlier one.
    if (url.pathname === "/api/streamers/stock" && request.method === "POST") {

      const authError = await requireAdmin(request, env);
      if (authError) return authError;

      const data = await request.json();

      const points = Number(data.points);

      if (!data.id || !Number.isFinite(points) || points === 0) {
        return Response.json({
          error: "Need a streamer ID and a non-zero point value."
        }, {
          status: 400
        });
      }

      const note = data.note ? String(data.note).trim().slice(0, 200) : null;

      await env.DB
        .prepare(
          "INSERT INTO stock_history (streamer_id, points, note, changed_at) VALUES (?, ?, ?, ?)"
        )
        .bind(
          data.id,
          points,
          note,
          Date.now()
        )
        .run();

      const { results } = await env.DB
        .prepare(
          "SELECT SUM(points) as total FROM stock_history WHERE streamer_id = ?"
        )
        .bind(data.id)
        .all();

      return Response.json({
        success: true,
        newTotal: results[0]?.total || 0
      });

    }

    // One streamer's full point-adjustment history, oldest first — not
    // currently used by any page (both script.js and stock.js use the bulk
    // endpoint below instead, so neither needs one request per streamer),
    // kept available for anything that wants a single streamer's timeline
    // on its own later.
    if (url.pathname.startsWith("/api/streamers/") && url.pathname.endsWith("/stock-history") && request.method === "GET") {

      const streamerId = url.pathname.replace("/api/streamers/", "").replace("/stock-history", "");

      const { results } = await env.DB
        .prepare(
          "SELECT points, note, changed_at FROM stock_history WHERE streamer_id = ? ORDER BY changed_at ASC"
        )
        .bind(streamerId)
        .all();

      return Response.json(results);

    }

    // Bulk version — every streamer, joined with their ENTIRE point history
    // (no date filter; this is lifetime data, not a rolling window), in a
    // single query. Used by both the homepage "top movers" widget (which
    // only displays the last 30 days of this, cut client-side) and the full
    // stock.html page (which lets the visitor pick 30d/3mo/6mo/1yr/all,
    // also client-side) — neither needs its own endpoint, since at this
    // site's scale the whole history for every streamer is still tiny to
    // send in one response. A streamer with no history at all still comes
    // back (as a single row with points/changed_at both null, courtesy of
    // the LEFT JOIN) so the frontend can show "no movement yet" instead of
    // just omitting them.
    if (url.pathname === "/api/stock-history" && request.method === "GET") {

      const { results } = await env.DB
        .prepare(
          `
          SELECT streamers.id AS streamer_id, streamers.name, streamers.ticker,
            stock_history.points, stock_history.changed_at
          FROM streamers
          LEFT JOIN stock_history
            ON stock_history.streamer_id = streamers.id
          ORDER BY streamers.id ASC, stock_history.changed_at ASC
          `
        )
        .all();

      return Response.json(results);

    }

    // =====================
    // STREAMER DIRECTORY + INDIVIDUAL STREAMER PAGES (server-rendered meta tags)
    // =====================

    if (url.pathname === "/streamers" || url.pathname.startsWith("/streamer/")) {

      const isDirectory = url.pathname === "/streamers";

      let pageTitle = "Streamers | CowTube";
      let plainDescription = "Browse every streamer covered on CowTube.";
      let injectedExtra = "";

      if (!isDirectory) {

        const slug = decodeURIComponent(url.pathname.replace("/streamer/", ""));

        const streamer = await env.DB
          .prepare("SELECT * FROM streamers WHERE slug = ?")
          .bind(slug)
          .first();

        if (!streamer) {
          return new Response("Streamer not found", { status: 404 });
        }

        pageTitle = escapeHtml(streamer.name) + " | CowTube";
        plainDescription = `Articles about ${escapeHtml(streamer.name)} on CowTube.`;
        injectedExtra = `<script>window.SINGLE_STREAMER_SLUG = ${JSON.stringify(streamer.slug)};</script>`;

      } else {

        injectedExtra = `<script>window.SHOW_STREAMER_DIRECTORY = true;</script>`;

      }

      const templateRequest = new Request(new URL("/", request.url), request);
      const templateResponse = await env.ASSETS.fetch(templateRequest);
      let html = await templateResponse.text();

      const canonicalUrl = `${url.origin}${url.pathname}`;

      const injectedTags = `
    <base href="/">
    <title>${pageTitle}</title>
    <meta name="description" content="${plainDescription}">
    <link rel="canonical" href="${canonicalUrl}">
    <meta property="og:type" content="website">
    <meta property="og:title" content="${pageTitle}">
    <meta property="og:description" content="${plainDescription}">
    <meta property="og:url" content="${canonicalUrl}">
    ${injectedExtra}
`;

      html = html.replace(/<title>.*?<\/title>/i, "");
      html = html.replace("<head>", `<head>\n${injectedTags}`);

      return new Response(html, {
        headers: { "Content-Type": "text/html;charset=UTF-8" }
      });

    }

    // =====================
    // INDIVIDUAL ARTICLE PAGES (server-rendered meta tags for sharing/SEO)
    // =====================

    if (url.pathname.startsWith("/article/")) {

      const slug = decodeURIComponent(url.pathname.replace("/article/", ""));

      const article = await env.DB
        .prepare("SELECT * FROM articles WHERE slug = ?")
        .bind(slug)
        .first();

      if (!article) {
        return new Response("Article not found", { status: 404 });
      }

      const templateRequest = new Request(new URL("/", request.url), request);
      const templateResponse = await env.ASSETS.fetch(templateRequest);
      let html = await templateResponse.text();

      const pageTitle = escapeHtml(article.title) + " | CowTube";

      const plainDescription = escapeHtml(
        (article.contentTop || "").replace(/\s+/g, " ").trim().slice(0, 200)
      );

      const imageUrl = article.image
        ? (article.image.startsWith("http") ? article.image : `${url.origin}${article.image}`)
        : `${url.origin}/Images/Banner/CowTubeClean.png`;

      const canonicalUrl = `${url.origin}/article/${article.slug}`;

      const injectedTags = `
    <base href="/">
    <title>${pageTitle}</title>
    <meta name="description" content="${plainDescription}">
    <link rel="canonical" href="${canonicalUrl}">
    <meta property="og:type" content="article">
    <meta property="og:title" content="${pageTitle}">
    <meta property="og:description" content="${plainDescription}">
    <meta property="og:image" content="${imageUrl}">
    <meta property="og:url" content="${canonicalUrl}">
    <meta name="twitter:card" content="summary_large_image">
    <script>window.SINGLE_ARTICLE_SLUG = ${JSON.stringify(article.slug)};</script>
`;

      html = html.replace(/<title>.*?<\/title>/i, "");
      html = html.replace("<head>", `<head>\n${injectedTags}`);

      return new Response(html, {
        headers: { "Content-Type": "text/html;charset=UTF-8" }
      });

    }

    // =====================
    // HOMEPAGE (server-rendered alert box)
    // =====================
    // The alert box used to start hidden in the static HTML and only get
    // shown/populated by client-side JS after an async fetch — meaning any
    // active alert would pop into existence and shove everything below it
    // down a beat after the page had already rendered. That's a layout
    // shift on essentially every homepage load whenever an alert is active,
    // regardless of scrolling. Baking the correct final state directly into
    // the HTML the server sends means there's nothing to pop in — the first
    // paint is already correct. loadAlert() in script.js still runs on
    // load too, but now it's just confirming state that's already right
    // rather than fixing a wrong one — it was never live-polling and still
    // isn't, so an alert posted while someone already has the page open
    // won't appear until they reload, same as before this change.
    if (url.pathname === "/") {

      const alert = await env.DB
        .prepare("SELECT * FROM alerts ORDER BY id DESC LIMIT 1")
        .first();

      const templateResponse = await env.ASSETS.fetch(request);
      let html = await templateResponse.text();

      let renderedAlertBox;

      if (!alert) {

        renderedAlertBox = `<div id="alertBox" class="hidden"></div>`;

      } else {

        const bgColor = alert.type === "maintenance" ? "#e74c3c" : "#2ecc71";

        renderedAlertBox = `<div id="alertBox" style="background-color: ${bgColor};">${escapeHtml(alert.message)}</div>`;

      }

      html = html.replace(
        `<div id="alertBox" class="hidden"></div>`,
        renderedAlertBox
      );

      return new Response(html, {
        headers: { "Content-Type": "text/html;charset=UTF-8" }
      });

    }

    // =====================
    // WEBSITE FILES
    // =====================

    return env.ASSETS.fetch(request);

  }
};