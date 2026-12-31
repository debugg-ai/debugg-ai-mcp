/**
 * Integration test setup
 * Configures environment and globals for integration tests
 */

// Configure test environment
process.env.NODE_ENV = 'test';
process.env.ENVIRONMENT = 'local';

// Integration tests talk to a backend, so the caller has to name a local one. No fallback key.
if (!process.env.DEBUGGAI_API_URL) {
  throw new Error('Set DEBUGGAI_API_URL (a local backend) and DEBUGGAI_API_KEY to run integration tests.');
}
