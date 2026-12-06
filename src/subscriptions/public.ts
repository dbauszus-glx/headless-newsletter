import { setImmediate } from 'node:timers/promises';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { AuthEnv } from '../auth/middleware.js';
import { defaultConsentVersion } from './config.js';
import type { SubscriptionSettings } from './config.js';
import { escapeHtml } from './email.js';
import type { EmailProvider } from './email.js';
import { linkToken, subscribeSchema } from './input.js';
import type { Lifecycle } from './lifecycle.js';

export const subscribePath = '/api/v1/subscribe';
export const confirmPath = '/api/v1/confirm';
export const unsubscribePath = '/api/v1/unsubscribe';
export const oneClickPath = `${unsubscribePath}/one-click`;

type PublicContext = Context<AuthEnv>;

function isForm(c: PublicContext) {
  const contentType = c.req
    .header('Content-Type')
    ?.split(';')[0]
    ?.trim()
    .toLowerCase();
  return (
    contentType === 'application/x-www-form-urlencoded' ||
    contentType === 'multipart/form-data'
  );
}

async function readInput(c: PublicContext, formOnly = false): Promise<unknown> {
  if (isForm(c)) {
    const entries = await c.req.formData().catch(() => null);
    if (!entries || [...entries.keys()].length !== new Set(entries.keys()).size)
      return null;
    return Object.fromEntries(entries);
  }
  if (
    !formOnly &&
    c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() ===
      'application/json'
  ) {
    return c.req.json().catch(() => null);
  }
  return null;
}

function page(
  message: string,
  form?: { token: string; action: string; label: string },
) {
  const controls = form
    ? `<form method="post" action="${form.action}"><input type="hidden" name="token" value="${escapeHtml(form.token)}"><button type="submit">${form.label}</button></form>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Newsletter subscription</title></head><body><main><h1>Newsletter subscription</h1><p>${escapeHtml(message)}</p>${controls}</main></body></html>`;
}

function result(
  c: PublicContext,
  message: string,
  status: 200 | 202,
  html = isForm(c),
) {
  return html ? c.html(page(message), status) : c.json({ message }, status);
}

function problem(
  c: PublicContext,
  code: string,
  message: string,
  status: 400 | 413 | 429 | 503,
  html = isForm(c),
) {
  return html
    ? c.html(page(message), status)
    : c.json({ error: { code, message, requestId: c.var.requestId } }, status);
}

function queryToken(c: PublicContext) {
  const tokens = c.req.queries('token') ?? [];
  return tokens.length === 1
    ? linkToken.safeParse(tokens[0])
    : linkToken.safeParse(undefined);
}

const linkBody = z.strictObject({ token: linkToken });
const oneClickBody = z.strictObject({
  'List-Unsubscribe': z.literal('One-Click'),
});
const acceptedMessage =
  'If this request can be processed, check your inbox to confirm your subscription.';
const unsubscribeMessage =
  'If this link is valid, the subscription has been unsubscribed.';

