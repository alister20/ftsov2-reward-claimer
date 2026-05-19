import { getConfig, getNetworks } from "./config";
import { log } from "./logger";

function webhookUrl(): string | undefined {
  for (const network of getNetworks()) {
    const url = getConfig(network).notifyWebhookUrl;
    if (url) {
      return url;
    }
  }
  return undefined;
}

export async function notify(level: "info" | "error", text: string): Promise<void> {
  const url = webhookUrl();
  if (!url) {
    return;
  }
  const payload = {
    text,
    content: text,
    level,
    source: "ftsov2-reward-claimer",
    timestamp: new Date().toISOString(),
  };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      log.warn(`Notification webhook returned HTTP ${res.status}`);
    }
  } catch (error) {
    log.warn(`Notification webhook failed: ${String(error)}`);
  }
}
