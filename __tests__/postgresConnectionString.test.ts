import { inspect } from 'node:util';
import { assertConnectionString, withDatabase } from '../src/postgres/connectionString.js';

describe('withDatabase', () => {
  test.each([
    ['postgres://u:p@localhost:5432/app', 'postgres://u:p@localhost:5432/lease'],
    ['postgresql://localhost', 'postgresql://localhost/lease'],
    ['postgres://localhost/', 'postgres://localhost/lease'],
    ['postgres://u:p%40ss@localhost/app?sslmode=disable', 'postgres://u:p%40ss@localhost/lease?sslmode=disable'],
    ['postgres://u:p@/app?host=/run/postgresql', 'postgres://u:p@/lease?host=/run/postgresql'],
    ['postgres:///app?host=/run/postgresql', 'postgres:///lease?host=/run/postgresql'],
  ])('points %s at another database', (connectionString, expected) => {
    expect(withDatabase(connectionString, 'lease')).toBe(expected);
  });

  test('keeps a `$` in the password as it was', () => {
    expect(withDatabase('postgres://u:a$1$&b@localhost/app', 'lease')).toBe('postgres://u:a$1$&b@localhost/lease');
  });
});

describe('assertConnectionString', () => {
  test.each([
    'postgres://u:hunter2@localhost:notaport/app',
    'postgres://u:hunter2#x@localhost/app',
    'postgres://u:hunter2%@localhost/app',
    'mysql://u:hunter2@localhost/app',
    'host=localhost password=hunter2',
    '',
    undefined,
  ])('refuses %s without repeating the password', (connectionString) => {
    let thrown: unknown;

    try {
      assertConnectionString(connectionString);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(inspect(thrown, { depth: 10, showHidden: true })).not.toContain('hunter2');
  });
});
