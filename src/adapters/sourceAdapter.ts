import { readFile } from 'node:fs/promises';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import type { Source } from '../types/domain';
import type { BrowserWorker } from '../browser/worker';

export interface QuoteSourceAdapter {
  fetchRaw(
    source: Source
  ): Promise<{ text: string; fetchModeUsed: 'direct' | 'browser' }>;
}

const SKIPPED_TAGS = new Set([
  'head',
  'script',
  'style',
  'noscript',
  'nav',
  'header',
  'footer',
  'template'
]);

/** The readable text of a page. Uses a list instead of recursion, so a hostile page cannot overflow the stack. */
export const htmlToText = (html: string): string => {
  const parts: string[] = [];
  const pending: DefaultTreeAdapterTypes.Node[] = [parse(html)];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if ('value' in node) {
      parts.push(node.value);
    } else if ('childNodes' in node && !SKIPPED_TAGS.has(node.nodeName)) {
      for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
        pending.push(node.childNodes[i]);
      }
    }
  }
  return parts.join('').replace(/\s+/g, ' ').trim();
};

export class DefaultQuoteSourceAdapter implements QuoteSourceAdapter {
  public constructor(private readonly browserWorker: BrowserWorker) {}

  async fetchRaw(
    source: Source
  ): Promise<{ text: string; fetchModeUsed: 'direct' | 'browser' }> {
    if (source.source_type === 'local_text') {
      const text = await readFile(source.url_or_path, 'utf8');
      return { text, fetchModeUsed: 'direct' };
    }

    const preferBrowser = source.fetch_mode === 'browser';
    if (!preferBrowser) {
      try {
        const response = await fetch(source.url_or_path);
        if (!response.ok) {
          throw new Error(`http_${response.status}`);
        }
        const body = await response.text();
        return { text: htmlToText(body), fetchModeUsed: 'direct' };
      } catch (error) {
        if (source.fetch_mode === 'direct') {
          throw error;
        }
      }
    }

    try {
      await this.browserWorker.open(source.url_or_path);
      await this.browserWorker.waitForReady();
      return {
        text: await this.browserWorker.extractText(),
        fetchModeUsed: 'browser'
      };
    } finally {
      await this.browserWorker.close();
    }
  }
}
