// A mutable stand-in for $env/dynamic/private in tests. A test file mocks the
// module with vi.mock('$env/dynamic/private', () => import('$lib/server/testEnv'))
// and sets values on the imported `env`.
export const env: Record<string, string | undefined> = {};
