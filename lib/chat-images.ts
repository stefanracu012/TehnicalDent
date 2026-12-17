// Photos patients send in Messenger, Instagram and WhatsApp, fetched so the
// assistant can look at them.
//
// What is stored with a message is a reference, not the picture: Meta's CDN
// link for Messenger and Instagram, "wa:<media id>" for WhatsApp. Both expire
// on Meta's side, and a reference that no longer resolves simply means the
// assistant answers without the picture.

const WA_TOKEN = process.env.WHATSAPP_TOKEN || "";

const MAX_BYTES = 6 * 1024 * 1024;
const TIMEOUT_MS = 8000;
const TYPES = /^image\/(jpeg|png|webp|gif)$/;

/** Only Meta's own file hosts are fetched, whatever a stored reference says. */
function isMetaUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      /(^|\.)(fbcdn\.net|fbsbx\.com|cdninstagram\.com|facebook\.com)$/.test(u.hostname)
    );
  } catch {
    return false;
  }
}

/** The picture as a data: URL, or null when it cannot be had. */
export async function loadImage(ref: string): Promise<string | null> {
  try {
    let url = ref;
    let headers: Record<string, string> = {};

    if (ref.startsWith("wa:")) {
      const id = ref.slice(3);
      if (!WA_TOKEN || !/^\w+$/.test(id)) return null;
      headers = { Authorization: `Bearer ${WA_TOKEN}` };
      const meta = await fetch(`https://graph.facebook.com/v21.0/${id}`, {
        headers,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!meta.ok) return null;
      url = ((await meta.json()) as { url?: string }).url ?? "";
    }
    if (!isMetaUrl(url)) return null;

    const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!TYPES.test(type)) return null;
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_BYTES) return null;
    return `data:${type};base64,${bytes.toString("base64")}`;
  } catch (error) {
    console.warn("Could not load a chat image:", error instanceof Error ? error.message : error);
    return null;
  }
}
