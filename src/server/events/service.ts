import { createHash } from "node:crypto";
import { z } from "zod";
import { EngineError, type EngineClient } from "../engine.js";
import { logEventDelivery } from "../mcp-log.js";
import type { EventSubscription, StoredEvent, Store } from "../store.js";
import { eventArguments, eventName, subscriptionId } from "./definitions.js";
import { buildTerminalEvent } from "./study.js";
import { CallbackError, callbackUrl, signingSecret, WebhookClient } from "./webhook.js";

const watchIntervalMs = 15_000;
const subscriptionLifetimeMs = 24 * 60 * 60_000;
const verificationCacheMs = 5 * 60_000;

const identityParams = z.object({ name: z.unknown().optional(), arguments: z.unknown().optional(), delivery: z.unknown().optional() });
const deliveryParams = z.object({ mode: z.literal("webhook"), url: z.string(), secret: z.unknown().optional() });
const refreshParams = z.object({ ttlMs: z.int().positive().nullish(), cursor: z.string().nullish() });

function readIdentity(input: unknown, principal: string) {
  const params = identityParams.safeParse(input);
  if (!params.success) throw new CallbackError("invalid_arguments");
  const name = eventName.safeParse(params.data.name);
  if (!name.success) throw new CallbackError("invalid_event");
  const args = eventArguments.safeParse(params.data.arguments === undefined ? {} : params.data.arguments);
  if (!args.success) throw new CallbackError("invalid_arguments");
  const delivery = deliveryParams.safeParse(params.data.delivery);
  if (!delivery.success) throw new CallbackError("invalid_delivery");
  const url = callbackUrl(delivery.data.url).href;
  return {
    id: subscriptionId(principal, url, name.data, args.data), principal, name: name.data, url,
    run_id: args.data.run_id ?? null, secret: delivery.data.secret,
  };
}

export class StudyEvents {
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private readonly observations = new Map<string, Promise<StoredEvent | undefined>>();
  private readonly verifications = new Map<string, { until: number; pending: Promise<void> }>();

  constructor(
    private readonly store: Store,
    private readonly engine: EngineClient,
    private readonly publicUrl: URL,
    private readonly logPath: string,
    private readonly now = Date.now,
    private readonly webhook = new WebhookClient(undefined, undefined, now),
  ) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const watch = () => this.background(this.scan());
    this.timer = setInterval(watch, watchIntervalMs).unref();
    watch();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private background(task: Promise<unknown>): void {
    void task.catch(() => console.error("Faisabilis could not process study events."));
  }

  private async verify(subscription: EventSubscription, now: number): Promise<void> {
    const key = createHash("sha256").update(JSON.stringify([subscription.principal, subscription.url, subscription.secret]))
      .digest("hex");
    for (const [entryKey, entry] of this.verifications) {
      if (entry.until <= now) this.verifications.delete(entryKey);
    }
    const cached = this.verifications.get(key);
    if (cached) {
      await cached.pending;
      await this.webhook.check(subscription.url);
      return;
    }
    const entry = { until: now + verificationCacheMs, pending: this.webhook.verify(subscription) };
    this.verifications.set(key, entry);
    try {
      await entry.pending;
      entry.until = this.now() + verificationCacheMs;
    } catch (error) {
      if (this.verifications.get(key) === entry) this.verifications.delete(key);
      throw error;
    }
  }

