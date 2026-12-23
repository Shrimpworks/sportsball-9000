// The production build ships THIRD_PARTY_NOTICES.txt at the site root. Checked on the static preview
// and on the Worker (`wrangler dev --local`, Workers Static Assets serving ../dist), which is how it is deployed.
import { expect, test } from '@playwright/test';
import { PREVIEW_PORT, RELAY_PORT } from '../playwright.config';

for (const [where, port] of [['vite preview', PREVIEW_PORT], ['Worker static assets', RELAY_PORT]] as const) {
  test(`${where} serves /THIRD_PARTY_NOTICES.txt`, async ({ request }) => {
    const res = await request.get(`http://127.0.0.1:${port}/THIRD_PARTY_NOTICES.txt`);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toMatch(/^text\/plain/);
    const text = await res.text();
    expect(text).toContain('Third-party software notices for Sportsball 9000');
    expect(text).toMatch(/^phaser \d+\.\d+\.\d+ +MIT$/m);
    expect(text).toMatch(/^eventemitter3 \d+\.\d+\.\d+ +MIT$/m);
    expect(text).toContain('Permission is hereby granted, free of charge');
  });
}
