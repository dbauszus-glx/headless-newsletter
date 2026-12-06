export interface TransactionalEmail {
  to: string;
  from: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
}

export type DeliveryOutcome =
  | { status: 'accepted'; messageId: string }
  | { status: 'definitive_failure' }
  | { status: 'ambiguous' };

export interface EmailProvider {
  // Report definitive failure only when the provider could not have accepted the message.
  send(email: TransactionalEmail): Promise<DeliveryOutcome>;
}

export function createMemoryEmailProvider() {
  const messages: TransactionalEmail[] = [];
  return {
    messages,
    async send(email: TransactionalEmail): Promise<DeliveryOutcome> {
      if (messages.length === 100) messages.shift();
      messages.push(email);
      return { status: 'accepted', messageId: crypto.randomUUID() };
    },
  };
}

export function escapeHtml(value: string) {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        character
      ] ?? character,
  );
}

export function confirmationEmail(
  options: {
    organisation: string;
    sender: string;
    baseUrl: string;
    confirmationHours: number;
  },
  recipient: string,
  confirmationToken: string,
  unsubscribeToken: string,
): TransactionalEmail {
  const confirm = new URL('/api/v1/confirm', options.baseUrl);
  const unsubscribe = new URL('/api/v1/unsubscribe', options.baseUrl);
  confirm.searchParams.set('token', confirmationToken);
  unsubscribe.searchParams.set('token', unsubscribeToken);
  const intro = `Confirm your subscription to ${options.organisation} within ${options.confirmationHours} hours.`;
  const ignore =
    'If you did not request this subscription, you can ignore this message.';
  return {
    to: recipient,
    from: options.sender,
    subject: `Confirm your subscription to ${options.organisation}`,
    text: `${intro}\n\n${confirm}\n\n${ignore}\n\nUnsubscribe: ${unsubscribe}`,
    html: `<p>${escapeHtml(intro)}</p><p><a href="${escapeHtml(confirm.href)}">Confirm subscription</a></p><p>${ignore}</p><p><a href="${escapeHtml(unsubscribe.href)}">Unsubscribe</a></p>`,
  };
}
