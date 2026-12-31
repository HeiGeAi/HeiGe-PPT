import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Give each test an isolated writable profile, even when a debug port is reused.
export function testProfile() {
  const profile = mkdtempSync(join(tmpdir(), 'heige-presenter-'));
  process.once('exit', () => {
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { console.warn('Could not remove the test profile:', error.message); }
  });
  return profile;
}
