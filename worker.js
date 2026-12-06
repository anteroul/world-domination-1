// Cloudflare Worker: serves dist/ as static assets and the hiscore routes,
// backed by a D1 database. The Cloudflare counterpart of server.js, which
// stays for local development; keep the two in sync.
// Env (wrangler.toml): DB (D1), ASSETS (static assets), WD1_MAX_SCORE (optional)

const GAME_UID = "ucXgOurh0w5JzvHK";       // the uid baked into the SWF's getURL
// The game's score is round((cities * 1.275e9 + perfect kills * 3.5e7 +
// population * 1e7 + deaths * 1e6) / turns), so real scores run into the
// billions. The cap only rejects absurd values.
const DEFAULT_MAX_SCORE = 100_000_000_000;
const NAME_MAX = 20;                        // in characters (code points)
const SUBMIT_COOLDOWN_MS = 30_000;          // one submission per IP per 30 s
const BOARD_SIZE = 100;
const BODY_LIMIT = 2048;

// ----------------------------------------------------------------- helpers

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// _level0.points is an AS2 Number; accept "123" or "123.0", floor it, cap it.
function parseScore(v, maxScore) {
  if (typeof v !== "string" || !/^\d{1,15}(\.\d+)?$/.test(v)) return null;
  const n = Math.floor(Number(v));
  return Number.isSafeInteger(n) && n <= maxScore ? n : null;
}

function parseName(v) {
  if (typeof v !== "string") return null;
  const name = v.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim();
  const chars = [...name];
  if (chars.length === 0) return null;
  return chars.slice(0, NAME_MAX).join("");
}

// The cooldown table stores a hash of the address, not the address itself.
async function clientKey(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function page(status, title, body) {
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} · World Domination</title>
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <main class="hiscore">
${body}
  </main>
</body>
</html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}

function json(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*", // read by index.html on GitHub Pages
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}

const methodNotAllowed = (allow) => new Response(null, { status: 405, headers: { Allow: allow } });

function leaderboardHtml(rows, highlightId) {
  if (rows.length === 0) return "<p>No scores yet.</p>";
  const items = rows
    .map((r) => `<li${r.id === highlightId ? ' class="you"' : ""}><span class="name">${esc(r.name)}</span> <span class="score">${r.score}</span></li>`)
    .join("\n");
  return `<ol class="board">\n${items}\n</ol>`;
}

const topScores = (env, limit) =>
  env.DB.prepare("SELECT id, name, score, created FROM scores ORDER BY score DESC, created ASC LIMIT ?")
    .bind(limit).all().then((r) => r.results);

// ------------------------------------------------------------------ routes

// GET /popup_highscore.phtml?uid=...&score=...  (opened by the SWF's getURL)
function handlePopup(url, maxScore) {
  const score = parseScore(url.searchParams.get("score"), maxScore);
  if (url.searchParams.get("uid") !== GAME_UID || score === null) {
    return page(400, "Invalid score",
      `<h1>Invalid score</h1>\n<p><a href="/highscores">View hiscores</a></p>`);
  }
  return page(200, "Submit score", `<h1>Your score: ${score}</h1>
<form method="post" action="/submit-score">
  <input type="hidden" name="score" value="${score}">
  <label>Name <input name="name" maxlength="${NAME_MAX}" required autofocus autocomplete="nickname"></label>
  <button type="submit" class="primary">Submit</button>
</form>
<p><a href="/highscores">View hiscores</a></p>`);
}

