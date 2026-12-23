import { chromium, type Browser, type Page } from 'playwright-core';
import type { BrowserWorker } from './worker';

export interface PlaywrightWorkerOptions {
  headless: boolean;
  navigationTimeoutMs: number;
}

/** Reads pages that need JavaScript, using a locally installed Chrome. */
export class PlaywrightWorker implements BrowserWorker {
  private browser: Browser | null = null;
  private page: Page | null = null;

  public constructor(private readonly options: PlaywrightWorkerOptions) {}

  async open(url: string): Promise<void> {
    if (!this.browser) {
      this.browser = await chromium.launch({
        channel: 'chrome',
        headless: this.options.headless
      });
      this.page = await this.browser.newPage();
    }
    await this.requirePage().goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: this.options.navigationTimeoutMs
    });
  }

  async waitForReady(): Promise<void> {
    const page = this.requirePage();
    try {
      await page.waitForLoadState('networkidle', {
        timeout: this.options.navigationTimeoutMs
      });
    } catch {
      await page.waitForLoadState('load', {
        timeout: this.options.navigationTimeoutMs
      });
    }
  }

  async extractHTML(): Promise<string> {
    return this.requirePage().content();
  }

  async extractText(): Promise<string> {
    return this.requirePage().locator('body').innerText();
  }

  async close(): Promise<void> {
    const browser = this.browser;
    this.browser = null;
    this.page = null;
    await browser?.close();
  }

  private requirePage(): Page {
    if (!this.page) {
      throw new Error('browser_worker_not_open');
    }
    return this.page;
  }
}
