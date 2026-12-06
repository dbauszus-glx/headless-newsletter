import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { ConfigurationError, readConfig } from '../config.js';
import { createPostgresDatabase } from '../db/database.js';
import {
  credentialInputSchema,
  credentialPageQuery,
  createCredentialRepository,
  expirationSchema,
} from './credentials.js';

const usage = `Usage:
  npm run credentials -- create --name NAME --scopes SCOPE[,SCOPE...] --expires-at ISO_TIMESTAMP
  npm run credentials -- list [--after UUID] [--limit N] [--status active|revoked|expired]
  npm run credentials -- revoke --id UUID
  npm run credentials -- rotate --id UUID --expires-at ISO_TIMESTAMP`;

const commands = z.discriminatedUnion('command', [
  z.strictObject({
    command: z.literal('create'),
    ...credentialInputSchema.shape,
  }),
  z.strictObject({ command: z.literal('list'), ...credentialPageQuery.shape }),
  z.strictObject({ command: z.literal('revoke'), id: z.uuid() }),
  z.strictObject({
    command: z.literal('rotate'),
    id: z.uuid(),
    expiresAt: expirationSchema,
  }),
]);

function parseCommand() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        name: { type: 'string', multiple: true },
        scopes: { type: 'string', multiple: true },
        'expires-at': { type: 'string', multiple: true },
        id: { type: 'string', multiple: true },
        after: { type: 'string', multiple: true },
        limit: { type: 'string', multiple: true },
        status: { type: 'string', multiple: true },
      },
    });
    if (
      positionals.length !== 1 ||
      Object.values(values).some((value) => value.length !== 1)
    )
      return null;
    const {
      name,
      scopes,
      'expires-at': expiresAt,
      id,
      after,
      limit,
      status,
    } = values;
    const command = commands.safeParse({
      command: positionals[0],
      ...(name && { name: name[0] }),
      ...(scopes && {
        scopes: scopes[0]?.split(',').map((scope) => scope.trim()),
      }),
      ...(expiresAt && { expiresAt: expiresAt[0] }),
      ...(id && { id: id[0] }),
      ...(after && { after: after[0] }),
      ...(limit && { limit: limit[0] }),
      ...(status && { status: status[0] }),
    });
    return command.success ? command.data : null;
  } catch {
    return null;
  }
}

async function main() {
  const args = parseCommand();
  if (!args) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  const { DATABASE_URL_DIRECT } = readConfig(process.env);
  if (!DATABASE_URL_DIRECT)
    throw new ConfigurationError(
      'DATABASE_URL_DIRECT is required for credential administration.',
    );
  const db = createPostgresDatabase({
    connectionString: DATABASE_URL_DIRECT,
    max: 1,
  });
  const credentials = createCredentialRepository(db);
  const requestId = randomUUID();
  const context = { actorId: null, requestId };

  try {
    switch (args.command) {
      case 'create': {
        const created = await credentials.create(args, context);
        if (!created) throw new Error('Creation failed.');
        console.info(JSON.stringify(created));
        break;
      }
      case 'list': {
        const page = await credentials.list(context, args);
        if (!page) {
          console.error('Invalid credential cursor.');
          process.exitCode = 1;
        } else {
          console.info(JSON.stringify(page));
        }
        break;
      }
      case 'revoke':
        if (!(await credentials.revoke(args.id, context))) {
          await credentials.audit(
            context,
            'credentials.revoke',
            'denied',
            args.id,
          );
          console.error('Credential was missing or already revoked.');
          process.exitCode = 1;
        } else {
          console.info(JSON.stringify({ id: args.id, revoked: true }));
        }
        break;
      case 'rotate': {
        const rotated = await credentials.rotate(
          args.id,
          args.expiresAt,
          requestId,
        );
        if (!rotated) {
          await credentials.audit(
            context,
            'credentials.rotate',
            'denied',
            args.id,
          );
          console.error('Credential was missing, expired or revoked.');
          process.exitCode = 1;
        } else {
          console.info(JSON.stringify(rotated));
        }
        break;
      }
    }
  } finally {
    await db.close();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof ConfigurationError
      ? error.message
      : 'Credential command failed. Check the database connection, privileges and migration status.',
  );
  process.exitCode = 1;
});