  async subscribe(principal: string, input: unknown) {
    const identity = readIdentity(input, principal);
    const secret = signingSecret(identity.secret);
    const refresh = refreshParams.safeParse(input);
    if (!refresh.success) throw new CallbackError("invalid_refresh");
    const study = identity.run_id === null ? undefined : this.store.lookupStudy({ run_id: identity.run_id });
    if (identity.run_id !== null && !study) throw new CallbackError("unknown_run");

    const now = this.now();
    const duration = Math.min(refresh.data.ttlMs ?? subscriptionLifetimeMs, subscriptionLifetimeMs);
    const subscription = { ...identity, secret, expires_at: now + duration };
    await this.verify(subscription, now);
    const verifiedAt = this.now();
    subscription.expires_at = verifiedAt + duration;
    this.store.saveSubscription(subscription, verifiedAt);

    if (study) {
      // Release the MCP reply before any engine work or event delivery.
      setImmediate(() => this.background(this.observeAndDeliver(study)));
    }
    return { id: identity.id, refreshBefore: new Date(subscription.expires_at).toISOString(), cursor: null, truncated: false };
  }

  unsubscribe(principal: string, input: unknown): void {
    const { id } = readIdentity(input, principal);
    this.store.deactivateSubscription(id, principal);
  }

  async scan(): Promise<void> {
    if (this.stopped) return;
    const results = await Promise.allSettled([
      this.deliverDue(), ...this.store.studiesWithoutEvents().map((study) => this.observeAndDeliver(study)),
    ]);
    if (results.some((result) => result.status === "rejected")) throw new Error("Study event processing failed.");
  }

  private async observeAndDeliver(study: NonNullable<ReturnType<Store["lookupStudy"]>>): Promise<void> {
    if (this.stopped) return;
    const event = await this.observe(study);
    if (event) await this.deliverDue(event.event_id);
  }

  private observe(study: NonNullable<ReturnType<Store["lookupStudy"]>>): Promise<StoredEvent | undefined> {
    const stored = this.store.eventForRun(study.run_id);
    if (stored) return Promise.resolve(stored);
    const ongoing = this.observations.get(study.run_id);
    if (ongoing) return ongoing;

    const quote = this.store.quote(study.quote_id);
    if (!quote) throw new Error("A tracked study lost its stored plot.");
    const pending = this.engine.run(study.run_id).then(async (run) => {
      if (this.stopped) return;
      if (run.run_uuid !== study.run_id || run.project_id !== study.project_id) throw new EngineError("invalid_response");
      this.store.refreshRun(run);
      const event = await buildTerminalEvent(run, study, quote, this.engine, this.publicUrl, this.now);
      return event && !this.stopped ? this.store.recordEvent(event, this.now()) : undefined;
    }).finally(() => this.observations.delete(study.run_id));
    this.observations.set(study.run_id, pending);
    return pending;
  }

  private async deliverDue(eventId?: string): Promise<number> {
    if (this.stopped) return 0;
    const jobs = this.store.claimDeliveries(this.now(), eventId);
    const results = await Promise.all(jobs.map(async (job) => {
      let status: number | null = null;
      let retryable: boolean;
      const rotation = job.previous_secret && job.rotation_until !== null
        ? { secret: job.previous_secret, until: job.rotation_until } : undefined;
      try {
        const reply = await this.webhook.send({ id: job.subscription_id, url: job.url, secret: job.secret },
          job.event_id, job.body, false, rotation);
        status = reply.status;
        retryable = status >= 500 && status < 600;
      } catch (error) {
        retryable = error instanceof CallbackError && error.retryable;
      }
      try {
        return !this.stopped && this.store.finishDelivery(job, this.now(), status, retryable);
      } finally {
        await logEventDelivery(this.logPath, job, status);
      }
    }));
    return results.filter(Boolean).length;
  }

  async replay(runId: string) {
    const study = this.store.lookupStudy({ run_id: runId });
    if (!study) return { status: "run_not_found" } as const;
    const event = await this.observe(study);
    if (!event) return { status: "not_finished" } as const;

    const delivered = await this.deliverDue(event.event_id);
    const counts = this.store.eventDeliveryCounts(event.event_id, this.now());
    const status = counts.pending > 0 ? "pending" : delivered > 0 ? "delivered"
      : counts.delivered > 0 ? "already_delivered" : counts.failed > 0 ? "failed" : "no_subscribers";
    return { status, eventId: event.event_id, ...counts };
  }
}
