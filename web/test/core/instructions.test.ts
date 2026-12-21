// Runs protocol/vectors/instructions.json against web/src/core/instructions.ts (every case, Mac and browser fills), and
// checks the real template still holds the check paragraph exactly once, so a template edit can't break the browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readJson, repo } from '../lib/repo.ts';
import type { VectorFile } from '../lib/vectors.ts';
import { AGENT_INSTRUCTIONS_TEMPLATE, BROWSER_CHECK_PARAGRAPH, MAC_CHECK_PARAGRAPH, browserFill, macFill } from '../../src/core/instructions.ts';

interface InstructionsCase {
  id: string; name: string;
  input: { variant: 'mac' | 'browser'; template: string; pdfName: string; helperPath: string; folderPath: string };
  expect: { text: string } | { error: 'no-check-paragraph' };
}
const vectors = readJson<VectorFile<InstructionsCase> & { checkParagraph: { mac: string; browser: string } }>('protocol/vectors/instructions.json');

for (const c of vectors.cases) {
  test(`${c.id}: ${c.name}`, () => {
    const { variant, template, pdfName, helperPath, folderPath } = c.input;
    let got: InstructionsCase['expect'];
    try {
      got = { text: variant === 'mac' ? macFill(template, pdfName, helperPath, folderPath) : browserFill(template, pdfName) };
    } catch (e) {
      got = { error: (e as Error).message as 'no-check-paragraph' };
    }
    assert.deepEqual(got, c.expect);
  });
}

test('both check paragraphs are the vectors\' and PROTOCOL.md\'s, exactly', () => {
  assert.equal(MAC_CHECK_PARAGRAPH, vectors.checkParagraph.mac);
  assert.equal(BROWSER_CHECK_PARAGRAPH, vectors.checkParagraph.browser);
  const protocol = readFileSync(repo('protocol/PROTOCOL.md'), 'utf8');
  assert.ok(protocol.includes(`\`\`\`\n${BROWSER_CHECK_PARAGRAPH}\n\`\`\``), 'PROTOCOL.md §13.3 holds the browser paragraph');
  assert.ok(protocol.includes(MAC_CHECK_PARAGRAPH.split('\n').map(l => `  ${l}`).join('\n')), 'PROTOCOL.md §11 holds the template paragraph');
});

test('the real template holds the check paragraph exactly once, and its browser fill names no helper', () => {
  const template = readFileSync(repo('protocol/AGENT-INSTRUCTIONS.md'), 'utf8');
  assert.equal(AGENT_INSTRUCTIONS_TEMPLATE, template, "the browser app's copy of the template is the template");
  assert.equal(template.split(MAC_CHECK_PARAGRAPH).length, 2);
  const filled = browserFill(template, 'review.pdf');
  assert.ok(filled.includes(BROWSER_CHECK_PARAGRAPH));
  assert.ok(filled.includes('The user opened `review.pdf` in Heresay'));
  assert.doesNotMatch(filled, /\{\{(pdfName|helperPath|folderPath)\}\}|heresay-mcp|check '/);
});

test('a name with $ patterns goes in as it is', () => {
  assert.equal(browserFill(`x ${MAC_CHECK_PARAGRAPH} {{pdfName}}`, "$& $$ $'.pdf").endsWith("$& $$ $'.pdf"), true);
  assert.equal(macFill('{{pdfName}}', '$&.pdf', '', ''), '$&.pdf');
});
