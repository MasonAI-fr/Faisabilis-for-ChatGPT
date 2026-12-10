import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { Webhook } from "standardwebhooks";
import type { EventSubscription } from "../store.js";

export const maxWebhookBytes = 256 * 1024;
const timeoutMs = 10_000;
const maxChallengeBytes = 4096;

export const callbackErrorReasons = [
  "invalid_arguments", "invalid_event", "invalid_delivery", "invalid_secret", "invalid_url", "invalid_refresh",
  "unknown_run", "challenge_failed", "timeout", "dns_failed", "non_public_address", "connection_failed", "payload_too_large",
] as const;

export class CallbackError extends Error {
  constructor(readonly reason: (typeof callbackErrorReasons)[number], readonly retryable = false) {
    super("CallbackEndpointError");
  }
}

export function sameValue(first: string, second: string): boolean {
  return timingSafeEqual(createHash("sha256").update(first).digest(), createHash("sha256").update(second).digest());
}

export function signingSecret(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("whsec_") || value.length > 94) {
    throw new CallbackError("invalid_secret");
  }
  const encoded = value.slice(6);
  const key = Buffer.from(encoded, "base64");
  const canonical = key.toString("base64");
  if (key.length < 24 || key.length > 64 || (encoded !== canonical && encoded !== canonical.replace(/=+$/, ""))) {
    throw new CallbackError("invalid_secret");
  }
  return `whsec_${canonical}`;
}

export function callbackUrl(value: string): URL {
  const url = URL.parse(value);
  if (!url || !/^https:\/\//i.test(value) || url.protocol !== "https:" || url.username || url.password || value.includes("#")) {
    throw new CallbackError("invalid_url");
  }
  return url;
}

const nonPublic = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) nonPublic.addSubnet(address, prefix, "ipv4");

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  nonPublic.addSubnet(address, prefix, "ipv6");
}

function publicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !nonPublic.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !nonPublic.check(address, "ipv6");
}

type WebhookTarget = { url: URL; address: string; host: string };
type WebhookReply = { status: number; challenge?: string };

export type WebhookPost = (
  target: WebhookTarget, body: Uint8Array, headers: Record<string, string>, signal: AbortSignal, verification: boolean,
) => Promise<WebhookReply>;

type HostLookup = (hostname: string) => Promise<{ address: string }[]>;

const postHttps: WebhookPost = ({ url, address, host }, body, headers, signal, verification) => {
  return new Promise((resolve, reject) => {
    const outbound = request({
      hostname: address, port: url.port || 443, servername: isIP(host) ? undefined : host,
      path: url.pathname + url.search, signal, agent: false, method: "POST",
      headers: { ...headers, Host: url.host, "Content-Length": String(body.byteLength) },
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (!verification || status < 200 || status >= 300) {
        resolve({ status });
        response.destroy();
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxChallengeBytes) {
          reject(new CallbackError("challenge_failed"));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        let challenge: unknown;
        try {
          challenge = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.challenge;
        } catch {
          // The verifier rejects a missing echo.
        }
        resolve({ status, challenge: typeof challenge === "string" ? challenge : undefined });
      });
    });
    outbound.on("error", reject);
    outbound.end(body);
  });
};

type Destination = Pick<EventSubscription, "id" | "url" | "secret">;

export class WebhookClient {
  constructor(
    private readonly resolveHost: HostLookup = (host) => lookup(host, { all: true }),
    private readonly post: WebhookPost = postHttps,
    private readonly now = Date.now,
  ) {}

  private async target(url: URL, signal: AbortSignal): Promise<WebhookTarget> {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    let addresses: { address: string }[];
    try {
      addresses = isIP(host) ? [{ address: host }] : await Promise.race([
        this.resolveHost(host),
        new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
      ]);
    } catch {
      throw new CallbackError(signal.aborted ? "timeout" : "dns_failed", true);
    }
    if (!addresses[0]) throw new CallbackError("dns_failed", true);
    if (addresses.some(({ address }) => !publicAddress(address))) throw new CallbackError("non_public_address");
    // Only this validated IP is dialed. The original DNS name is still sent for TLS and HTTP.
    return { url, address: addresses[0].address, host: host.replace(/\.$/, "") };
  }

  async check(url: string): Promise<void> {
    await this.target(callbackUrl(url), AbortSignal.timeout(timeoutMs));
  }

  async verify(destination: Destination): Promise<void> {
    const challenge = randomBytes(32).toString("base64url");
    const body = Buffer.from(JSON.stringify({ type: "verification", challenge }));
    const result = await this.send(destination, `msg_verification_${randomUUID()}`, body, true);
    if (result.status < 200 || result.status >= 300 || !result.challenge || !sameValue(challenge, result.challenge)) {
      throw new CallbackError("challenge_failed");
    }
  }

  async send(
    destination: Destination, eventId: string, body: Uint8Array, verification = false,
    rotation?: { secret: string; until: number },
  ): Promise<WebhookReply> {
    if (body.byteLength > maxWebhookBytes) throw new CallbackError("payload_too_large");
    const signal = AbortSignal.timeout(timeoutMs);
    const target = await this.target(callbackUrl(destination.url), signal);
    const signedAt = new Date(this.now());
    const signatures = [new Webhook(destination.secret).sign(eventId, signedAt, body)];
    if (rotation && signedAt.getTime() < rotation.until) signatures.push(new Webhook(rotation.secret).sign(eventId, signedAt, body));
    try {
      return await this.post(target, body, {
        "Content-Type": "application/json",
        "webhook-id": eventId,
        "webhook-timestamp": String(Math.floor(signedAt.getTime() / 1000)),
        "webhook-signature": signatures.join(" "),
        "X-MCP-Subscription-Id": destination.id,
      }, signal, verification);
    } catch (error) {
      if (error instanceof CallbackError) throw error;
      throw new CallbackError(signal.aborted ? "timeout" : "connection_failed", true);
    }
  }
}
