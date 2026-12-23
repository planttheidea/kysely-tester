// Scheme, then everything up to the path, then the database, then the query.
const CONNECTION_STRING = /^(postgres(?:ql)?:\/\/)([^/?#]*)(?:\/([^/?#]*))?(\?[^#]*)?$/;

/**
 * Checks a server URL without ever repeating it.
 *
 * Node's own invalid-URL error carries the whole input as a property, password
 * included, and vitest prints an error's properties. Everything handed to `pg`
 * passes through here first, so that error is never the one a run reports.
 */
export function assertConnectionString(connectionString: unknown): asserts connectionString is string {
  if (typeof connectionString !== 'string' || !isParseable(connectionString)) {
    throw new Error(
      'The Postgres connection string is not a valid `postgres://` URL. Its value is left out of this message because it may hold a password; check for characters in the user name or password that need percent-encoding.',
    );
  }
}

function isParseable(connectionString: string): boolean {
  const [, scheme, authority = '', database = '', query = ''] = CONNECTION_STRING.exec(connectionString) ?? [];

  if (scheme === undefined) {
    return false;
  }

  // A socket URL (`postgres://user@/db?host=/run/postgresql`) has no host, which
  // `pg` accepts and `URL` does not, so it is checked with one filled in.
  const host = authority === '' || authority.endsWith('@') ? `${authority}localhost` : authority;

  try {
    const { password, username } = new URL(`${scheme}${host}/${database}${query}`);

    // `pg` decodes these itself, and a stray `%` would fail there instead.
    decodeURIComponent(username);
    decodeURIComponent(password);

    return true;
  } catch {
    return false;
  }
}

/** Points a server URL at another database on the same server. */
export function withDatabase(connectionString: string, database: string): string {
  assertConnectionString(connectionString);

  return connectionString.replace(
    CONNECTION_STRING,
    (_match, scheme: string, authority: string, _database: string | undefined, query: string | undefined) =>
      `${scheme}${authority}/${encodeURIComponent(database)}${query ?? ''}`,
  );
}
