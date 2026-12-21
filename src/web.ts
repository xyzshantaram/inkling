import http from "node:http";
import { config } from "./config.js";
import { googleCalendarUrl, icsFor, sharedEvent, whenText } from "./events.js";
import { finishGoogleConnect, googleAuthUrl, googleCallbackPath } from "./google.js";
import { log } from "./log.js";
import QRCode from "qrcode";
import { link, sendText } from "./whatsapp.js";

// inkling serves a few pages: the WhatsApp linking QR code (this computer only), the Google sign-in callback, and
// the invite links people share for a plan.

function page(title: string, message: string): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(config.name)}</title><body style="font:17px/1.5 system-ui,sans-serif;max-width:28rem;margin:18vh auto;padding:0 1.25rem;text-align:center">
<h1 style="font-size:1.4rem">${esc(title)}</h1><p>${esc(message)}</p></body>`;
}

/** The page an invite link opens: event details and buttons to add it to Google or Apple/Outlook calendars. */
function eventPage(id: string): string | undefined {
  const e = sharedEvent(id);
  if (!e) return;
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const detail = [whenText(e), e.location].filter(Boolean).join(" · ");
  const button = (href: string, label: string, primary: boolean) =>
    `<a href="${esc(href)}" style="display:block;margin:12px 0;padding:14px;border-radius:12px;text-decoration:none;font-weight:600;${primary ? "background:#2F6F5E;color:#fff" : "background:#E7F1ED;color:#2F6F5E"}">${label}</a>`;
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(e.title)}</title>
<meta property="og:title" content="${esc(e.title)}">
<meta property="og:description" content="${esc(detail)} · tap to add it to your calendar">
<body style="font:17px/1.5 system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1.25rem;text-align:center;background:#F3EFE7">
<div style="background:#fff;border-radius:20px;padding:24px">
<h1 style="font-size:1.4rem;margin:0 0 6px">${esc(e.title)}</h1>
<p style="margin:0 0 4px;color:#3E4B47">${esc(whenText(e))}</p>
${e.location ? `<p style="margin:0 0 4px;color:#3E4B47">${esc(e.location)}</p>` : ""}
${e.notes ? `<p style="margin:8px 0;color:#5B6763">${esc(e.notes)}</p>` : ""}
${button(googleCalendarUrl(e), "Add to Google Calendar", true)}
${button(`${config.publicUrl}/e/${e.id}.ics`, "Add to Apple or Outlook calendar", false)}
</div></body>`;
}

/** The page a sign-in link opens, then straight on to Google. */
function connectPage(authUrl: string): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect Google to ${esc(config.name)}</title>
<meta property="og:title" content="Connect Google to ${esc(config.name)}">
<meta property="og:description" content="Gmail, Calendar, Drive and Tasks. Works once, for 10 minutes.">
<meta http-equiv="refresh" content="0;url=${esc(authUrl)}">
<body style="font:17px/1.5 system-ui,sans-serif;text-align:center;margin-top:18vh">Taking you to Google… <a href="${esc(authUrl)}">continue</a></body>`;
}

const refresh = (html: string) => html.replace("<title>", '<meta http-equiv="refresh" content="3"><title>');

export function startWeb(): void {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", config.publicUrl);
    const reply = (status: number, html: string) => {
      res.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
      });
      res.end(html);
    };

    if (req.method === "GET" && url.pathname === "/health") {
      // For the deploy check: which commit is running and whether WhatsApp is connected. Nothing else.
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ version: config.version, whatsapp: link.connected }));
    }
    const invite = req.method === "GET" ? /^\/e\/([A-Za-z0-9_-]{8,20})(\.ics)?$/.exec(url.pathname) : null;
    if (invite) {
      const e = sharedEvent(invite[1]);
      if (!e) return reply(404, page("Invite not found", "This invite has expired or doesn't exist."));
      if (invite[2]) {
        res.writeHead(200, { "content-type": "text/calendar; charset=utf-8", "content-disposition": `inline; filename="invite.ics"` });
        return res.end(icsFor(e));
      }
      return reply(200, eventPage(invite[1])!);
    }
    if (req.method === "GET" && url.pathname.startsWith("/connect/")) {
      const authUrl = googleAuthUrl(url.pathname.slice("/connect/".length));
      return authUrl
        ? reply(200, connectPage(authUrl))
        : reply(410, page("Link expired", "Sign-in links work once, for 10 minutes. Ask me for a new one in WhatsApp."));
    }

    // Whoever scans this QR code controls the bot's WhatsApp, so it's only ever shown to this computer.
    if (req.method === "GET" && url.pathname === "/whatsapp") {
      const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
      if (!local || req.headers["x-forwarded-for"]) return reply(404, page("Not found", ""));
      if (link.connected) return reply(200, page("WhatsApp linked", `${config.name} is connected. You can close this tab.`));
      if (!link.qr) return reply(200, refresh(page("Starting…", "Waiting for WhatsApp.")));
      const svg = await QRCode.toString(link.qr, { type: "svg", margin: 2, width: 320 });
      return reply(
        200,
        refresh(`${page(`Link ${config.name} to WhatsApp`, "On the bot's phone: WhatsApp → Settings → Linked devices → Link a device, then scan this.")}${svg}`),
      );
    }

    if (req.method !== "GET" || url.pathname !== googleCallbackPath) return reply(404, page("Not found", ""));

    try {
      const result = await finishGoogleConnect(url.searchParams);
      if (!result.ok) return reply(400, page("Not connected", result.message));
      reply(200, page("Google connected", "You can close this tab and go back to WhatsApp."));
      const what = [
        result.gmail && "search and read your email, save drafts, and send email after you say yes",
        result.calendar && "see your calendar and add plans to it",
        result.drive && "find and read your Drive files",
        (result.docs || result.sheets) && "make and add to your Docs and Sheets",
        result.tasks && "manage your Google Tasks",
      ].filter(Boolean);
      await sendText(
        result.chatJid,
        `${result.added ? "Connected" : "Reconnected"} ${result.email}. I can now ${what.join(", and ")}. /google shows your accounts, and /disconnect google removes access any time.`,
      ).catch(() => {});
    } catch (err) {
      log.error({ err }, "Google sign-in callback failed");
      reply(500, page("Something went wrong", "Please go back to WhatsApp and send /connect google to try again."));
    }
  });
  server.listen(config.port, config.host, () => log.info(`sign-in callback listening on ${config.host}:${config.port}`));
}
