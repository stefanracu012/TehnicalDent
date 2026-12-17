// =============================================
// Messenger (Facebook Page) + Instagram DM webhook — Meta Webhooks for
// Messenger Platform. Once the Instagram Professional account is linked to
// the Page, its DMs arrive through this same endpoint (object: "instagram").
//
// Setup (once, in Meta App Dashboard):
//   Messenger -> Settings -> Webhooks:
//     Callback URL:  https://<your-site>/api/messenger/webhook
//     Verify token:  value of MESSENGER_VERIFY_TOKEN env var
//     Subscribe to:  messages
//   Then connect the Page (and linked Instagram account) to this App and
//   generate a Page Access Token — needed later for sending replies.
//
// Currently: verifies the handshake, logs/forwards incoming messages to the
// admin Telegram "Mesaje clienți" topic. No auto-reply yet — that's a
// follow-up once the AI reply layer is built (shared with WhatsApp).
// =============================================

import crypto from "crypto";
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { captureLead, setLeadFromChat, type ChatConversation } from "@/lib/leads";
import { notifyLead } from "@/lib/lead-telegram";
import { findNameInConversations, sendSocialReply } from "@/lib/messenger";
import { shouldReply, assistantReply, pauseAssistant } from "@/lib/assistant";
import type { SocialChannel } from "@prisma/client";

const VERIFY_TOKEN = process.env.MESSENGER_VERIFY_TOKEN || "";
// Same Meta App as WhatsApp, so the App Secret used to verify
// X-Hub-Signature-256 is the same value.
const APP_SECRET = process.env.WHATSAPP_APP_SECRET || "";
const PAGE_TOKEN = process.env.FACEBOOK_PAGE_ACCESS_TOKEN || "";

interface MessagingEvent {
  sender: { id: string };
  recipient: { id: string };
  timestamp: number;
  message?: {
    mid: string;
    text?: string;
    attachments?: { type: string; payload?: { url?: string; sticker_id?: number } }[];
    is_echo?: boolean;
  };
  postback?: { title: string; payload: string };
}

interface WebhookEntry {
  id: string;
  time: number;
  messaging?: MessagingEvent[];
}

interface WebhookBody {
  object?: "page" | "instagram" | string;
  entry?: WebhookEntry[];
}

/**
 * Whether a webhook entry is for one of this clinic's own assets.
 *
 * Meta delivers events for every page and Instagram account the app is
 * subscribed to, and the payload names the asset in entry.id. Without both ids
 * configured this cannot be judged, so everything is accepted — the same
 * behaviour as before, rather than a silent blackout of the inbox.
 */
function belongsToClinic(entryId: string): boolean {
  const owned = [
    process.env.FACEBOOK_PAGE_ID,
    process.env.INSTAGRAM_USER_ID,
  ].filter(Boolean);
  if (owned.length === 0) return true;
  return owned.includes(entryId);
}

/** Messenger's thumbs-up button, in its three sizes. */
const LIKE_STICKERS = new Set(["369239263222822", "369239343222814", "369239383222810"]);

function eventText(m: MessagingEvent): string {
  if (m.message?.text) return m.message.text;
  const first = m.message?.attachments?.[0];
  if (first) {
    // A sticker is delivered as an image; taken for one, a thumbs-up was
    // answered with "am primit poza".
    const sticker = first.payload?.sticker_id;
    if (sticker) return LIKE_STICKERS.has(String(sticker)) ? "👍" : "[sticker]";
    return `[${first.type}]`;
  }
  if (m.postback) return m.postback.title;
  return "[mesaj necunoscut]";
}

/** Links to the photos in the message. A sticker arrives as an image too, and isn't one. */
function eventImages(m: MessagingEvent): string[] {
  return (m.message?.attachments ?? [])
    .filter((a) => a.type === "image" && a.payload?.url && !a.payload.sticker_id)
    .map((a) => a.payload!.url!);
}

