import { expect, it } from 'vitest';
import { htmlToText } from '../src/adapters/sourceAdapter';

it('keeps the readable text and drops menus, scripts and styles', () => {
  const page =
    '<html><head><title>T</title><style>a{}</style></head><body><nav>Menu</nav><p>Be &amp; do.</p>\n<script>x()</script><p>Go <b>on</b>.</p><footer>F</footer></body></html>';
  expect(htmlToText(page)).toBe('Be & do. Go on.');
});

it('handles a very deeply nested page', () => {
  expect(htmlToText(`${'<div>'.repeat(20_000)}deep`)).toBe('deep');
});