// POST /submit-score  (application/x-www-form-urlencoded: name, score)
async function handleSubmit(request, env, ctx, maxScore) {
  const ctype = request.headers.get("Content-Type") || "";
  if (!ctype.startsWith("application/x-www-form-urlencoded")) {
    return page(415, "Unsupported", "<h1>Unsupported request</h1>");
  }
  if (Number(request.headers.get("Content-Length") || 0) > BODY_LIMIT) {
    return new Response("Payload too large", { status: 413 });
  }
  const body = await request.text();
  if (body.length > BODY_LIMIT) return new Response("Payload too large", { status: 413 });

  const form = new URLSearchParams(body);
  const name = parseName(form.get("name"));
  const score = parseScore(form.get("score"), maxScore);
  if (name === null || score === null) {
    return page(400, "Invalid submission",
      `<h1>Invalid submission</h1>\n<p><a href="/highscores">View hiscores</a></p>`);
  }

  // Claim this client's cooldown slot in one statement, so two simultaneous
  // submits can't both pass: the upsert only writes (and returns a row) when
  // there was no earlier submit within the cooldown.
  const now = Date.now();
  const claimed = await env.DB.prepare(
    `INSERT INTO submits (ip, at) VALUES (?1, ?2)
     ON CONFLICT (ip) DO UPDATE SET at = excluded.at WHERE submits.at <= ?2 - ?3
     RETURNING at`
  ).bind(await clientKey(request), now, SUBMIT_COOLDOWN_MS).first();
  if (!claimed) {
    return page(429, "Slow down",
      `<h1>Slow down</h1>\n<p>Please wait a moment before submitting again.</p>\n<p><a href="/highscores">View hiscores</a></p>`);
  }
  // Forget expired cooldowns now and then, after the response is sent.
  if (Math.random() < 0.05) {
    ctx.waitUntil(env.DB.prepare("DELETE FROM submits WHERE at < ?").bind(now - SUBMIT_COOLDOWN_MS).run());
  }

  const { meta } = await env.DB.prepare("INSERT INTO scores (name, score) VALUES (?, ?)").bind(name, score).run();
  return Response.redirect(new URL(`/highscores?you=${meta.last_row_id}`, request.url), 303);
}

// GET /highscores  (HTML leaderboard)
// Also served at /eshop/worlddomination/highscores.php, the path the SWF's
// main-menu button opens (after Ruffle's urlRewriteRules swap the host).
async function handleBoard(url, env) {
  const you = Number(url.searchParams.get("you")) || 0;
  const rows = await topScores(env, BOARD_SIZE);
  let note = "";
  if (you) {
    const mine = await env.DB.prepare("SELECT id, score FROM scores WHERE id = ?").bind(you).first();
    if (mine) {
      const { rank } = await env.DB.prepare(
        "SELECT 1 + COUNT(*) AS rank FROM scores WHERE score > ? OR (score = ? AND id < ?)"
      ).bind(mine.score, mine.score, mine.id).first();
      note = `<p class="note">Your score placed <strong>#${rank}</strong>.</p>`;
    }
  }
  return page(200, "Hiscores", `<h1>Hiscores</h1>
${note}
${leaderboardHtml(rows, you)}
<p><a href="/">Back to the game</a></p>`);
}

// GET /api/highscores?limit=10  (JSON, for the board on index.html)
async function handleApi(url, env) {
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 10, 1), BOARD_SIZE);
  const rows = await topScores(env, limit);
  return json(200, rows.map(({ name, score, created }) => ({ name, score, created })));
}

// ------------------------------------------------------------------ worker

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isGet = request.method === "GET" || request.method === "HEAD";
    const maxScore = Number(env.WD1_MAX_SCORE) || DEFAULT_MAX_SCORE;

    try {
      switch (url.pathname) {
        case "/popup_highscore.phtml":
          return isGet ? handlePopup(url, maxScore) : methodNotAllowed("GET, HEAD");
        case "/submit-score":
          return request.method === "POST" ? await handleSubmit(request, env, ctx, maxScore) : methodNotAllowed("POST");
        case "/highscores":
        case "/eshop/worlddomination/highscores.php": // the SWF's "Hiscores" menu button
          return isGet ? await handleBoard(url, env) : methodNotAllowed("GET, HEAD");
        case "/api/highscores":
          return isGet ? await handleApi(url, env) : methodNotAllowed("GET, HEAD");
        default:
          return env.ASSETS.fetch(request);
      }
    } catch (err) {
      console.error(err);
      return new Response("Internal error", { status: 500, headers: { "Content-Type": "text/plain" } });
    }
  },
};