// Looks up the sender's display name once per conversation. Reuses whatever
// was stored on an earlier message instead of calling the Graph API on every
// inbound message.
async function resolveSenderName(
  channel: SocialChannel,
  senderId: string,
): Promise<string | null> {
  const known = await prisma.socialMessage.findFirst({
    where: { channel, senderId, senderName: { not: null } },
    select: { senderName: true },
  });
  if (known?.senderName) return known.senderName;
  if (!PAGE_TOKEN) {
    console.warn("resolveSenderName: FACEBOOK_PAGE_ACCESS_TOKEN is not set");
    return null;
  }

  // Instagram profiles expose a handle too, and it's often the only thing
  // set; asking for "username" on a Messenger PSID would fail the request,
  // so the field list is per channel.
  const fields = channel === "instagram" ? "name,username" : "name";

  try {
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${senderId}?fields=${fields}&access_token=${PAGE_TOKEN}`,
    );
    if (!res.ok) {
      // Until Business Asset User Profile Access is granted, this returns a
      // permission error for anyone without a role on the app — logged so
      // the cause is visible instead of silently showing raw ids.
      const detail = await res.text().catch(() => "");
      console.warn(
        `resolveSenderName ${channel} ${res.status}: ${detail.slice(0, 300)}`,
      );
      // The direct profile lookup needs Business Asset User Profile Access,
      // still in review. The Page conversation list carries the same name and
      // needs only the scopes we hold, so it is the real path — not a fallback.
      const fromList = await findNameInConversations(channel, senderId);
      if (fromList) {
        await prisma.socialMessage.updateMany({
          where: { channel, senderId, senderName: null },
          data: { senderName: fromList },
        });
      }
      return fromList;
    }
    const data = (await res.json()) as { name?: string; username?: string };
    const name = data.name || data.username || null;

    // Name arriving late (permission just granted, or first successful call)
    // retro-labels the whole conversation, not just messages from here on.
    if (name) {
      await prisma.socialMessage.updateMany({
        where: { channel, senderId, senderName: null },
        data: { senderName: name },
      });
    }
    return name;
  } catch (error) {
    console.warn(`resolveSenderName ${channel} failed:`, error);
    return null;
  }
}

// ---------- GET: Meta subscription verification handshake ----------

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");

  if (!VERIFY_TOKEN || mode !== "subscribe" || token !== VERIFY_TOKEN) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  return new NextResponse(challenge ?? "", { status: 200 });
}

// ---------- POST: incoming Messenger/Instagram messages ----------

export async function POST(request: Request) {
  const rawBody = await request.text();

  if (APP_SECRET) {
    const signature = request.headers.get("x-hub-signature-256") || "";
    const expected =
      "sha256=" +
      crypto.createHmac("sha256", APP_SECRET).update(rawBody).digest("hex");
    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expected);
    const valid =
      sigBuf.length === expBuf.length &&
      crypto.timingSafeEqual(sigBuf, expBuf);
    if (!valid) {
      return NextResponse.json({ error: "Invalid signature" }, { status: 403 });
    }
  }

  let body: WebhookBody;
  try {
    body = JSON.parse(rawBody) as WebhookBody;
  } catch {
    return NextResponse.json({ ok: true });
  }

  const channel = body.object === "instagram" ? "instagram" : "messenger";

  for (const entry of body.entry || []) {
    // entry.id is the Page (or Instagram account) the event belongs to. The app
    // receives events for every asset it is subscribed to, so without this the
    // clinic's inbox fills with conversations from unrelated pages — and
    // Telegram announces every one of them.
    if (!belongsToClinic(entry.id)) {
      console.warn(
        `Webhook ignored: ${channel} entry ${entry.id} is not this clinic's page`,
      );
      continue;
    }

    for (const event of entry.messaging || []) {
      // An echo is an outbound message coming back to us. Ours are already in
      // the database with this id; anything else was typed by a colleague in
      // the Facebook or Instagram app, which is the whole point of catching it
      // — the assistant must not answer over someone who is already talking.
      if (event.message?.is_echo) {
        const handle = event.recipient.id;
        const mid = event.message.mid;
        const ours = mid
          ? await prisma.socialMessage.findFirst({
              where: { metaMessageId: mid },
              select: { id: true },
            })
          : null;
        if (ours) continue;

        // Recorded too, so the admin inbox shows the whole conversation rather
        // than only the half that went through it.
        await prisma.socialMessage.create({
          data: {
            channel,
            senderId: handle,
            senderName: await resolveSenderName(channel, handle).catch(() => null),
            direction: "out",
            body: eventText(event),
            metaMessageId: mid,
            pageId: entry.id,
          },
        });

        // A Meta automation answers within a second or two of the patient
        // writing; a person picking up a phone and typing does not. Without
        // this, every canned reply configured in Business Suite would read as
        // a colleague taking over and silence the assistant for two hours.
        const lastInbound = await prisma.socialMessage.findFirst({
          where: { channel, senderId: handle, direction: "in" },
          orderBy: { createdAt: "desc" },
          select: { createdAt: true },
        });
        const secondsAfterPatient = lastInbound
          ? (Date.now() - lastInbound.createdAt.getTime()) / 1000
          : Infinity;

        if (secondsAfterPatient > 10) {
          await pauseAssistant(channel, handle, "Răspuns trimis din aplicația Meta").catch(
            (error) => console.warn("Could not pause the assistant:", error),
          );
        }
        continue;
      }

      // Meta retries webhook delivery on failure — skip anything already stored.
      if (event.message?.mid) {
        const seen = await prisma.socialMessage.findFirst({
          where: { metaMessageId: event.message.mid },
          select: { id: true },
        });
        if (seen) continue;
      }

      const text = eventText(event);
      const senderName = await resolveSenderName(channel, event.sender.id);

      await prisma.socialMessage.create({
        data: {
          channel,
          senderId: event.sender.id,
          senderName,
          direction: "in",
          body: text,
          media: eventImages(event),
          metaMessageId: event.message?.mid,
          pageId: entry.id,
        },
      });

      const captured = await captureLead({
        source: channel,
        reference: event.sender.id,
        name: senderName,
        message: text,
      });
      const conversation: ChatConversation = { channel, handle: event.sender.id };

      // Telegram no longer hears about every message — only about a chat a
      // person has to act on (see lib/lead-telegram.ts). The inbox shows the
      // rest as unread.
      //
      // Silence unless the assistant has been switched on for this channel and
      // this conversation. There is no fixed fallback here — these inboxes are
      // answered by a person today, and a bot chiming in beside them would be
      // worse than nothing.
      if (await shouldReply(channel, event.sender.id)) {
        let answered = false;
        try {
          const recent = await prisma.socialMessage.findMany({
            where: { channel, senderId: event.sender.id },
            orderBy: { createdAt: "desc" },
            take: 60,
            select: { direction: true, body: true, media: true, createdAt: true },
          });

          const answer = await assistantReply(
            recent.reverse().map((m) => ({
              role: m.direction === "in" ? ("user" as const) : ("assistant" as const),
              content: m.body,
              media: m.media,
              at: m.createdAt,
            })),
            null,
            { channel, handle: event.sender.id },
          );

          if (answer) {
            await sendSocialReply(channel, event.sender.id, answer);
            answered = true;
          }
        } catch (error) {
          console.error(`Assistant reply on ${channel} failed:`, error);
        }
        // Switched on, but nothing went out: the patient is now waiting on a person.
        if (!answered) {
          await setLeadFromChat(
            conversation,
            "urgent",
            "Asistentul nu a putut răspunde — pacientul așteaptă un răspuns.",
          );
        }
      } else if (captured?.created) {
        // Somebody new, in a conversation nobody answers automatically: the one
        // chat message reception has to hear about straight away. Once — the
        // messages after it are in the inbox.
        await notifyLead("nou", captured.lead, {
          why: "Asistentul nu răspunde în această conversație — scrieți-i din Mesaje.",
        });
      }
    }
  }

  return NextResponse.json({ ok: true });
}
