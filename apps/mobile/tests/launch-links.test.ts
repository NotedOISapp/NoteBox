import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PUBLIC_LINKS, SUPPORT_EMAIL } from '@/config/publicLinks';

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('DuoTap-owned public launch links', () => {
  it('uses the approved NoteBox product subdomain and support mailbox', () => {
    expect(PUBLIC_LINKS).toEqual({
      home: 'https://notebox.duotap.app',
      privacy: 'https://notebox.duotap.app/privacy',
      terms: 'https://notebox.duotap.app/terms',
      support: 'https://notebox.duotap.app/support',
    });
    expect(SUPPORT_EMAIL).toBe('support@duotap.app');
  });

  it('does not ship unavailable notebox.app web links', () => {
    for (const relativePath of ['src/app/profile.tsx', 'src/components/paywall.tsx']) {
      const source = fs.readFileSync(path.join(mobileRoot, relativePath), 'utf8');
      expect(source).not.toContain('https://notebox.app');
      expect(source).toContain('PUBLIC_LINKS');
    }
    expect(fs.readFileSync(path.join(mobileRoot, 'src/app/profile.tsx'), 'utf8')).toContain('PUBLIC_LINKS.support');
  });
});