export function registerPublicSubscriptionRoutes(
  app: Hono<AuthEnv>,
  lifecycle: Lifecycle | undefined,
  provider: EmailProvider | undefined,
  settings: SubscriptionSettings | undefined,
  waitUntil?: (work: Promise<void>) => void,
) {
  const limited = bodyLimit({
    maxSize: settings?.SUBSCRIPTION_MAX_BODY_BYTES ?? 16384,
    onError: (c) =>
      problem(c, 'BODY_TOO_LARGE', 'Request body is too large.', 413),
  });
  app.use('*', async (c, next) => {
    if (
      [subscribePath, confirmPath, unsubscribePath, oneClickPath].includes(
        c.req.path,
      )
    ) {
      c.header('Cache-Control', 'no-store');
    }
    await next();
  });

  async function budget(
    c: PublicContext,
    action: 'subscribe' | 'confirm' | 'unsubscribe',
    html = isForm(c),
  ) {
    if (!lifecycle)
      return problem(
        c,
        'NOT_READY',
        'Subscription service is unavailable.',
        503,
        html,
      );
    const limit =
      action === 'subscribe'
        ? (settings?.SUBSCRIPTION_REQUESTS_PER_HOUR ?? 100)
        : (settings?.SUBSCRIPTION_ACTIONS_PER_MINUTE ?? 240);
    if (!(await lifecycle.takeBudget(action, limit))) {
      c.header('Retry-After', action === 'subscribe' ? '3600' : '60');
      return problem(
        c,
        'RATE_LIMITED',
        'Too many requests. Try again later.',
        429,
        html,
      );
    }
  }

  app.post(subscribePath, limited, async (c) => {
    const raw = await readInput(c);
    const fields =
      isForm(c) && raw && typeof raw === 'object' && !Array.isArray(raw)
        ? {
            ...raw,
            ...('consent' in raw && {
              consent: raw.consent === 'true' || raw.consent === 'on',
            }),
            ...('source' in raw && raw.source === '' && { source: undefined }),
          }
        : raw;
    const input = subscribeSchema.safeParse(fields);
    if (!input.success)
      return problem(
        c,
        'INVALID_INPUT',
        'Provide a valid email address and explicit consent.',
        400,
      );
    if (
      !provider ||
      !lifecycle ||
      !settings?.SUBSCRIPTION_SENDER ||
      !settings.SUBSCRIPTION_ORGANISATION ||
      !settings.SUBSCRIPTION_PUBLIC_BASE_URL
    ) {
      return problem(
        c,
        'NOT_READY',
        'Subscription service is unavailable.',
        503,
      );
    }
    const rejected = await budget(c, 'subscribe');
    if (rejected) return rejected;
    const options = {
      sender: settings.SUBSCRIPTION_SENDER,
      organisation: settings.SUBSCRIPTION_ORGANISATION,
      baseUrl: settings.SUBSCRIPTION_PUBLIC_BASE_URL,
      confirmationHours: settings.SUBSCRIPTION_CONFIRMATION_HOURS ?? 24,
      cooldownSeconds: settings.SUBSCRIPTION_COOLDOWN_SECONDS ?? 900,
      consentVersion:
        settings.SUBSCRIPTION_CONSENT_VERSION ?? defaultConsentVersion,
    };
    const requestId = c.var.requestId;
    // Use the same path for every accepted request. Address-dependent database
    // work and provider delivery both start off the response path.
    const work = setImmediate()
      .then(() => lifecycle.requestSubscription(input.data, options, provider))
      .catch(() => {
        console.error(
          JSON.stringify({ event: 'subscription_request_failed', requestId }),
        );
      });
    waitUntil?.(work);
    return result(c, acceptedMessage, 202);
  });

  app.get(confirmPath, (c) => {
    const parsed = queryToken(c);
    return parsed.success
      ? c.html(
          page('Confirm that you want to receive this newsletter.', {
            action: confirmPath,
            label: 'Confirm subscription',
            token: parsed.data,
          }),
        )
      : problem(
          c,
          'INVALID_INPUT',
          'This confirmation link is invalid.',
          400,
          true,
        );
  });

  app.post(confirmPath, limited, async (c) => {
    const parsed = linkBody.safeParse(await readInput(c));
    if (!parsed.success)
      return problem(
        c,
        'INVALID_INPUT',
        'This confirmation link is invalid.',
        400,
      );
    const rejected = await budget(c, 'confirm');
    if (rejected) return rejected;
    return (await lifecycle?.confirm(parsed.data.token))
      ? result(c, 'Subscription confirmed.', 200)
      : problem(
          c,
          'INVALID_INPUT',
          'This confirmation link is invalid or has expired.',
          400,
        );
  });

  app.get(unsubscribePath, (c) => {
    const parsed = queryToken(c);
    return parsed.success
      ? c.html(
          page('Unsubscribe from this newsletter.', {
            action: unsubscribePath,
            label: 'Unsubscribe',
            token: parsed.data,
          }),
        )
      : problem(
          c,
          'INVALID_INPUT',
          'This unsubscribe link is invalid.',
          400,
          true,
        );
  });

  async function processUnsubscribe(
    c: PublicContext,
    value: string,
    html = isForm(c),
  ) {
    if (!lifecycle)
      return problem(
        c,
        'NOT_READY',
        'Subscription service is unavailable.',
        503,
        html,
      );
    // Check and apply a valid capability before consulting the shared miss budget.
    // The digest lookup is indexed and a replay performs no state change.
    if (!(await lifecycle.unsubscribe(value))) {
      const rejected = await budget(c, 'unsubscribe', html);
      if (rejected) return rejected;
    }
    return result(c, unsubscribeMessage, 200, html);
  }

  app.post(unsubscribePath, limited, async (c) => {
    const parsed = linkBody.safeParse(await readInput(c));
    if (!parsed.success)
      return problem(
        c,
        'INVALID_INPUT',
        'This unsubscribe link is invalid.',
        400,
      );
    return processUnsubscribe(c, parsed.data.token);
  });

  app.post(oneClickPath, limited, async (c) => {
    const parsed = queryToken(c);
    if (
      !parsed.success ||
      !oneClickBody.safeParse(await readInput(c, true)).success
    ) {
      return problem(
        c,
        'INVALID_INPUT',
        'A valid one-click unsubscribe request is required.',
        400,
        false,
      );
    }
    return processUnsubscribe(c, parsed.data, false);
  });
}
